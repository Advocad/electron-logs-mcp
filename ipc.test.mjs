import { EventEmitter } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { registerIpcTools, consumeIpc } from "./ipc.ts";
import { logs, receiver } from "./collector.ts";
import {
  installIpcTracing,
  installIpcRendererTracing,
  marker,
  traceHandler,
  traceInvoke,
  tracePairedHandler,
} from "./tracing.ts";

async function setup(t, register = registerIpcTools) {
  const server = new McpServer({ name: "test", version: "1" });
  register(server);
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
  const node = receiver("node", true);
  const window = receiver("window", false);
  window({
    method: "Runtime.executionContextCreated",
    params: {
      context: {
        id: 1,
        name: "Electron Isolated Context",
        auxData: { isDefault: false },
      },
    },
  });
  for (const value of messages) {
    const main = JSON.parse(value.slice(marker.length)).side === "handler";
    (main ? node : window)({
      method: "Runtime.consoleAPICalled",
      params: { type: "debug", executionContextId: 1, args: [{ value }] },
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
  const { consumeIpc, registerIpcTools: register } =
    await import("./ipc.ts?saturation");
  const call = await setup(t, register);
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
  for (let i = 0; i < 110; i++) {
    const traceId = crypto.randomUUID();
    for (const phase of ["start", "ok"]) {
      consumeIpc(
        marker +
          JSON.stringify({
            traceId,
            side: "caller",
            channel: "recovered",
            time: 4000 + i,
            phase,
            ...(phase === "ok" ? { durationMs: 1 } : {}),
          }),
        "page",
        false,
      );
    }
  }
  const recovered = await call("get_ipc_history", {
    channel: "recovered",
    limit: 100,
  });
  assert.equal(recovered.traces.length, 100);
  assert.equal(recovered.traces.at(-1).time, 4010);
  assert.equal((await call("get_ipc_history", {})).total, 3000);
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

class FakeMain {
  listeners = new Map();
  handle(channel, fn) {
    if (this.listeners.has(channel)) throw Error("duplicate");
    this.listeners.set(channel, fn);
  }
  handleOnce(channel, fn) {
    this.handle(channel, (...args) => {
      this.removeHandler(channel);
      return fn(...args);
    });
  }
  removeHandler(channel) {
    this.listeners.delete(channel);
  }
  invoke(channel, ...args) {
    return this.listeners.get(channel).call(this, event, ...args);
  }
}

test("automatic tracing preserves arguments, identity, result, failures and registration rules", async (t) => {
  const main = new FakeMain();
  const frames = capture(t);
  const call = await setup(t);
  main.handle("early", () => 0);
  const stop = installIpcTracing(main);
  assert.equal(installIpcTracing(main), stop);
  assert.equal(main.invoke("early"), 0);
  assert.equal(frames.length, 0);
  const payload = { token: "private" };
  main.handle("auto:test", function (evt, arg, n) {
    assert.equal(this, main);
    assert.equal(evt, event);
    assert.equal(arg, payload);
    assert.equal(n, 4);
    return arg;
  });
  assert.throws(() => main.handle("auto:test", () => 1), /duplicate/);
  assert.equal(main.invoke("auto:test", payload, 4), payload);
  main.removeHandler("auto:test");
  const err = Error("private");
  main.handle("auto:test", async () => {
    throw err;
  });
  await assert.rejects(main.invoke("auto:test"), (e) => e === err);
  assert.equal(frames.length, 4);
  assert(!frames.join("").includes("private"));
  replay(frames);
  const stats = (await call("get_ipc_stats", { channel: "auto:test" }))
    .channels[0];
  assert.equal(stats.calls, 2);
  assert.equal(stats.failed, 1);
  stop();
  stop();
  assert.equal(main.handle, FakeMain.prototype.handle);
  assert.equal(main.handleOnce, FakeMain.prototype.handleOnce);
  await assert.rejects(main.invoke("auto:test"), (e) => e === err);
  main.handle("later", () => 5);
  assert.equal(main.invoke("later"), 5);
  assert.equal(frames.length, 4);
});
test("handleOnce delegates without duplicate records and filters respect exclusions", async (t) => {
  const main = new FakeMain();
  const frames = capture(t);
  installIpcTracing(main, { include: ["once", "skip"], exclude: ["skip"] });
  main.handleOnce("once", () => 1);
  assert.equal(await main.invoke("once"), 1);
  assert(!main.listeners.has("once"));
  main.handleOnce("skip", () => 2);
  main.handle("other", () => 3);
  assert.equal(main.invoke("skip"), 2);
  assert.equal(main.invoke("other"), 3);
  assert.equal(frames.length, 2);
});
test("manual paired and main wrappers are never double traced", async (t) => {
  const main = new FakeMain();
  const frames = capture(t);
  installIpcTracing(main);
  main.handle(
    "manual",
    traceHandler("manual", () => 1),
  );
  main.handle(
    "pair",
    tracePairedHandler("pair", (_evt, x) => x),
  );
  assert.equal(await main.invoke("manual"), 1);
  assert.equal(await traceInvoke(main, "pair", 7), 7);
  assert.equal(frames.length, 6);
  assert.equal(
    new Set(frames.map((f) => JSON.parse(f.slice(marker.length)).traceId)).size,
    2,
  );
});
test("installation rolls back on failure and teardown respects other patches", (t) => {
  const main = new FakeMain();
  Object.defineProperty(main, "handleOnce", {
    value: main.handleOnce,
    configurable: false,
    writable: false,
  });
  assert.throws(() => installIpcTracing(main));
  assert(!Object.hasOwn(main, "handle"));
  const fresh = new FakeMain();
  const stop = installIpcTracing(fresh);
  const later = () => {};
  fresh.handle = later;
  stop();
  assert.equal(fresh.handle, later);
});

test("automatic tracing rethrows synchronous errors and finishes in-flight calls after stop", async (t) => {
  const main = new FakeMain();
  const frames = capture(t);
  const stop = installIpcTracing(main);
  const error = new Error("original");
  main.handle("throw", () => {
    throw error;
  });
  assert.throws(
    () => main.invoke("throw"),
    (e) => e === error,
  );
  const { promise, resolve } = Promise.withResolvers();
  main.handle("inflight", () => promise);
  const pending = main.invoke("inflight");
  stop();
  resolve(9);
  assert.equal(await pending, 9);
  assert.deepEqual(
    frames.map((f) => JSON.parse(f.slice(marker.length)).phase),
    ["start", "error", "start", "ok"],
  );
});

test("on preserves duplicate subscriptions, listener identity, once and teardown", async (t) => {
  const main = Object.assign(new EventEmitter(), {
    handle() {},
    handleOnce() {},
  });
  const frames = capture(t);
  const stop = installIpcTracing(main);
  let seen = 0;
  function listener(evt, message) {
    assert.equal(this, main);
    assert.equal(evt, event);
    assert.equal(message, "private-data");
    seen++;
  }
  const send = () => main.emit("one:way", event, "private-data");
  assert.equal(main.on("one:way", listener), main);
  main.on("one:way", listener);
  assert.deepEqual(main.listeners("one:way"), [listener, listener]);
  main.off("one:way", listener);
  send();
  main.removeListener("one:way", listener);
  assert.equal(send(), false);
  main.once("one:way", listener);
  send();
  assert.equal(send(), false);
  main.on("one:way", listener);
  stop();
  send();
  main.off("one:way", listener);
  assert.equal(seen, 3);
  assert.equal(frames.length, 2);
  assert(!frames.join("").includes("private-data"));
  replay(frames);
  const call = await setup(t);
  const { traces } = await call("get_ipc_history", {
    kind: "send",
    side: "handler",
    channel: "one:way",
  });
  assert.equal(traces.length, 1);
  assert.equal(traces[0].senderId, 42);
  assert.equal(traces[0].status, "ok");
});

test("renderer auto tracing forwards input, filters, handles errors and bypasses manual invoke", async (t) => {
  const frames = capture(t);
  const payload = { token: "private-key" };
  const failure = Error("private-error");
  const received = [];
  const ipc = {
    invoke(channel, ...args) {
      assert.equal(this, ipc);
      received.push([channel, ...args]);
      return channel === "reject"
        ? Promise.reject(failure)
        : Promise.resolve(args.at(-1));
    },
    send(channel, ...args) {
      assert.equal(this, ipc);
      received.push([channel, ...args]);
      if (channel === "throw") throw failure;
    },
  };
  const original = { ...ipc };
  const stop = installIpcRendererTracing(ipc, { exclude: ["skip"] });
  assert.equal(installIpcRendererTracing(ipc), stop);
  assert.equal(await ipc.invoke("auto:caller", payload), payload);
  assert.equal(ipc.send("notify", payload), undefined);
  ipc.send("skip", payload);
  assert.deepEqual(received, [
    ["auto:caller", payload],
    ["notify", payload],
    ["skip", payload],
  ]);
  await assert.rejects(ipc.invoke("reject"), (e) => e === failure);
  assert.throws(
    () => ipc.send("throw"),
    (e) => e === failure,
  );
  await traceInvoke(ipc, "manual:invoke", payload);
  assert.equal(received.at(-1).length, 3);
  assert.equal(frames.length, 10);
  assert(!frames.join("").includes("private-"));
  stop();
  stop();
  assert.equal(ipc.invoke, original.invoke);
  assert.equal(ipc.send, original.send);
  replay(frames);
  const call = await setup(t);
  const stats = (
    await call("get_ipc_stats", { channel: "notify", kind: "send" })
  ).channels[0];
  assert.equal(stats.send.samples, 1);
  assert.equal(stats.roundTrip, null);
  assert.equal((await call("get_failed_ipc", { channel: "throw" })).total, 1);
  assert.equal((await call("get_failed_ipc", { channel: "reject" })).total, 1);
});

test("hung observations use a threshold, longest first, then disappear on settlement", async (t) => {
  const call = await setup(t);
  const filter = { channel: "hung:test" };
  const emit = (row) =>
    consumeIpc(
      marker +
        JSON.stringify({
          ...filter,
          side: "handler",
          senderId: 8,
          phase: "start",
          ...row,
        }),
      "node",
      true,
    );
  const old = { traceId: crypto.randomUUID(), time: Date.now() - 12000 };
  const recent = { traceId: crypto.randomUUID(), time: Date.now() - 2000 };
  emit(old);
  emit(recent);
  const defaults = await call("get_hung_ipc", filter);
  assert.equal(defaults.total, 1);
  assert.equal(defaults.traces[0].traceId, old.traceId);
  assert(defaults.traces[0].pendingMs >= 12000);
  const query = { ...filter, thresholdMs: 1000, limit: 1 };
  const all = await call("get_hung_ipc", query);
  assert.equal(all.total, 2);
  assert.equal(all.traces.length, 1);
  assert.equal(all.traces[0].traceId, old.traceId);
  emit({ ...old, time: Date.now(), phase: "ok", durationMs: 12000 });
  emit({ ...recent, time: Date.now(), phase: "error", durationMs: 2000 });
  assert.equal((await call("get_hung_ipc", query)).total, 0);
  assert.equal((await call("get_slow_ipc", filter)).total, 2);
});

test("only live isolated preload contexts can submit caller frames", async (t) => {
  const call = await setup(t);
  const channel = "test:isolated";
  const receive = receiver("page/isolation", false);
  const emit = (method, params) =>
    receive({ method: "Runtime." + method, params });
  const context = (isDefault) =>
    emit("executionContextCreated", {
      context: {
        id: 21,
        name: "Electron Isolated Context",
        auxData: { isDefault },
      },
    });
  const send = () =>
    emit("consoleAPICalled", {
      type: "debug",
      executionContextId: 21,
      stackTrace: { callFrames: [{ url: "file:///preload.js" }] },
      args: [
        {
          value:
            marker +
            JSON.stringify({
              channel,
              traceId: crypto.randomUUID(),
              time: Date.now(),
              side: "caller",
              phase: "start",
            }),
        },
      ],
    });
  const count = logs.length;
  send();
  context(true);
  send();
  context(false);
  send();
  emit("executionContextDestroyed", { executionContextId: 21 });
  send();
  context(false);
  emit("executionContextsCleared");
  send();
  assert.equal((await call("get_ipc_history", { channel })).total, 1);
  assert.equal(logs.length, count);
});

for (const wrap of [traceHandler, tracePairedHandler]) {
  test(wrap.name + " preserves dispatch when sender is destroyed", async () => {
    const destroyed = {
      sender: {
        get id() {
          throw Error("destroyed");
        },
      },
    };
    const args = wrap === traceHandler ? [] : [crypto.randomUUID()];
    const ctx = {};
    let calls = 0;
    const failure = Error("handler failed");
    const handle = wrap("test:destroyed", function (evt, value) {
      calls++;
      assert.equal(this, ctx);
      assert.equal(evt, destroyed);
      if (!value) throw failure;
      return value;
    });
    assert.equal(await handle.call(ctx, destroyed, ...args, 42), 42);
    await assert.rejects(
      handle.call(ctx, destroyed, ...args, 0),
      (e) => e === failure,
    );
    assert.equal(calls, 2);
  });
}
test("traceHandler dispatches once if UUID generation fails", async (t) => {
  t.mock.method(crypto, "randomUUID", () => {
    throw Error("UUID unavailable");
  });
  let calls = 0;
  assert.equal(await traceHandler("test:uuid", () => ++calls)(event), 1);
});

test("addListener and prependListener preserve order, identity and teardown", (t) => {
  const main = Object.assign(new EventEmitter(), {
    handle() {},
    handleOnce() {},
  });
  const frames = capture(t);
  const stop = installIpcTracing(main);
  const seen = [];
  function last() {
    assert.equal(this, main);
    seen.push("last");
  }
  function first() {
    seen.push("first");
  }
  assert.equal(main.addListener("notify", last), main);
  main.prependListener("notify", first);
  assert.deepEqual(main.listeners("notify"), [first, last]);
  main.prependOnceListener("notify", () => seen.push("once"));
  main.emit("notify", event);
  main.off("notify", first);
  main.emit("notify", event);
  assert.deepEqual(seen, ["once", "first", "last", "last"]);
  stop();
  main.emit("notify", event);
  assert.equal(frames.length, 6);
  assert(
    frames.every((x) => JSON.parse(x.slice(marker.length)).kind === "send"),
  );
  assert.equal(main.addListener, EventEmitter.prototype.addListener);
  assert.equal(main.prependListener, EventEmitter.prototype.prependListener);
});

test("completed traffic cannot evict a waiting caller with a finished handler", async (t) => {
  const { consumeIpc, registerIpcTools: register } =
    await import("./ipc.ts?rotation");
  const call = await setup(t, register);
  const channel = "retention:test";
  const now = Date.now() - 10000;
  const send = (traceId, side, phase) =>
    consumeIpc(
      marker +
        JSON.stringify({
          channel,
          traceId,
          side,
          phase,
          time: now,
          ...(side === "handler" ? { senderId: 1 } : {}),
          ...(phase === "start" ? {} : { durationMs: 1 }),
        }),
      side,
      side === "handler",
    );
  const waiting = crypto.randomUUID();
  send(waiting, "caller", "start");
  send(waiting, "handler", "ok");
  for (let i = 0; i < 3100; i++) {
    const id = crypto.randomUUID();
    send(id, "handler", "start");
    send(id, "handler", "ok");
  }
  assert.deepEqual(
    (await call("get_hung_ipc", { channel })).traces.map((x) => x.traceId),
    [waiting],
  );
  assert((await call("get_ipc_history", { channel })).total <= 3000);
  send(waiting, "caller", "ok");
  assert.equal((await call("get_hung_ipc", { channel })).total, 0);
});
