import test from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { registerIpcTools, consumeIpc } from "./ipc.ts";
import { logs, receiver } from "./collector.ts";
import {
  marker,
  traceHandler,
  traceInvoke,
  tracePairedHandler,
} from "./tracing.ts";

async function setup(t) {
  const server = new McpServer({ name: "test", version: "1" });
  registerIpcTools(server);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    assert(!res.isError, res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
}
const event = { sender: { id: 42 } };
function capture(t) {
  const messages = [];
  t.mock.method(console, "debug", (s) => messages.push(s));
  return messages;
}
function replay(messages) {
  for (const value of messages) {
    const main = JSON.parse(value.slice(marker.length)).side === "handler";
    receiver(
      main ? "node" : "window",
      main,
    )({
      method: "Runtime.consoleAPICalled",
      params: { type: "debug", args: [{ value }] },
    });
  }
}
test("paired invoke with concurrent calls, reordering and replay", async (t) => {
  const call = await setup(t);
  const frames = capture(t);
  const handle = tracePairedHandler(
    "audio:toggle",
    async (evt, secret, fail) => {
      assert.equal(evt, event);
      if (fail) throw Error(secret);
      return secret;
    },
  );
  const ipc = { invoke: (_channel, ...args) => handle(event, ...args) };
  const results = await Promise.allSettled([
    traceInvoke(ipc, "audio:toggle", "private-result", false),
    traceInvoke(ipc, "audio:toggle", "private-error", true),
  ]);
  assert.equal(results[0].value, "private-result");
  assert.equal(results[1].reason.message, "private-error");
  assert.equal(frames.length, 8);
  assert(!frames.join("").includes("private-"));
  replay([...frames].reverse());
  replay(frames);
  assert.equal(logs.length, 0);
  const filter = { channel: "audio:toggle", senderId: 42 };
  const history = await call("get_ipc_history", filter);
  assert.equal(history.total, 2);
  assert.equal(new Set(history.traces.map((r) => r.traceId)).size, 2);
  assert.equal((await call("get_ipc_channels", filter)).channels[0].calls, 2);
  const failed = await call("get_failed_ipc", filter);
  assert.equal(failed.total, 1);
  const trace = await call("get_trace", { traceId: failed.traces[0].traceId });
  assert.deepEqual(
    trace.events.map((e) => e.phase),
    ["start", "start", "error", "error"],
  );
  assert.equal(
    (await call("get_slow_ipc", { ...filter, minMs: 0, limit: 1 })).traces
      .length,
    1,
  );
  assert.equal(
    (await call("get_ipc_history", { ...filter, senderId: 43 })).total,
    0,
  );
  const stats = (await call("get_ipc_stats", filter)).channels[0];
  assert.equal(stats.failed, 1);
  assert.equal(stats.roundTrip.samples, 2);
  assert.equal(stats.handler.samples, 2);
});
test("main-only tracing passes original arguments and preserves sync failures", async (t) => {
  const call = await setup(t);
  const frames = capture(t);
  const error = Error("private-error");
  const handle = traceHandler("main:only", (e, n) => {
    assert.equal(e, event);
    assert.equal(n, 7);
    throw error;
  });
  await assert.rejects(handle(event, 7), (e) => e === error);
  replay(frames);
  assert.equal(
    (await call("get_failed_ipc", { channel: "main:only" })).total,
    1,
  );
  const stats = (await call("get_ipc_stats", { channel: "main:only" }))
    .channels[0];
  assert.equal(stats.roundTrip, null);
  assert.equal(stats.handler.samples, 1);
  assert.throws(
    () => tracePairedHandler("demo", () => {})(event, "invalid"),
    TypeError,
  );
});
test("reject malformed, spoofed or extraneous fields and measure exact threshold", async (t) => {
  const call = await setup(t);
  const row = {
    traceId: crypto.randomUUID(),
    channel: "slow",
    time: 100,
    side: "handler",
    senderId: 8,
    phase: "ok",
    durationMs: 100,
  };
  const send = (data, main = true) =>
    consumeIpc(marker + JSON.stringify(data), "node", main);
  send(row, false);
  send({ ...row, payload: "private" });
  send({ ...row, durationMs: -1 });
  consumeIpc(marker + "{", "node", true);
  assert.equal((await call("get_ipc_history", { channel: "slow" })).total, 0);
  send(row);
  assert.equal((await call("get_slow_ipc", { channel: "slow" })).total, 1);
  assert.equal(
    (await call("get_slow_ipc", { channel: "slow", minMs: 101 })).total,
    0,
  );
  assert.equal(
    (await call("get_ipc_stats", { channel: "slow" })).channels[0].handler
      .p95Ms,
    100,
  );
  assert.equal(
    (await call("get_ipc_history", { channel: "slow", sinceMs: 101 })).total,
    0,
  );
});
test("bounded store evicts old calls and keeps pending calls separate", async (t) => {
  const call = await setup(t);
  const first = crypto.randomUUID();
  for (let i = 0; i < 3001; i++)
    consumeIpc(
      marker +
        JSON.stringify({
          traceId: i ? crypto.randomUUID() : first,
          side: "caller",
          channel: "buffer",
          time: i,
          phase: "start",
        }),
      "page",
      false,
    );
  assert.equal((await call("get_trace", { traceId: first })).found, false);
  const stats = (await call("get_ipc_stats", { channel: "buffer" }))
    .channels[0];
  assert.equal(stats.pending, 3000);
  assert.equal(stats.handler, null);
  assert.equal(
    (await call("get_slow_ipc", { channel: "buffer", minMs: 0 })).total,
    0,
  );
});

test("a completed handler does not finish a pending round trip", async (t) => {
  const call = await setup(t);
  const traceId = crypto.randomUUID();
  const common = { traceId, time: 123, channel: "pending" };
  consumeIpc(
    marker + JSON.stringify({ ...common, side: "caller", phase: "start" }),
    "page",
    false,
  );
  consumeIpc(
    marker +
      JSON.stringify({
        ...common,
        side: "handler",
        senderId: 3,
        phase: "ok",
        durationMs: 120,
      }),
    "node",
    true,
  );
  const trace = await call("get_trace", { traceId });
  assert.equal(trace.status, "pending");
  assert.equal(trace.handlerMs, 120);
  assert.equal(trace.durationMs, undefined);
  assert.equal((await call("get_slow_ipc", { channel: "pending" })).total, 0);
});
