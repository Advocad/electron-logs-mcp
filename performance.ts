import { monitorEventLoopDelay } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";

export const performanceMarker = "[electron-logs-mcp:perf:1]";
const defaults = {
  cpuPercent: 80,
  memoryMB: 1024,
  eventLoopLagMs: 100,
  memoryGrowthMBPerMin: 10,
};
export interface PerformanceOptions {
  sampleIntervalMs?: number;
  historyMinutes?: number;
  thresholds?: Partial<typeof defaults>;
}
interface MetricsApp extends EventEmitter {
  isReady(): boolean;
  getAppMetrics(): Array<{
    pid: number;
    creationTime: number;
    type: string;
    cpu: { percentCPUUsage: number };
    memory: { workingSetSize: number; privateBytes?: number };
  }>;
}
interface Contents extends EventEmitter {
  id: number;
  getOSProcessId(): number;
}
type Freeze = {
  id: number;
  pid: number;
  since: number;
  end?: number;
  reason?: "responsive" | "destroyed";
};
const installed = new WeakMap<MetricsApp, () => void>();

/** Install once before app ready. The returned function stops all instrumentation. */
export function installPerformanceTracing(
  app: MetricsApp,
  options: PerformanceOptions = {},
): () => void {
  const existing = installed.get(app);
  if (existing) return existing;
  const { sampleIntervalMs = 2000, historyMinutes = 30 } = options;
  const thresholds = { ...defaults, ...options.thresholds };
  if (
    !Number.isInteger(sampleIntervalMs) ||
    sampleIntervalMs < 250 ||
    sampleIntervalMs > 60000 ||
    !Number.isInteger(historyMinutes) ||
    historyMinutes < 1 ||
    historyMinutes > 30 ||
    Object.values(thresholds).some((n) => !Number.isFinite(n) || n <= 0)
  )
    throw new RangeError("Invalid performance tracing options");
  const session = randomUUID();
  const delay = monitorEventLoopDelay({ resolution: 20 });
  const active = new Map<number, Freeze>();
  const completed: Freeze[] = [];
  const detach = new Set<() => void>();
  function created(_: unknown, w: Contents) {
    const id = w.id;
    function freeze() {
      if (!active.has(id))
        active.set(id, {
          id,
          pid: Math.max(0, w.getOSProcessId()),
          since: Date.now(),
        });
    }
    function finish(reason: "responsive" | "destroyed") {
      const entry = active.get(id);
      if (!entry) return;
      completed.push({ ...entry, end: Date.now(), reason });
      if (completed.length > 100) completed.shift();
      active.delete(id);
    }
    const resume = () => finish("responsive");
    function destroy() {
      finish("destroyed");
      w.off("unresponsive", freeze);
      w.off("responsive", resume);
      w.off("destroyed", destroy);
      detach.delete(destroy);
    }
    detach.add(destroy);
    w.on("unresponsive", freeze);
    w.on("responsive", resume);
    w.on("destroyed", destroy);
  }
  let readyMs: number | null = null;
  let timer: NodeJS.Timeout | undefined;
  let previous = new Set<string>();
  function sample() {
    const raw = app.getAppMetrics();
    const processes = raw
      .slice(0, 128)
      .map(({ pid, creationTime, type, cpu, memory }) => ({
        pid,
        creationTime,
        type,
        cpuPercent:
          previous.has(pid + "/" + creationTime) &&
          Number.isFinite(cpu.percentCPUUsage) &&
          cpu.percentCPUUsage >= 0
            ? cpu.percentCPUUsage
            : null,
        memoryMB: memory.workingSetSize / 1024,
        privateMB:
          memory.privateBytes === undefined
            ? undefined
            : memory.privateBytes / 1024,
      }));
    previous = new Set(processes.map((p) => p.pid + "/" + p.creationTime));
    const { heapUsed, heapTotal, external, rss } = process.memoryUsage();
    const frame = {
      session,
      time: Date.now(),
      readyMs,
      sampleIntervalMs,
      historyMinutes,
      thresholds,
      processes,
      truncated: raw.length > processes.length || active.size > 100,
      main: {
        pid: process.pid,
        heapUsedMB: heapUsed / 2 ** 20,
        heapTotalMB: heapTotal / 2 ** 20,
        externalMB: external / 2 ** 20,
        rssMB: rss / 2 ** 20,
      },
      loop: delay.count
        ? {
            p95Ms: delay.percentile(95) / 1e6,
            maxMs: delay.max / 1e6,
            meanMs: delay.mean / 1e6,
          }
        : null,
      freezes: [...active.values()].slice(0, 100).concat(completed),
    };
    delay.reset();
    console.debug(performanceMarker + JSON.stringify(frame));
    completed.length = 0;
  }
  function tick() {
    try {
      sample();
    } catch {
      previous.clear();
      delay.reset();
    }
  }
  function start() {
    delay.enable();
    tick();
    timer = setInterval(tick, sampleIntervalMs);
    timer.unref();
  }
  function ready() {
    readyMs = process.uptime() * 1000;
    start();
  }
  function stop() {
    if (!installed.delete(app)) return;
    clearInterval(timer);
    delay.disable();
    app.off("ready", ready);
    app.off("will-quit", stop);
    app.off("web-contents-created", created);
    for (const remove of detach) remove();
  }
  installed.set(app, stop);
  app.on("web-contents-created", created);
  app.once("will-quit", stop);
  if (app.isReady()) start();
  else app.once("ready", ready);
  return stop;
}
