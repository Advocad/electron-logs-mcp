import { registerDomTools } from "./dom.ts";
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readOnlyAnnotations } from "./ipc.ts";

// Only V8's numeric node table is needed. Discard edges, names and the string
// table as chunks arrive. Never copy free-form type labels into tool output.
const known = new Set([
  "hidden",
  "array",
  "string",
  "object",
  "code",
  "closure",
  "regexp",
  "number",
  "native",
  "synthetic",
  "concatenated string",
  "sliced string",
  "symbol",
  "bigint",
  "object shape",
]);
type Row = { type: string; count: number; shallowBytes: number };
export function nodeSummary() {
  let header = "",
    tail = "",
    width = 0,
    types: string[] = [];
  let expected = 0,
    typeIndex = -1,
    sizeIndex = -1,
    position = 0,
    count = 0,
    shallowBytes = 0,
    done = false;
  const groups = new Map<string, Row>();
  let type = "other",
    size = 0;
  function invalid(): never {
    throw Error("Invalid V8 node table");
  }
  function push(chunk: string) {
    if (done) return;
    if (!width) {
      header += chunk;
      const start = /,\s*"nodes"\s*:\s*\[/.exec(header);
      if (!start) {
        if (header.length > 65536) invalid();
        return;
      }
      if (start.index > 65536) invalid();
      const { snapshot } = JSON.parse(header.slice(0, start.index) + "}");
      const names = snapshot?.meta?.node_fields;
      expected = snapshot?.node_count;
      if (
        !Array.isArray(names) ||
        names.length > 64 ||
        !Number.isSafeInteger(expected) ||
        expected < 1
      )
        invalid();
      width = names.length;
      typeIndex = names.indexOf("type");
      sizeIndex = names.indexOf("self_size");
      types = snapshot.meta.node_types[typeIndex];
      if (typeIndex < 0 || sizeIndex < 0 || !Array.isArray(types)) invalid();
      chunk = header.slice(start.index + start[0].length);
      header = "";
    }
    const end = chunk.indexOf("]");
    const tokens = (tail + (end < 0 ? chunk : chunk.slice(0, end))).split(",");
    tail = end < 0 ? tokens.pop()! : "";
    if (tail.length > 64) invalid();
    for (const token of tokens) {
      if (!/^\s*\d+\s*$/.test(token)) invalid();
      const column = position++ % width;
      if (column === typeIndex) {
        const label = types[Number(token)];
        if (typeof label !== "string") invalid();
        type = known.has(label) ? label : "other";
      }
      if (column === sizeIndex) size = Number(token);
      if (column === width - 1) {
        count++;
        shallowBytes += size;
        if (count > expected || !Number.isSafeInteger(shallowBytes)) invalid();
        const entry = groups.get(type) ?? { type, count: 0, shallowBytes: 0 };
        entry.count++;
        entry.shallowBytes += size;
        groups.set(type, entry);
      }
    }
    done = end >= 0;
  }
  function finish() {
    if (!done || count !== expected || position !== expected * width) invalid();
    return {
      count,
      shallowBytes,
      groups: [...groups.values()].sort(
        (a, b) => b.shallowBytes - a.shallowBytes,
      ),
    };
  }
  return { push, finish };
}
type Summary = ReturnType<ReturnType<typeof nodeSummary>["finish"]>;
type Target = { url: string; session: object };
type Capture = (url: string, signal: AbortSignal) => Promise<Summary>;

// Isolate the snapshot stream from the log connection, including late chunks
// after cancellation. Only use URLs validated by local target discovery.
export const captureHeap: Capture = (url, signal) =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const parser = nodeSummary();
    let bytes = 0,
      closed = false;
    function finish(result?: Summary) {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", cancel);
      socket.onmessage = null;
      socket.onopen = null;
      socket.close();
      if (result) resolve(result);
      else reject(Error("Snapshot unavailable"));
    }
    function cancel() {
      finish();
    }
    socket.onclose = socket.onerror = cancel;
    socket.onopen = () => {
      try {
        socket.send(
          JSON.stringify({
            id: 1,
            method: "HeapProfiler.takeHeapSnapshot",
            params: { reportProgress: false },
          }),
        );
      } catch {
        cancel();
      }
    };
    socket.onmessage = ({ data }) => {
      try {
        if (
          typeof data !== "string" ||
          data.length > 2 * 1024 * 1024 ||
          (bytes += Buffer.byteLength(data)) > 128 * 1024 * 1024
        )
          return cancel();
        const message = JSON.parse(data);
        if (message.method === "HeapProfiler.addHeapSnapshotChunk") {
          if (typeof message.params?.chunk !== "string") return cancel();
          parser.push(message.params.chunk);
        }
        if (message.id === 1)
          finish(
            !message.error && message.result ? parser.finish() : undefined,
          );
      } catch {
        cancel();
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
function compare(before: Summary, after: Summary) {
  const rows = new Map<string, Row>();
  for (const [summary, sign] of [
    [before, -1],
    [after, 1],
  ] as const) {
    for (const r of summary.groups) {
      const row = rows.get(r.type) ?? {
        type: r.type,
        count: 0,
        shallowBytes: 0,
      };
      row.count += sign * r.count;
      row.shallowBytes += sign * r.shallowBytes;
      rows.set(r.type, row);
    }
  }
  return {
    count: after.count - before.count,
    shallowBytes: after.shallowBytes - before.shallowBytes,
    groups: [...rows.values()].sort((a, b) => b.shallowBytes - a.shallowBytes),
  };
}
export function registerHeapTools(
  server: McpServer,
  lookup: (target: string) => Target | undefined,
  capture: Capture = captureHeap,
) {
  registerDomTools(server, lookup);
  const history = new Map<
    string,
    { session: object; time: number; summary: Summary }
  >();
  let busy = false;
  const reply = (data: object, isError = false) => ({
    isError,
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  });
  const fail = (error: string) => reply({ error }, true);
  server.registerTool(
    "take_heap_snapshot",
    {
      description:
        "Capture a V8 heap summary for one connected target. May pause the app and trigger GC. Use only on explicit request. Returns counts and shallow bytes by type, never raw values.",
      inputSchema: {
        target: z
          .string()
          .min(1)
          .max(512)
          .describe("Exact open main/ or page/ target ID from get_status."),
      },
      annotations: {
        ...readOnlyAnnotations,
        readOnlyHint: false,
        idempotentHint: false,
      },
    },
    async ({ target }, { signal }) => {
      const current = lookup(target);
      if (!current) return fail("target_unavailable");
      if (busy) return fail("capture_in_progress");
      busy = true;
      const timeout = AbortSignal.timeout(60000);
      try {
        const summary = await capture(
          current.url,
          AbortSignal.any([signal, timeout]),
        );
        if (lookup(target)?.session !== current.session)
          return fail("target_changed");
        const snapshotId = randomUUID(),
          time = Date.now();
        history.set(snapshotId, { session: current.session, time, summary });
        if (history.size > 8) history.delete(history.keys().next().value!);
        return reply({ snapshotId, target, time, ...summary });
      } catch {
        return fail(
          timeout.aborted
            ? "capture_timeout"
            : signal.aborted
              ? "capture_cancelled"
              : "capture_failed",
        );
      } finally {
        busy = false;
      }
    },
  );
  const pair = {
    before: z.uuid().describe("Earlier snapshotId from take_heap_snapshot."),
    after: z.uuid().describe("Later snapshotId from the same target session."),
  };
  function select(before: string, after: string) {
    const a = history.get(before),
      b = history.get(after);
    if (!a || !b) return "snapshot_not_found";
    if (a.session !== b.session) return "session_mismatch";
    const ids = [...history.keys()];
    const start = ids.indexOf(before),
      end = ids.indexOf(after);
    if (start >= end) return "invalid_order";
    const samples = [...history.values()]
      .slice(start, end + 1)
      .filter((x) => x.session === a.session)
      .map((x) => x.summary);
    return {
      from: a.time,
      to: b.time,
      samples,
      delta: compare(a.summary, b.summary),
    };
  }
  server.registerTool(
    "compare_heap_snapshots",
    {
      description:
        "Compare two saved summaries in capture order from one target session. Positive deltas indicate more nodes or shallow bytes, not retained size or proof of a leak.",
      inputSchema: pair,
      annotations: readOnlyAnnotations,
    },
    async ({ before, after }) => {
      const range = select(before, after);
      if (typeof range === "string") return fail(range);
      const { from, to, delta } = range;
      return reply({ before, after, from, to, delta });
    },
  );
  server.registerTool(
    "get_memory_leak_suspects",
    {
      description:
        "Rank V8 types growing in both count and shallow bytes between saved snapshots. Checks intermediate samples for repeated growth. No new capture, retaining paths or proof of a leak.",
      annotations: readOnlyAnnotations,
      inputSchema: {
        ...pair,
        minBytes: z
          .number()
          .int()
          .positive()
          .default(1)
          .describe(
            "Minimum net increase in shallow bytes per type, inclusive.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(16)
          .default(5)
          .describe("Maximum candidates ranked by net byte growth."),
      },
    },
    async ({ before, after, minBytes, limit }) => {
      const range = select(before, after);
      if (typeof range === "string") return fail(range);
      const { samples, delta, from, to } = range;
      const candidates = delta.groups
        .filter((g) => g.count > 0 && g.shallowBytes >= minBytes)
        .map((g) => {
          const series = samples.map((s) => {
            const row = s.groups.find((r) => r.type === g.type);
            return {
              count: row?.count ?? 0,
              shallowBytes: row?.shallowBytes ?? 0,
            };
          });
          const repeated =
            series.length >= 3 &&
            series.every(
              (v, i) =>
                !i ||
                (v.count > series[i - 1].count &&
                  v.shallowBytes > series[i - 1].shallowBytes),
            );
          return {
            type: g.type,
            countDelta: g.count,
            shallowBytesDelta: g.shallowBytes,
            trend: repeated ? "repeated_growth" : "net_growth",
            series,
          };
        });
      return reply({
        before,
        after,
        from,
        to,
        samples: samples.length,
        total: candidates.length,
        suspects: candidates.slice(0, limit),
        caveat:
          "Growth can include normal caches. Reproduce after warm-up and inspect retaining paths before diagnosing a leak.",
      });
    },
  );
}
