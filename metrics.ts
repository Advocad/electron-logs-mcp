import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { performanceMarker } from "./performance.ts";
import { nearbyIpc, readOnlyAnnotations } from "./ipc.ts";

const num = z.number().nonnegative(),
  int = num.int();
const proc = z.strictObject({
  pid: int,
  creationTime: num,
  type: z.string().max(64),
  cpuPercent: num.nullable(),
  memoryMB: num,
  privateMB: num.optional(),
});
const frame = z.strictObject({
  session: z.uuid(),
  time: int,
  readyMs: num.nullable(),
  sampleIntervalMs: int.min(250).max(60000),
  historyMinutes: int.min(1).max(30),
  thresholds: z.strictObject({
    cpuPercent: num.positive(),
    memoryMB: num.positive(),
    eventLoopLagMs: num.positive(),
    memoryGrowthMBPerMin: num.positive(),
  }),
  processes: z.array(proc).max(128),
  truncated: z.boolean(),
  main: z.strictObject({
    pid: int,
    heapUsedMB: num,
    heapTotalMB: num,
    externalMB: num,
    rssMB: num,
  }),
  loop: z.strictObject({ p95Ms: num, maxMs: num, meanMs: num }).nullable(),
  freezes: z
    .array(
      z.strictObject({
        id: int,
        pid: int,
        since: int,
        end: int.optional(),
        reason: z.enum(["responsive", "destroyed"]).optional(),
      }),
    )
    .max(200),
});
type Frame = z.infer<typeof frame>;
type Process = z.infer<typeof proc>;
const history: Frame[] = [];
const key = (p: Process) => p.pid + "/" + p.creationTime;
export function consumePerformance(message: string, main: boolean) {
  if (!message.startsWith(performanceMarker)) return false;
  if (!main || message.length > 65536) return true;
  let data: unknown;
  try {
    data = JSON.parse(message.slice(performanceMarker.length));
  } catch {
    return true;
  }
  const parsed = frame.safeParse(data);
  if (!parsed.success) return true;
  const f = parsed.data,
    last = history.at(-1);
  if (last?.session !== f.session) history.length = 0;
  else if (f.time <= last.time) return true;
  history.push(f);
  while (
    history.length > 7200 ||
    history[0].time < f.time - f.historyMinutes * 60000
  )
    history.shift();
  return true;
}

function lifecycle(rows: Frame[]) {
  const changes = [];
  for (let i = 1; i < rows.length; i++) {
    const before = rows[i - 1],
      after = rows[i];
    if (before.truncated || after.truncated) continue;
    const old = new Set(before.processes.map(key)),
      current = new Set(after.processes.map(key));
    for (const p of before.processes)
      if (!current.has(key(p)))
        changes.push({
          time: after.time,
          event: "disappeared",
          pid: p.pid,
          creationTime: p.creationTime,
          type: p.type,
        });
    for (const p of after.processes)
      if (!old.has(key(p)))
        changes.push({
          time: after.time,
          event: "appeared",
          pid: p.pid,
          creationTime: p.creationTime,
          type: p.type,
        });
  }
  return changes;
}
function freezes(rows: Frame[]) {
  const events = new Map<string, Frame["freezes"][number]>();
  for (const f of rows)
    for (const e of f.freezes) events.set(e.id + "/" + e.since, e);
  const time = rows.at(-1)!.time;
  const current = new Set(
    rows
      .at(-1)!
      .freezes.filter((e) => e.end === undefined)
      .map((e) => e.id + "/" + e.since),
  );
  return Array.from(events, ([id, e]) => ({
    ...e,
    status: e.reason ?? (current.has(id) ? "unresponsive" : "unknown"),
    durationMs:
      e.end !== undefined || current.has(id)
        ? Math.max(0, (e.end ?? time) - e.since)
        : null,
  }));
}

// Compare three successive low-water marks to discount transient allocation peaks.
function growth(rows: Frame[], pid?: number) {
  const last = rows.at(-1)!;
  const series = new Map<string, { time: number; value: number }[]>();
  function add(id: string, time: number, value: number) {
    let points = series.get(id);
    if (
      !points ||
      time - points.at(-1)!.time > Math.max(15000, last.sampleIntervalMs * 3)
    ) {
      points = [];
      series.set(id, points);
    }
    points.push({ time, value });
  }
  for (const f of rows) {
    for (const p of f.processes)
      if (pid === undefined || pid === p.pid) add(key(p), f.time, p.memoryMB);
    if (pid === undefined || pid === f.main.pid)
      add("heap", f.time, f.main.heapUsedMB);
  }
  function analyze(
    id: string,
    pid: number,
    metric: string,
    creationTime?: number,
  ) {
    const points = series.get(id)!;
    const elapsedMs = last.time - points[0].time;
    const base = {
      pid,
      creationTime,
      metric,
      samples: points.length,
      elapsedMs,
    };
    if (points.length < 6 || elapsedMs < 30000)
      return { ...base, status: "insufficient_data" };
    const lows = [0, 1, 2].map((i) =>
      points
        .slice(
          Math.floor((points.length * i) / 3),
          Math.floor((points.length * (i + 1)) / 3),
        )
        .reduce((a, b) => (a.value <= b.value ? a : b)),
    );
    const delta = lows[2].value - lows[0].value;
    const mbPerMin = (delta * 60000) / (lows[2].time - lows[0].time);
    const sustained =
      lows[0].value < lows[1].value && lows[1].value < lows[2].value;
    return {
      ...base,
      lowWaterMB: lows.map((p) => p.value),
      mbPerMin,
      status:
        sustained && mbPerMin >= last.thresholds.memoryGrowthMBPerMin
          ? "sustained_growth"
          : "below_threshold",
    };
  }
  const results = last.processes
    .filter((p) => pid === undefined || p.pid === pid)
    .map((p) => analyze(key(p), p.pid, "workingSet", p.creationTime));
  if (pid === undefined || pid === last.main.pid)
    results.push(analyze("heap", last.main.pid, "mainHeap"));
  return results;
}

type Log = { time: number; seq: number; source: string; level: string };
function incidents(rows: Frame[], logs: Log[], limit: number) {
  const last = rows.at(-1)!;
  type Incident = {
    time: number;
    kind: string;
    pid: number;
    value: number | null;
    webContentsId?: number;
    durationMs?: number | null;
    lastTime?: number;
    samples?: number;
  };
  const events: Incident[] = [];
  type Episode = Incident & {
    lastTime: number;
    samples: number;
    value: number;
  };
  let previous = new Map<string, Episode>();
  for (const f of rows) {
    const current = new Map<string, Episode>();
    function breach(p: Process, kind: "cpuPercent" | "memoryMB") {
      const value = p[kind];
      if (value === null || value < f.thresholds[kind]) return;
      const id = key(p) + "/" + kind;
      const prior = previous.get(id);
      if (
        prior &&
        f.time - prior.lastTime <= Math.max(15000, 3 * f.sampleIntervalMs)
      ) {
        prior.lastTime = f.time;
        prior.samples++;
        prior.value = Math.max(prior.value, value);
        current.set(id, prior);
      } else {
        const event = {
          time: f.time,
          kind,
          pid: p.pid,
          value,
          lastTime: f.time,
          samples: 1,
        };
        events.push(event);
        current.set(id, event);
      }
    }
    for (const p of f.processes) {
      breach(p, "cpuPercent");
      breach(p, "memoryMB");
    }
    previous = current;
    if (f.loop && f.loop.maxMs >= f.thresholds.eventLoopLagMs)
      events.push({
        time: f.time,
        kind: "eventLoopLagMs",
        pid: f.main.pid,
        value: f.loop.maxMs,
      });
  }
  for (const e of freezes(rows))
    events.push({
      time: e.since,
      kind: "unresponsive",
      pid: e.pid,
      webContentsId: e.id,
      durationMs: e.durationMs,
      value: e.durationMs,
    });
  for (const g of growth(rows))
    if (g.status === "sustained_growth" && "mbPerMin" in g)
      events.push({
        time: last.time,
        kind: g.metric + "MBPerMin",
        pid: g.pid,
        value: g.mbPerMin,
      });
  return events
    .sort((a, b) => b.time - a.time)
    .slice(0, limit)
    .map((e) => ({
      ...e,
      logs: logs
        .filter((l) => Math.abs(l.time - e.time) <= 2000)
        .slice(-10)
        .map(({ seq, time, level, source }) => ({ seq, time, level, source })),
      ipc: nearbyIpc(e.time),
    }));
}

export function registerPerformanceTools(server: McpServer, logs: Log[]) {
  const range = {
    minutes: z
      .number()
      .positive()
      .max(30)
      .optional()
      .describe(
        "Look back from the latest sample in minutes. Omit for all retained history.",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(20)
      .describe(
        "Maximum recent history entries, changes, windows or incidents.",
      ),
  };
  const filter = {
    ...range,
    pid: int
      .optional()
      .describe(
        "OS process ID from get_processes. Main heap and loop context remain in history.",
      ),
  };
  const snapshot = {
    minutes: range.minutes.describe(
      "Window in minutes for sample count and start time. Values always reflect the latest sample.",
    ),
    limit: range.limit.describe("Legacy option. Omit for a single snapshot."),
  };
  type Query = { minutes?: number; limit: number; pid?: number };
  function tool(
    name: string,
    description: string,
    inputSchema: typeof range | typeof filter,
    read: (rows: Frame[], last: Frame, q: Query) => object,
  ) {
    server.registerTool(
      name,
      { description, inputSchema, annotations: readOnlyAnnotations },
      async (q: Query) => {
        const last = history.at(-1);
        const rows = last
          ? history.filter(
              (f) => f.time >= last.time - (q.minutes ?? 30) * 60000,
            )
          : [];
        const result = last
          ? {
              status:
                Date.now() - last.time >
                Math.max(5000, 3 * last.sampleIntervalMs)
                  ? "stale"
                  : "ok",
              time: last.time,
              from: rows[0].time,
              samples: rows.length,
              truncated: last.truncated,
              ...read(rows, last, q),
            }
          : {
              status: "no_data",
              hint: "Install performance tracing in Electron main and connect Inspector.",
            };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
        };
      },
    );
  }
  tool(
    "get_processes",
    "List current OS PIDs and process types. Check which processes appeared or disappeared after opening or closing a window.",
    range,
    (rows, last, q) => ({
      processes: last.processes,
      changes: lifecycle(rows).slice(-q.limit),
    }),
  );
  tool(
    "get_performance",
    "Start here for a current CPU and memory overview, main startup readiness, thresholds and loop delay.",
    snapshot,
    (_, last) => ({
      readyMs: last.readyMs,
      thresholds: last.thresholds,
      processes: last.processes,
      main: last.main,
      loop: last.loop,
    }),
  );
  tool(
    "get_performance_history",
    "Inspect raw CPU, memory and loop samples over time to compare spikes. For sustained trends use get_memory_growth.",
    filter,
    (rows, _, q) => ({
      history: rows.slice(-q.limit).map(({ time, processes, main, loop }) => ({
        time,
        processes: processes.filter(
          (p) => q.pid === undefined || p.pid === q.pid,
        ),
        main,
        loop,
      })),
    }),
  );
  tool(
    "get_memory_stats",
    "Inspect current memory in MiB by process and compare main RSS, V8 heap and external memory.",
    snapshot,
    (_, last) => ({
      main: last.main,
      processes: last.processes.map(
        ({ pid, type, creationTime, memoryMB, privateMB }) => ({
          pid,
          type,
          creationTime,
          memoryMB,
          privateMB,
        }),
      ),
    }),
  );
  tool(
    "get_memory_growth",
    "Check sustained working-set and main heap growth in MiB/min. Needs six samples spanning 30 seconds. Cannot prove a leak.",
    {
      minutes: range.minutes,
      limit: range.limit.describe(
        "Legacy option. Omit to analyze the full window. Use pid to narrow results.",
      ),
      pid: filter.pid.describe(
        "OS process ID to analyze across the selected interval.",
      ),
    },
    (rows, _, q) => ({ growth: growth(rows, q.pid) }),
  );
  tool(
    "get_event_loop_stats",
    "Check main thread stalls using latest and historical event loop delay (p95, max and mean in ms).",
    range,
    (rows, last, q) => ({
      latest: last.loop,
      history: rows.slice(-q.limit).map(({ time, loop }) => ({ time, loop })),
    }),
  );
  tool(
    "get_unresponsive_windows",
    "Identify frozen windows and recoveries by WebContents ID, duration in ms and OS PID (0 if unknown).",
    range,
    (rows, _, q) => ({
      windows: freezes(rows)
        .sort((a, b) => b.since - a.since)
        .slice(0, q.limit),
    }),
  );
  tool(
    "get_performance_incidents",
    "Correlate CPU and memory episodes, loop spikes, growth and freezes with logs and IPC within two seconds of onset. Timing alone cannot establish cause.",
    range,
    (rows, _, q) => ({ incidents: incidents(rows, logs, q.limit) }),
  );
}
