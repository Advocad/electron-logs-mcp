import test from "node:test";
import pkg from "./package.json" with { type: "json" };
import assert from "node:assert/strict";
import { receiver, logs, clean } from "./collector.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const networkTools = [
  "get_network_requests",
  "get_failed_requests",
  "get_slow_requests",
  "get_network_stats",
  "get_browser_errors",
];
const diagnostics = [
  "get_processes",
  "get_performance",
  "get_performance_history",
  "get_memory_stats",
  "get_memory_growth",
  "get_event_loop_stats",
  "get_unresponsive_windows",
  "get_performance_incidents",
];
test("context lifecycle and redaction", () => {
  const receive = receiver("test", false);
  const emit = (method, params = {}) =>
    receive({ method: "Runtime." + method, params });
  emit("executionContextCreated", {
    context: {
      id: 5,
      name: "Electron Isolated Context",
      auxData: { isDefault: false },
    },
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
    for (const tool of (await client.listTools()).tools) {
      assert(tool.description?.trim(), tool.name);
      for (const [key, field] of Object.entries(tool.inputSchema.properties)) {
        assert(field.description?.trim(), tool.name + "." + key);
      }
      assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
      assert.equal(tool.annotations?.destructiveHint, false, tool.name);
      assert.equal(tool.annotations?.openWorldHint, false, tool.name);
    }
    for (const [name, args] of [
      ["get_logs", { sinceMs: 0.5 }],
      ["get_failed_requests", { state: "finished" }],
      ["get_slow_requests", { state: "pending" }],
    ]) {
      assert.equal(
        (await client.callTool({ name, arguments: args })).isError,
        true,
        name,
      );
    }
    const call = async (name, args = {}) =>
      JSON.parse(
        (await client.callTool({ name, arguments: args })).content[0].text,
      );
    assert.deepEqual(
      (await client.listTools()).tools.map((t) => t.name).sort(),
      [
        "get_logs",
        "get_status",
        "get_ipc_history",
        "get_hung_ipc",
        "get_ipc_channels",
        "get_slow_ipc",
        "get_failed_ipc",
        "get_trace",
        "get_ipc_stats",
        ...diagnostics,
        ...networkTools,
      ].sort(),
    );
    if (!process.env.LIVE) {
      for (const tool of networkTools) {
        const data = await call(tool);
        assert.equal(data.total ?? data.count, 0, tool);
      }
      for (const tool of diagnostics)
        assert.equal((await call(tool)).status, "no_data");
      assert.deepEqual((await call("get_logs")).events, []);
      return;
    }
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 350));
      const { events } = await call("get_logs", { query: "heartbeat" });
      const targets = (source) =>
        new Set(events.filter((e) => e.source === source).map((e) => e.target));
      if (
        targets("main").size === 1 &&
        targets("renderer").size === 2 &&
        targets("preload").size === 2
      )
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
    let slow, failed;
    for (let i = 0; i < 30; i++) {
      slow = await call("get_slow_ipc", { channel: "demo:ping", minMs: 100 });
      failed = await call("get_failed_ipc", {
        channel: "demo:fail",
        side: "handler",
      });
      if (
        new Set(
          slow.traces
            .filter((t) => t.handlerMs && t.roundTripMs)
            .map((t) => t.senderId),
        ).size === 2 &&
        failed.total
      )
        break;
      await new Promise((r) => setTimeout(r, 350));
    }
    const complete = slow.traces.filter((t) => t.handlerMs && t.roundTripMs);
    assert.equal(new Set(complete.map((t) => t.senderId)).size, 2);
    assert(failed.total > 0);
    const trace = await call("get_trace", { traceId: complete.at(-1).traceId });
    assert.deepEqual(
      trace.events.map((e) => e.phase),
      ["start", "start", "ok", "ok"],
    );
    const automatic = await call("get_ipc_history", {
      channel: "demo:auto",
      side: "handler",
    });
    assert(
      automatic.traces.some(
        (r) =>
          r.status === "ok" &&
          r.measuredAt === "handler" &&
          r.roundTripMs === undefined,
      ),
    );
    const autoTrace = await call("get_trace", {
      traceId: automatic.traces.find((r) => r.status === "ok").traceId,
    });
    assert.deepEqual(
      autoTrace.events.map((e) => e.phase),
      ["start", "ok"],
    );
    assert(failed.traces.every((r) => r.measuredAt === "handler"));
    for (const side of ["handler", "caller"]) {
      const notifications = await call("get_ipc_history", {
        channel: "demo:notify",
        kind: "send",
        side,
      });
      assert(
        notifications.traces.some(
          (t) => t.status === "ok" && t.roundTripMs === undefined,
        ),
        side,
      );
    }
    const automaticCaller = await call("get_ipc_history", {
      channel: "demo:auto",
      side: "caller",
    });
    assert(automaticCaller.traces.some((r) => r.roundTripMs !== undefined));
    let hung;
    for (let i = 0; i < 50; i++) {
      hung = await call("get_hung_ipc", {
        channel: "demo:wait",
        side: "caller",
        thresholdMs: 100,
      });
      if (hung.total) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert(hung.total > 0);
    const traceId = hung.traces[0].traceId;
    for (let i = 0; i < 40; i++) {
      if ((await call("get_trace", { traceId })).status === "ok") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal((await call("get_trace", { traceId })).status, "ok");
    for (const tool of diagnostics)
      assert.equal((await call(tool)).status, "ok", tool);
    const snapshot = await call("get_performance");
    assert(snapshot.processes.some((p) => p.pid === snapshot.main.pid));
    assert(snapshot.main.heapUsedMB > 0);
    assert(snapshot.loop.maxMs > 0);
    assert(snapshot.samples >= 2);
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

test("redacts whole quoted values, including escaped and incomplete strings", () => {
  for (const key of [
    "password",
    "token",
    "api_key",
    "secret",
    "Authorization",
    "Cookie",
  ]) {
    const input = JSON.stringify({
      [key]: 'my "private" pass, &x',
      status: 401,
    });
    assert.equal(
      clean(input),
      JSON.stringify({ [key]: "[redacted]", status: 401 }),
    );
  }
  assert.equal(clean("password='two words' ok"), "password='[redacted]' ok");
  assert.equal(clean('token="two words'), 'token="[redacted]');
  assert.equal(clean('Cookie: "a"; b=2'), "Cookie: [redacted]");
  assert.equal(clean("Cookie: a=1; b=2"), "Cookie: [redacted]");
  assert.equal(clean("token=abc&status=ok"), "token=[redacted]&status=ok");
});

test("discovery skips broken targets and retains the loopback restriction", async (t) => {
  const { watch, status } = await import("./collector.ts");
  const sockets = [];
  const commands = new Map();
  let title = "Call token=private";
  let pageUrl = "https://user:pass@example.org/private?token=value#data";
  t.mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
  const original = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  globalThis.WebSocket = class {
    constructor(url) {
      if (url.pathname === "/reject") throw Error("socket creation failed");
      sockets.push(url.href);
      commands.set(url.port, this);
      this.sent = [];
      this.send = (raw) => {
        const { method, params } = JSON.parse(raw);
        if (method === "Network.enable") this.buffers = params;
        this.sent.push(method);
      };
      this.readyState = 1;
    }
  };
  t.mock.method(globalThis, "fetch", async (url) => {
    const base = new URL(url).host;
    const type = base.endsWith(":9229") ? "node" : "page";
    return {
      ok: true,
      json: async () => [
        { type, id: "busy" },
        { type, id: "bad", webSocketDebuggerUrl: "broken" },
        { type, id: "other", webSocketDebuggerUrl: "ws://example.invalid/" },
        {
          type,
          id: "reject",
          webSocketDebuggerUrl: "ws://" + base + "/reject",
        },
        {
          type,
          id: "valid",
          title,
          url: pageUrl,
          webSocketDebuggerUrl: "ws://" + base + "/valid",
        },
        null,
      ],
    };
  });
  const old = process.env;
  process.env = { ...old };
  t.after(() => {
    process.env = old;
  });
  process.env.MAIN_PORT = "9229";
  process.env.RENDERER_PORT = "9222";
  await watch();
  assert.deepEqual(status().health, { main: "discovered", page: "discovered" });
  const page = () => status().targets.find((t) => t.id === "page/valid");
  assert.equal(page().url, "https://example.org");
  assert.equal(page().title, "Call token=[redacted]");
  for (const [label, expected] of [
    ["Settings / Audio", "Settings / Audio"],
    ["/Users/private/file", "[path]"],
    ["Call /Users/private", "Call [path]"],
  ]) {
    title = label;
    await watch();
    assert.equal(page().title, expected);
  }
  title = "Stats";
  await watch();
  assert.equal(page().title, "Stats");
  assert.equal(
    status().targets.find((t) => t.id === "main/valid").title,
    undefined,
  );
  title = "Call test@example.org file:///Users/local/Private Notes.txt";
  pageUrl = "file:///Users/local/Private%20Notes.txt";
  await watch();
  assert.equal(page().url, undefined);
  assert.equal(page().title, "Call [email] [url]");
  title = "Stats".repeat(90);
  pageUrl = "app://scom/window?user=private";
  await watch();
  assert.equal(page().url, "app://scom");
  assert.equal(page().title.length, 120);
  assert.equal(sockets.length, 2);
  assert(sockets.every((url) => url.endsWith("/valid")));
  const node = commands.get("9229");
  const renderer = commands.get("9222");
  node.onopen();
  renderer.onopen();
  assert.deepEqual(node.sent, ["Runtime.enable"]);
  if (process.env.NETWORK_DIAGNOSTICS === "0") {
    assert.deepEqual(renderer.sent, ["Runtime.enable"]);
    assert.equal(page().network, "disabled");
  } else {
    assert.deepEqual(renderer.sent, [
      "Runtime.enable",
      "Network.enable",
      "Log.enable",
    ]);
    assert.deepEqual(renderer.buffers, {
      maxTotalBufferSize: 0,
      maxResourceBufferSize: 0,
      maxPostDataSize: 0,
    });
    renderer.onmessage({ data: JSON.stringify({ id: 2, result: {} }) });
    renderer.onmessage({
      data: JSON.stringify({ id: 3, error: { message: "unsupported" } }),
    });
    assert.equal(page().network, "enabled");
    assert.equal(page().browserLog, "unavailable");
    assert.equal(page().open, true);
  }
  renderer.onclose();
  node.onclose();
});

test("CDP previews preserve useful fields and redact before formatting", () => {
  const receive = receiver("page/preview", false);
  const show = (...args) => {
    receive({
      method: "Runtime.consoleAPICalled",
      params: { type: "log", args },
    });
    return logs.at(-1).message;
  };
  const secret = {
    name: "access_token",
    type: "string",
    value: "private phrase",
  };
  const preview = {
    properties: [
      { name: "status", type: "number", value: "401" },
      { name: "retry", type: "boolean", value: "true" },
      secret,
      {
        name: "details",
        type: "object",
        valuePreview: { properties: [secret] },
      },
    ],
  };
  for (const name of ["authorization", "cookie", "set-cookie"]) {
    const text = show({
      preview: { properties: [{ ...secret, name }, preview.properties[0]] },
    });
    assert.match(text, /redacted.*status: 401}/);
    assert.doesNotMatch(text, /private/);
  }
  const text = show({ value: "auth" }, { description: "Object", preview });
  assert.match(text, /auth .*status: 401.*retry: true/);
  assert.match(text, /redacted/);
  assert.doesNotMatch(text, /private|phrase/);
  assert.equal(
    show({
      description: "Array(3)",
      subtype: "array",
      preview: {
        overflow: true,
        properties: [{ name: "0", type: "string", value: "first" }],
      },
    }),
    '["first", …]',
  );
  assert.equal(show({ description: "Object" }), "Object");
  const long = {
    properties: Array.from({ length: 15 }, (_, i) => ({
      name: "key" + i,
      type: "string",
      value: "public",
    })),
  };
  assert.doesNotMatch(show({ preview: long }), /key10/);
  assert.match(show({ preview: long }), /…/);
});

test("latest log window differs from forward pagination", async () => {
  const { logPage } = await import("./collector.ts");
  const rows = [2, 4, 8].map((seq) => ({ seq }));
  assert.deepEqual(logPage(rows, 2, undefined, 10), {
    events: rows.slice(1),
    cursor: 8,
    more: false,
  });
  assert.deepEqual(logPage(rows, 2, 0, 10), {
    events: rows.slice(0, 2),
    cursor: 4,
    more: true,
  });
  assert.deepEqual(logPage(rows.slice(2), 2, 4, 10), {
    events: rows.slice(2),
    cursor: 8,
    more: false,
  });
  assert.deepEqual(logPage([], 2, 8, 10), {
    events: [],
    cursor: 10,
    more: false,
  });
});
