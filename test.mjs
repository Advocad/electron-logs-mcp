import test from "node:test";
import pkg from "./package.json" with { type: "json" };
import assert from "node:assert/strict";
import { receiver, logs, clean } from "./collector.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("context lifecycle and redaction", () => {
  const receive = receiver("test", false);
  const emit = (method, params = {}) =>
    receive({ method: "Runtime." + method, params });
  emit("executionContextCreated", {
    context: { id: 5, name: "Electron Isolated Context" },
  });
  emit("exceptionThrown", {
    exceptionDetails: { executionContextId: 5, text: "secret=hidden" },
  });
  assert.equal(logs.at(-1).source, "preload");
  assert.equal(logs.at(-1).message, "secret=[redacted]");
  emit("executionContextsCleared");
  emit("consoleAPICalled", { executionContextId: 5, args: [], type: "info" });
  assert.equal(logs.at(-1).source, "unknown");
  assert(!clean("Authorization: Bearer abc").includes("abc"));
});
test("MCP stdio + optional live Electron demo", async () => {
  const client = new Client({ name: "smoke", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [process.env.SERVER_ENTRY || "server.ts"],
        env: {
          MAIN_PORT: process.env.LIVE ? process.env.MAIN_PORT || "9229" : "0",
          RENDERER_PORT: process.env.LIVE
            ? process.env.RENDERER_PORT || "9222"
            : "0",
        },
      }),
    );
    assert.equal(client.getServerVersion()?.version, pkg.version);
    const call = async (name, args = {}) =>
      JSON.parse(
        (await client.callTool({ name, arguments: args })).content[0].text,
      );
    assert.deepEqual(
      (await client.listTools()).tools.map((t) => t.name).sort(),
      ["get_logs", "get_status"],
    );
    if (!process.env.LIVE) {
      assert.deepEqual((await call("get_logs")).events, []);
      return;
    }
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 350));
      const { events } = await call("get_logs", { query: "heartbeat" });
      const targets = (source) =>
        new Set(events.filter((e) => e.source === source).map((e) => e.target));
      if (targets("main").size === 1 && targets("renderer").size === 2 &&
          targets("preload").size === 2)
        break;
    }
    for (const [source, query, count] of [
      ["main", "main heartbeat", 1],
      ["renderer", "page heartbeat", 2],
      ["preload", "bridge heartbeat", 2],
    ]) {
      const { events } = await call("get_logs", { source, query });
      assert.equal(new Set(events.map((e) => e.target)).size, count, source);
      assert(events.every((e) => e.source === source && e.message === query));
    }
    const { cursor } = await call("get_logs", { after: 0, limit: 1 });
    assert((await call("get_logs", { after: cursor })).events[0].seq > cursor);
    console.log(await call("get_status"));
  } finally {
    await client.close();
  }
});

test("keeps the newest 3,000 events in receipt order", () => {
  const receive = receiver("node", true);
  for (let i = 0; i < 3005; i++) {
    receive({
      method: "Runtime.consoleAPICalled",
      params: { type: "warning", args: [{ value: String(i) }] },
    });
  }
  assert.equal(logs.length, 3000);
  assert.equal(logs[0].message, "5");
  assert.equal(logs.at(-1).message, "3004");
  assert.equal(logs.at(-1).level, "warn");
  assert.equal(logs.at(-1).source, "main");
});
