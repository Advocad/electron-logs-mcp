import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { nodeSummary, registerHeapTools } from "./heap.ts";

const fixture = JSON.stringify({
  snapshot: {
    node_count: 3,
    meta: {
      node_fields: ["self_size", "type", "name"],
      node_types: ["number", ["object", "PRIVATE"], "string"],
    },
  },
  nodes: [26, 0, 1, 16, 1, 2, 32, 0, 3],
  strings: ["PRIVATE"],
});
test("Heap summary follows field names across chunk splits and masks unrecognized labels", () => {
  for (let width = 1; width <= fixture.length; width++) {
    const parser = nodeSummary();
    for (let i = 0; i < fixture.length; i += width)
      parser.push(fixture.slice(i, i + width));
    assert.deepEqual(parser.finish(), {
      count: 3,
      shallowBytes: 74,
      groups: [
        { type: "object", count: 2, shallowBytes: 58 },
        { type: "other", count: 1, shallowBytes: 16 },
      ],
    });
  }
  for (const s of [
    fixture.slice(0, fixture.indexOf("26")),
    fixture.replace("26", "-1"),
    fixture.replace("self_size", "oops"),
    fixture.replace("26", "1.5"),
    fixture.replace("26,0", "26,9"),
    fixture.replace('"node_count":3', '"node_count":1'),
  ]) {
    assert.throws(() => {
      const p = nodeSummary();
      p.push(s);
      p.finish();
    });
  }
});

test("Sessions, single capture lock, failed capture cleanup, order and FIFO eviction", async (t) => {
  const server = new McpServer({ name: "test", version: "1" });
  const client = new Client({ name: "test", version: "1" });
  let session = {},
    pending,
    attempt = 0;
  const started = Promise.withResolvers();
  registerHeapTools(
    server,
    () => ({ session, url: "local" }),
    async () => {
      attempt++;
      if (attempt === 1) {
        const wait = Promise.withResolvers();
        pending = wait.resolve;
        started.resolve();
        await wait.promise;
      }
      if (attempt === 2) throw Error("PRIVATE");
      const p = nodeSummary();
      p.push(fixture);
      return p.finish();
    },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    const data = JSON.parse(r.content[0].text);
    assert.equal(!!r.isError, !!data.error);
    return data;
  };
  const take = () => call("take_heap_snapshot", { target: "page/a" });
  const diff = (before, after) =>
    call("compare_heap_snapshots", { before, after });
  const first = take();
  await started.promise;
  assert.equal((await take()).error, "capture_in_progress");
  session = {};
  pending();
  assert.equal((await first).error, "target_changed");
  assert.equal((await take()).error, "capture_failed");
  const before = (await take()).snapshotId,
    after = (await take()).snapshotId;
  assert.equal((await diff(after, before)).error, "invalid_order");
  assert.equal((await diff(before, after)).delta.shallowBytes, 0);
  session = {};
  const next = (await take()).snapshotId;
  assert.equal((await diff(before, next)).error, "session_mismatch");
  for (let i = 0; i < 6; i++) await take();
  assert.equal((await diff(before, after)).error, "snapshot_not_found");
});

test(
  "MCP captures a real Node Inspector heap before and after allocating objects",
  { timeout: 45000 },
  async (t) => {
    const app = spawn(process.execPath, [
      "--inspect=127.0.0.1:0",
      "-e",
      `
 globalThis.privateText="PRIVATE_HEAP_SENTINEL";
 process.stdin.on("data",()=>{
   globalThis.kept=Array.from({length:20000},(_,i)=>({i}));
   console.log("ready");
 });`,
    ]);
    t.after(() => {
      app.kill();
    });
    let port;
    for await (const data of app.stderr.iterator({ destroyOnReturn: false })) {
      port = data.toString().match(/ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1];
      if (port) break;
    }
    assert(port, "Inspector did not start");
    const client = new Client({ name: "test", version: "1" });
    t.after(() => client.close());
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [process.env.SERVER_ENTRY || "server.ts"],
        env: { HEAP_DIAGNOSTICS: "1", MAIN_PORT: port, RENDERER_PORT: "0" },
      }),
    );
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, 27);
    for (const tool of tools.filter((x) =>
      /heap_snapshot|leak_suspects|detached_dom|event_listeners/.test(x.name),
    )) {
      assert.equal(
        tool.annotations.readOnlyHint,
        tool.name !== "take_heap_snapshot",
      );
      for (const field of Object.values(tool.inputSchema.properties))
        assert(field.description);
    }
    async function call(name, args = {}) {
      const r = await client.callTool({ name, arguments: args });
      assert(!r.isError, r.content[0].text);
      assert.doesNotMatch(r.content[0].text, /PRIVATE_HEAP_SENTINEL/);
      return JSON.parse(r.content[0].text);
    }
    let target;
    for (let i = 0; i < 60 && !target; i++) {
      target = (await call("get_status")).targets.find((t) => t.open)?.id;
      if (!target) await delay(100);
    }
    assert.match(target, /^main\//);
    const before = await call("take_heap_snapshot", { target });
    const ready = once(app.stdout, "data");
    app.stdin.write("allocate\n");
    await ready;
    const after = await call("take_heap_snapshot", { target });
    const { delta } = await call("compare_heap_snapshots", {
      before: before.snapshotId,
      after: after.snapshotId,
    });
    const report = await call("get_memory_leak_suspects", {
      before: before.snapshotId,
      after: after.snapshotId,
      minBytes: 100000,
    });
    assert(
      report.suspects.some(
        (r) =>
          r.type === "object" &&
          r.countDelta >= 19000 &&
          r.trend === "net_growth",
      ),
    );
    const objects = delta.groups.find((g) => g.type === "object");
    assert(objects.count >= 19000);
    assert.equal(delta.shallowBytes, after.shallowBytes - before.shallowBytes);
    assert.equal(
      delta.groups.reduce((n, g) => n + g.count, 0),
      delta.count,
    );
    t.diagnostic(JSON.stringify({ objects, totalDelta: delta.shallowBytes }));
  },
);

test("Suspects separate net and repeated growth, ignore other sessions and enforce byte thresholds", async (t) => {
  const server = new McpServer({ name: "test", version: "1" });
  const client = new Client({ name: "test", version: "1" });
  const sessions = { "main/a": {}, "main/b": {} };
  let count = 0;
  registerHeapTools(
    server,
    (target) => ({ session: sessions[target], url: target }),
    async (url) => {
      const i = url === "main/a" ? ++count : 99;
      const groups = [
        { type: "array", count: i, shallowBytes: i * 100 },
        {
          type: "object",
          count: Math.min(i, 2),
          shallowBytes: Math.min(i, 2) * 80,
        },
        { type: "closure", count: 3, shallowBytes: i * 300 },
        { type: "string", count: 100 - i, shallowBytes: 200 - i },
      ];
      return {
        count: groups.reduce((n, g) => n + g.count, 0),
        shallowBytes: groups.reduce((n, g) => n + g.shallowBytes, 0),
        groups,
      };
    },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name, args) =>
    JSON.parse(
      (await client.callTool({ name, arguments: args })).content[0].text,
    );
  const take = async (target = "main/a") =>
    (await call("take_heap_snapshot", { target })).snapshotId;
  const before = await take();
  const foreign = await take("main/b");
  await take();
  const after = await take();
  const suspects = (args = {}) =>
    call("get_memory_leak_suspects", { before, after, ...args });
  const report = await suspects();
  assert.equal(report.samples, 3);
  assert.deepEqual(
    report.suspects.map((r) => [
      r.type,
      r.trend,
      r.countDelta,
      r.shallowBytesDelta,
    ]),
    [
      ["array", "repeated_growth", 2, 200],
      ["object", "net_growth", 1, 80],
    ],
  );
  assert.equal((await suspects({ limit: 1 })).suspects.length, 1);
  assert.equal((await suspects({ minBytes: 200 })).total, 1);
  assert.equal((await suspects({ minBytes: 201 })).total, 0);
  assert.equal((await suspects({ after: foreign })).error, "session_mismatch");
  assert.equal((await suspects({ before: after })).error, "invalid_order");
  assert.equal(count, 3);
});
