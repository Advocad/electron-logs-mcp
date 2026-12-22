import { EventEmitter } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { registerPerformanceTools, consumePerformance } from "./metrics.ts";
import { installPerformanceTracing, performanceMarker } from "./performance.ts";
import { consumeIpc } from "./ipc.ts";
import { marker } from "./tracing.ts";
import { randomUUID } from "node:crypto";
const logs = [];
async function setup(t) {
  const server = new McpServer({ name: "test", version: "1" });
  registerPerformanceTools(server, logs);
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
const time = Date.now();
const base = {
  session: randomUUID(),
  time,
  sampleIntervalMs: 5000,
  historyMinutes: 1,
  readyMs: 90,
  thresholds: {
    cpuPercent: 80,
    memoryMB: 1024,
    eventLoopLagMs: 100,
    memoryGrowthMBPerMin: 10,
  },
  processes: [],
  truncated: false,
  main: { pid: 1, heapUsedMB: 5, heapTotalMB: 10, rssMB: 20, externalMB: 2 },
  loop: { maxMs: 120, p95Ms: 25, meanMs: 22 },
  freezes: [],
};
const emit = (data, main = true) =>
  consumePerformance(
    performanceMarker + JSON.stringify({ ...base, ...data }),
    main,
  );
test("Reject renderer, malformed and extra fields", async (t) => {
  const call = await setup(t);
  emit({}, false);
  emit({ secret: "bad" });
  consumePerformance(performanceMarker + "{", true);
  assert.equal((await call("get_performance")).status, "no_data");
});
test("Bound retention, separate process lifetimes, ignore peaks and correlate references", async (t) => {
  const call = await setup(t);
  const traceId = randomUUID();
  consumeIpc(
    marker +
      JSON.stringify({
        traceId,
        channel: "demo",
        side: "handler",
        senderId: 3,
        time,
        phase: "start",
      }),
    "main",
    true,
  );
  logs.push({
    seq: 42,
    time,
    source: "main",
    level: "warn",
    message: "private",
  });
  for (let i = 0; i <= 15; i++) {
    const p = {
      pid: 2,
      type: "Tab",
      creationTime: 2,
      cpuPercent: 85,
      memoryMB: 10 + i,
    };
    emit({
      time: time - (15 - i) * 5000,
      processes: [
        p,
        { ...p, pid: 3, memoryMB: i === 12 ? 1500 : 12 },
        { ...p, pid: 4, creationTime: i === 15 ? 6 : 5 },
      ],
      freezes:
        i === 14
          ? [{ id: 7, pid: 2, since: time - 5200 }]
          : i === 15
            ? [
                {
                  id: 7,
                  pid: 2,
                  since: time - 5200,
                  end: time - 100,
                  reason: "responsive",
                },
              ]
            : [],
    });
  }
  emit({});
  const result = await call("get_memory_growth");
  assert.equal(result.samples, 13);
  assert.deepEqual(
    result.growth.map((x) => x.status),
    [
      "sustained_growth",
      "below_threshold",
      "insufficient_data",
      "below_threshold",
    ],
  );
  assert.equal((await call("get_processes")).changes.length, 2);
  assert.equal(
    (await call("get_unresponsive_windows")).windows[0].durationMs,
    5100,
  );
  const { incidents } = await call("get_performance_incidents");
  assert.equal(incidents[0].logs[0].seq, 42);
  assert.equal(incidents[0].ipc[0].traceId, traceId);
  assert(!JSON.stringify(incidents).includes("private"));
  assert.equal(
    (await call("get_performance_history", { limit: 1, pid: 2 })).history[0]
      .processes.length,
    1,
  );
  emit({ session: randomUUID(), time: time - 60000 });
  assert.equal((await call("get_performance")).status, "stale");
  assert.equal((await call("get_memory_stats")).samples, 1);
});
test("Main SDK observes readiness, normalizes KiB, records freezes and detaches", async (t) => {
  const app = Object.assign(new EventEmitter(), {
    isReady: () => false,
    getAppMetrics: () => [
      {
        pid: 1,
        creationTime: 1,
        type: "Browser",
        memory: { workingSetSize: 2048 },
        cpu: { percentCPUUsage: 50 },
      },
    ],
  });
  const w = Object.assign(new EventEmitter(), {
    id: 4,
    getOSProcessId: () => 5,
  });
  const frames = [];
  t.mock.method(console, "debug", (s) =>
    frames.push(JSON.parse(s.slice(performanceMarker.length))),
  );
  assert.throws(() => installPerformanceTracing(app, { sampleIntervalMs: 0 }));
  const stop = installPerformanceTracing(app, { sampleIntervalMs: 250 });
  t.after(stop);
  assert.equal(installPerformanceTracing(app), stop);
  app.emit("web-contents-created", {}, w);
  w.emit("unresponsive");
  app.emit("ready");
  assert.equal(frames[0].processes[0].memoryMB, 2);
  assert.equal(frames[0].processes[0].cpuPercent, null);
  assert.equal(frames[0].freezes[0].pid, 5);
  w.emit("responsive");
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(frames[1].freezes[0].reason, "responsive");
  assert.equal(frames[1].processes[0].cpuPercent, 50);
  app.emit("will-quit");
  stop();
  assert.equal(w.eventNames().length + app.eventNames().length, 0);
});

test("CPU and memory episodes retain peaks and split at recovery and PID reuse", async (t) => {
  const call = await setup(t),
    session = randomUUID();
  for (let i = 0; i < 26; i++) {
    emit({
      session,
      time: time + i * 1000,
      sampleIntervalMs: 1000,
      loop: null,
      processes: [
        {
          pid: 8,
          creationTime: i < 24 ? 1 : 2,
          type: "Tab",
          cpuPercent: i === 22 ? 0 : 85,
          memoryMB: 1200 + i,
        },
      ],
      freezes:
        i === 1
          ? [
              {
                pid: 8,
                id: 42,
                since: time + 10,
                end: time + 510,
                reason: "responsive",
              },
            ]
          : [],
    });
  }
  const { incidents } = await call("get_performance_incidents");
  const cpu = incidents.filter((e) => e.kind === "cpuPercent");
  assert.deepEqual(
    cpu.map((e) => e.samples),
    [2, 1, 22],
  );
  const memory = incidents.filter((e) => e.kind === "memoryMB");
  assert.deepEqual(
    memory.map((e) => [e.samples, e.value]),
    [
      [2, 1225],
      [24, 1223],
    ],
  );
  const freeze = incidents.find((e) => e.kind === "unresponsive");
  assert.equal(freeze.webContentsId, 42);
  assert.equal(freeze.value, 500);
  assert.equal(freeze.durationMs, 500);
});
test("Brief pauses preserve growth and longer gaps reset it. Freeze duration never goes negative", async (t) => {
  const call = await setup(t),
    session = randomUUID();
  for (let i = 0; i <= 60; i++) {
    if (i >= 30 && i < 35) continue;
    emit({
      session,
      time: time + i * 500,
      sampleIntervalMs: 500,
      main: { ...base.main, heapUsedMB: 5 + i },
      freezes: [{ id: 2, pid: 0, since: time + 35000 }],
    });
  }
  assert.equal(
    (await call("get_memory_growth")).growth[0].status,
    "sustained_growth",
  );
  assert.equal(
    (await call("get_unresponsive_windows")).windows[0].durationMs,
    0,
  );
  emit({ session, time: time + 45001, sampleIntervalMs: 500 });
  assert.equal((await call("get_memory_growth")).growth[0].samples, 1);
});
test("Missing renderer and invalid CPU readings keep SDK samples usable", async (t) => {
  const call = await setup(t);
  const app = Object.assign(new EventEmitter(), {
    isReady: () => false,
    getAppMetrics: () =>
      [50, -1, NaN, Infinity].map((percentCPUUsage, pid) => ({
        pid: pid + 1,
        creationTime: 1,
        type: "Tab",
        memory: { workingSetSize: 1024 },
        cpu: { percentCPUUsage },
      })),
  });
  const w = Object.assign(new EventEmitter(), {
    id: 8,
    getOSProcessId: () => -1,
  });
  t.mock.method(console, "debug", (s) => consumePerformance(s, true));
  const stop = installPerformanceTracing(app, { sampleIntervalMs: 250 });
  t.after(stop);
  app.emit("web-contents-created", {}, w);
  w.emit("unresponsive");
  app.emit("ready");
  await new Promise((resolve) => setTimeout(resolve, 350));
  const snapshot = await call("get_performance");
  assert(snapshot.samples >= 2);
  assert.deepEqual(
    snapshot.processes.map((p) => p.cpuPercent),
    [50, null, null, null],
  );
  assert.equal((await call("get_unresponsive_windows")).windows[0].pid, 0);
});
