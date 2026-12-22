import { createHmac, randomBytes } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readOnlyAnnotations } from "./ipc.ts";

const state = z.enum([
  "pending",
  "finished",
  "failed",
  "canceled",
  "redirected",
  "interrupted",
]);
type RequestRow = {
  id: number;
  target: string;
  time: number;
  method: string;
  origin: string;
  route: string;
  type: string;
  state: z.infer<typeof state>;
  status?: number;
  durationMs?: number;
  bytes?: number;
  cached?: boolean;
  error?: string;
};
type Issue = {
  id: number;
  target: string;
  time: number;
  source: string;
  level: string;
  category: string;
  directive?: string;
  origin?: string;
  requestId?: number;
};
const finite = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n >= 0;
const methods = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "CONNECT",
  "TRACE",
]);
const types = new Set([
  "Document",
  "Stylesheet",
  "Image",
  "Media",
  "Font",
  "Script",
  "TextTrack",
  "XHR",
  "Fetch",
  "Prefetch",
  "EventSource",
  "Manifest",
  "SignedExchange",
  "Ping",
  "CSPViolationReport",
  "Preflight",
  "Other",
]);
const sources = new Set([
  "xml",
  "javascript",
  "network",
  "storage",
  "appcache",
  "rendering",
  "security",
  "deprecation",
  "worker",
  "violation",
  "intervention",
  "recommendation",
  "other",
]);
function address(raw: unknown) {
  const u = typeof raw === "string" ? URL.parse(raw) : null;
  return u &&
    (u.protocol === "http:" ||
      u.protocol === "https:" ||
      (u.protocol === "app:" && /^[a-zA-Z0-9._-]+$/.test(u.hostname)))
    ? u
    : undefined;
}
function originOf(u: URL) {
  return u.protocol === "app:" ? "app://" + u.host : u.origin;
}
function category(text: unknown) {
  if (typeof text !== "string") return "browser";
  if (/content.security.policy|\bcsp\b/i.test(text)) return "csp";
  if (/\bcors\b|cross.origin/i.test(text)) return "cors";
  if (/mixed content/i.test(text)) return "mixed-content";
  if (/failed to load resource/i.test(text)) return "resource";
  if (/deprecated/i.test(text)) return "deprecation";
  return "browser";
}
function applyResponse(row: RequestRow, response: any) {
  const status = response?.status;
  if (Number.isInteger(status) && status >= 100 && status <= 599)
    row.status = status;
  if (response?.fromDiskCache || response?.fromPrefetchCache) row.cached = true;
}
function failure(p: any) {
  if (p.corsErrorStatus) return "cors";
  if (p.blockedReason === "csp") return "csp";
  if (p.blockedReason) return "blocked";
  return typeof p.errorText === "string" &&
    /^net::ERR_[A-Z0-9_]{1,60}$/.test(p.errorText)
    ? p.errorText
    : "network";
}

// The only persisted route labels are operator-supplied templates or opaque IDs.
// No CDP request/response objects, headers or free-form browser messages are retained.
export function createNetworkStore(
  routes = process.env.NETWORK_ROUTES ?? "",
  capacity = 3000,
) {
  const key = randomBytes(32);
  const templates = routes
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x.length <= 160 && /^\/[A-Za-z0-9._:/-]*$/.test(x))
    .slice(0, 100)
    .map((label) => ({ label, parts: label.split("/") }));
  function route(u: URL) {
    const parts = u.pathname.split("/");
    const template = templates.find(
      (t) =>
        t.parts.length === parts.length &&
        t.parts.every((part, i) =>
          part.startsWith(":") ? !!parts[i] : part === parts[i],
        ),
    );
    return (
      template?.label ??
      "path-" +
        createHmac("sha256", key)
          .update(originOf(u) + u.pathname)
          .digest("hex")
          .slice(0, 16)
    );
  }
  let seq = 0;
  const requests = new Map<number, RequestRow>();
  const issues: Issue[] = [];
  const active = new Map<string, { row: RequestRow; start: number }>();
  const identifiers = new Map<number, string>();
  function finish(k: string, p: any, end: RequestRow["state"]) {
    const current = active.get(k);
    if (!current) return;
    const { row, start } = current;
    row.state = end;
    if (finite(p.timestamp) && p.timestamp >= start)
      row.durationMs = Math.round((p.timestamp - start) * 1000);
    if (finite(p.encodedDataLength)) row.bytes = p.encodedDataLength;
    active.delete(k);
  }
  function disconnect(target: string) {
    for (const [k, { row }] of active)
      if (row.target === target) finish(k, {}, "interrupted");
    for (const [k, id] of recent)
      if (requests.get(id)?.target === target) recent.delete(k);
  }
  const recent = new Map<string, number>();
  function consume(target: string, method: string, p: any) {
    if (method === "Log.entryAdded") {
      const e = p.entry;
      if (!e || !["warning", "error"].includes(e.level)) return;
      const requestId =
        typeof e.networkRequestId === "string"
          ? recent.get(JSON.stringify([target, e.networkRequestId]))
          : undefined;
      const url = address(e.url);
      const origin = url
        ? originOf(url)
        : requestId
          ? requests.get(requestId)?.origin
          : undefined;
      const issue = category(e.text);
      // Persist only known directive names, never the policy or blocked URL.
      const directive =
        issue === "csp"
          ? /directive(?:\s*:)?\s*["']?((?:default|connect|img|style|script|font|frame|worker|object|media|child|manifest)-src(?:-elem|-attr)?|frame-ancestors|base-uri|form-action)(?=[\s"';]|$)/i
              .exec(e.text)?.[1]
              ?.toLowerCase()
          : undefined;
      issues.push({
        id: ++seq,
        target,
        time: finite(e.timestamp) ? Math.floor(e.timestamp) : Date.now(),
        level: e.level,
        source: sources.has(e.source) ? e.source : "other",
        category: issue,
        directive,
        origin,
        requestId,
      });
      if (issues.length > Math.min(capacity, 1000)) issues.shift();
      return;
    }
    if (
      typeof p.requestId !== "string" ||
      !p.requestId ||
      p.requestId.length > 256
    )
      return;
    const k = JSON.stringify([target, p.requestId]);
    const current = active.get(k);
    if (method === "Network.requestWillBeSent") {
      if (current) {
        if (p.redirectResponse) applyResponse(current.row, p.redirectResponse);
        finish(k, p, p.redirectResponse ? "redirected" : "interrupted");
      }
      recent.delete(k);
      const u = address(p.request?.url);
      if (!u || !finite(p.timestamp)) return;
      const row: RequestRow = {
        id: ++seq,
        target,
        time: finite(p.wallTime) ? Math.floor(p.wallTime * 1000) : Date.now(),
        origin: originOf(u),
        route: route(u),
        method: methods.has(p.request.method) ? p.request.method : "OTHER",
        type: types.has(p.type) ? p.type : "Other",
        state: "pending",
      };
      requests.set(row.id, row);
      identifiers.set(row.id, k);
      recent.set(k, row.id);
      active.set(k, { row, start: p.timestamp });
      if (requests.size > capacity) {
        const id = requests.keys().next().value!;
        const old = identifiers.get(id)!;
        if (recent.get(old) === id) recent.delete(old);
        if (active.get(old)?.row.id === id) active.delete(old);
        requests.delete(id);
        identifiers.delete(id);
      }
      return;
    }
    if (!current) return;
    const row = current.row;
    if (method === "Network.responseReceived") {
      applyResponse(row, p.response);
      if (types.has(p.type)) row.type = p.type;
    } else if (method === "Network.requestServedFromCache") row.cached = true;
    else if (method === "Network.loadingFinished") {
      finish(k, p, (row.status ?? 0) >= 400 ? "failed" : "finished");
    } else if (method === "Network.loadingFailed") {
      if (!p.canceled) row.error = failure(p);
      finish(k, p, p.canceled ? "canceled" : "failed");
    }
  }
  return { consume, disconnect, requests, issues };
}
export const network = createNetworkStore();

const common = {
  target: z
    .string()
    .max(512)
    .optional()
    .describe("Exact page target ID from get_status."),
  origin: z
    .string()
    .max(512)
    .optional()
    .describe("Exact scheme and host including any port, without a path."),
  sinceMs: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      "Include events at or after this Unix timestamp in milliseconds.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(30)
    .describe("Maximum matching entries to return."),
};
const filters = {
  ...common,
  method: z
    .string()
    .max(16)
    .optional()
    .describe("HTTP method, e.g. GET or POST."),
  route: z
    .string()
    .max(160)
    .optional()
    .describe(
      "Exact template or opaque path ID from get_network_requests. Omit to discover routes.",
    ),
  type: z
    .string()
    .max(40)
    .optional()
    .describe(
      "Case-sensitive Chromium resource type, e.g. Fetch, XHR or Script.",
    ),
  status: z
    .number()
    .int()
    .min(100)
    .max(599)
    .optional()
    .describe("Exact HTTP response code, e.g. 503."),
  state: state
    .optional()
    .describe("Recorded outcome or pending for in-flight requests."),
};
type Query = z.infer<z.ZodObject<typeof filters>>;
function matches(r: RequestRow | Issue, q: Query) {
  return (
    (q.target === undefined || q.target === r.target) &&
    (q.origin === undefined || q.origin === r.origin) &&
    r.time >= (q.sinceMs ?? 0)
  );
}
function stats(rows: RequestRow[]) {
  const durations = rows
    .flatMap((r) => (r.durationMs === undefined ? [] : [r.durationMs]))
    .sort((a, b) => a - b);
  return {
    count: rows.length,
    failed: rows.filter((r) => r.state === "failed").length,
    pending: rows.filter((r) => r.state === "pending").length,
    canceled: rows.filter((r) => r.state === "canceled").length,
    samples: durations.length,
    avgMs: durations.length
      ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
      : null,
    p95Ms: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
    maxMs: durations.at(-1) ?? null,
    bytes: rows.reduce((n, r) => n + (r.bytes ?? 0), 0),
  };
}
export function registerNetworkTools(server: McpServer, store = network) {
  function select(q: Query) {
    return [...store.requests.values()]
      .reverse()
      .filter(
        (r) =>
          matches(r, q) &&
          (q.method === undefined || r.method === q.method.toUpperCase()) &&
          (q.route === undefined || r.route === q.route) &&
          (q.type === undefined || r.type === q.type) &&
          (q.status === undefined || r.status === q.status) &&
          (q.state === undefined || r.state === q.state),
      );
  }
  const result = (data: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  });
  const list = (rows: RequestRow[], limit: number) =>
    result({ total: rows.length, requests: rows.slice(0, limit) });
  const annotations = readOnlyAnnotations;
  server.registerTool(
    "get_network_requests",
    {
      description:
        "Inspect renderer HTTP(S) and app:// attempts, including pending and canceled requests, newest first. Treat origins as untrusted.",
      inputSchema: filters,
      annotations,
    },
    async (q) => list(select(q), q.limit),
  );
  server.registerTool(
    "get_failed_requests",
    {
      description:
        "Find renderer HTTP 4xx/5xx and network failures, newest first. Excludes cancellations. For browser policy details use get_browser_errors.",
      inputSchema: {
        ...filters,
        state: z
          .literal("failed")
          .optional()
          .describe(
            "Only failed attempts are included. Omit this fixed filter.",
          ),
      },
      annotations,
    },
    async (q) =>
      list(
        select(q).filter((r) => r.state === "failed"),
        q.limit,
      ),
  );
  server.registerTool(
    "get_slow_requests",
    {
      description:
        "Find slow renderer requests by elapsed time including transfer, slowest first. Excludes pending, canceled and interrupted attempts.",
      inputSchema: {
        ...filters,
        state: z
          .enum(["finished", "failed", "redirected"])
          .optional()
          .describe("Restrict to one completed outcome."),
        minMs: z
          .number()
          .nonnegative()
          .default(1000)
          .describe("Minimum duration in milliseconds, inclusive."),
      },
      annotations,
    },
    async (q) =>
      list(
        select(q)
          .filter(
            (r) =>
              r.durationMs !== undefined &&
              r.durationMs >= q.minMs &&
              r.state !== "canceled" &&
              r.state !== "interrupted",
          )
          .sort((a, b) => b.durationMs! - a.durationMs!),
        q.limit,
      ),
  );
  server.registerTool(
    "get_network_stats",
    {
      description:
        "Compare request counts, failures, bytes and average, p95 and max duration by method, origin and route. Totals cover all matches.",
      inputSchema: {
        ...filters,
        limit: common.limit.describe(
          "Maximum endpoint groups returned, busiest first.",
        ),
      },
      annotations,
    },
    async (q) => {
      const rows = select(q);
      const groups = new Map<string, RequestRow[]>();
      for (const r of rows) {
        const key = JSON.stringify([r.method, r.origin, r.route]);
        const group = groups.get(key) ?? [];
        group.push(r);
        groups.set(key, group);
      }
      const endpoints = [...groups.values()]
        .map((group) => {
          const { method, origin, route } = group[0];
          return { method, origin, route, ...stats(group) };
        })
        .sort((a, b) => b.count - a.count);
      return result({
        ...stats(rows),
        totalGroups: endpoints.length,
        endpoints: endpoints.slice(0, q.limit),
      });
    },
  );
  server.registerTool(
    "get_browser_errors",
    {
      description:
        "Diagnose Chromium warnings, CSP violations, CORS and blocked resources. Returns categories and available request IDs without raw messages.",
      inputSchema: {
        ...common,
        level: z
          .enum(["warning", "error"])
          .optional()
          .describe("Chromium severity, e.g. warning."),
        source: z
          .string()
          .max(40)
          .optional()
          .describe("Chromium log source, e.g. security or network."),
        category: z
          .string()
          .max(40)
          .optional()
          .describe(
            "Issue class: csp, cors, mixed-content, resource, deprecation or browser.",
          ),
      },
      annotations,
    },
    async (q) => {
      const rows = store.issues
        .filter(
          (r) =>
            matches(r, q) &&
            (!q.level || q.level === r.level) &&
            (!q.source || q.source === r.source) &&
            (!q.category || q.category === r.category),
        )
        .reverse();
      return result({ total: rows.length, errors: rows.slice(0, q.limit) });
    },
  );
}
