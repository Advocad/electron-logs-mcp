import { network } from "./network.ts";
import { consumePerformance } from "./metrics.ts";
import { marker } from "./tracing.ts";
import { consumeIpc } from "./ipc.ts";
import { inspect } from "node:util";

export function clean(s: string) {
  // Consume an entire quoted value, even if a log ends mid-string.
  // Unquoted headers can contain multiple credentials on the same line.
  return s
    .replace(
      /((?:authorization|cookie|set-cookie)\s*[:=]\s*).*/gi,
      "$1[redacted]",
    )
    .replace(
      /((?:authorization|set-cookie|cookie|token|password|secret|api[_-]?key)["']?\s*[:=]\s*)("(?:[^"\\]|\\[\s\S])*"?|'(?:[^'\\]|\\[\s\S])*'?)/gi,
      (_, prefix, value) => {
        const quote = value[0];
        const end = value.length > 1 && value.endsWith(quote) ? quote : "";
        return prefix + quote + "[redacted]" + end;
      },
    )
    .replace(
      /((?:authorization|cookie|set-cookie)["']?\s*[:=]\s*)(?=[^\s"']).*/gi,
      "$1[redacted]",
    )
    .replace(
      /((?:token|password|secret|api[_-]?key)["']?\s*[:=]\s*)[^"'\s&,}]+/gi,
      "$1[redacted]",
    )
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .slice(0, 2000);
}
export const sources = ["main", "preload", "renderer", "unknown"] as const;
type Source = (typeof sources)[number];
type Entry = {
  seq: number;
  time: number;
  target: string;
  source: Source;
  level: string;
  message: string;
  location: string;
  contextId?: number;
};
export const logs: Entry[] = [];
let seq = 0;
const preload = process.env.PRELOAD_FILE || "preload.js";
// CDP previews are untrusted snapshots. Never request live properties or invoke getters.
function previewText(preview: any, array: boolean, depth = 0): string {
  const props = preview.properties;
  const parts: string[] = [];
  for (const prop of props.slice(0, 8)) {
    if (typeof prop?.name !== "string") continue;
    const key = prop.name;
    const header = /authorization|cookie/i.test(key);
    const name = header ? JSON.stringify(key.slice(0, 64)) : key.slice(0, 64);
    let value: string;
    if (/password|secret|token|authorization|cookie|api[_-]?key/i.test(key)) {
      value = header ? JSON.stringify("[redacted]") : "[redacted]";
    } else if (Array.isArray(prop.valuePreview?.properties)) {
      value =
        depth === 0
          ? previewText(
              prop.valuePreview,
              prop.valuePreview.subtype === "array",
              depth + 1,
            )
          : "…";
    } else {
      const raw = clean(String(prop.value ?? prop.type ?? "…")).slice(0, 120);
      value = prop.type === "string" ? JSON.stringify(raw) : raw;
    }
    parts.push(
      array && key === String(parts.length) ? value : name + ": " + value,
    );
  }
  if (preview.overflow || props.length > 8) parts.push("…");
  return (array ? "[" : "{") + parts.join(", ") + (array ? "]" : "}");
}
function formatArgument(a: any) {
  if (typeof a.value === "string") return a.value;
  if (
    Array.isArray(a.preview?.properties) &&
    (a.preview.properties.length || a.preview.overflow)
  )
    return previewText(a.preview, (a.subtype ?? a.preview.subtype) === "array");
  return a.description ?? a.unserializableValue ?? inspect(a.value);
}

export function logPage<T extends { seq: number }>(
  matches: T[],
  limit: number,
  after: number | undefined,
  latest: number,
) {
  const events =
    after === undefined ? matches.slice(-limit) : matches.slice(0, limit);
  return {
    events,
    more: after !== undefined && matches.length > events.length,
    cursor: events.at(-1)?.seq ?? latest,
  };
}

const networkEnabled = process.env.NETWORK_DIAGNOSTICS !== "0";
export function receiver(target: string, main: boolean) {
  const contexts = new Map<number, Source>();
  return ({ method, params: p }: any) => {
    if (method === "Runtime.executionContextsCleared") contexts.clear();
    if (!p) return;
    if (
      !main &&
      networkEnabled &&
      (method?.startsWith("Network.") || method === "Log.entryAdded")
    ) {
      network.consume(target, method, p);
      return;
    }
    if (method === "Runtime.executionContextDestroyed")
      contexts.delete(p.executionContextId);
    if (method === "Runtime.executionContextCreated") {
      const c = p.context;
      contexts.set(
        c.id,
        c.name === "Electron Isolated Context" && c.auxData?.isDefault === false
          ? "preload"
          : c.auxData?.isDefault
            ? "renderer"
            : "unknown",
      );
    }
    if (
      !["Runtime.consoleAPICalled", "Runtime.exceptionThrown"].includes(method)
    )
      return;
    const e = p.exceptionDetails;
    const id = e?.executionContextId ?? p.executionContextId;
    const frame = (e ?? p).stackTrace?.callFrames?.[0];
    const path = String(frame?.url || e?.url || "")
      .split(/[?#]/)[0]
      .replaceAll("\\", "/");
    const source = main
      ? "main"
      : path.split("/").at(-1) === preload
        ? "preload"
        : (contexts.get(id) ?? "unknown");
    const message = e
      ? (e.exception?.description ?? e.text)
      : (p.args ?? []).slice(0, 20).map(formatArgument).join(" ");
    if (
      !e &&
      p.type === "debug" &&
      p.args?.length === 1 &&
      typeof p.args[0].value === "string"
    ) {
      const value = p.args[0].value;
      if (consumePerformance(value, main)) return;
      // Filename hints are for log labels only. Never trust them for IPC.
      if (value.startsWith(marker)) {
        if (main || contexts.get(id) === "preload")
          consumeIpc(value, target, main);
        return;
      }
    }
    logs.push({
      seq: ++seq,
      time: Math.floor(p.timestamp ?? Date.now()),
      target,
      source,
      contextId: id,
      level: e ? "error" : p.type === "warning" ? "warn" : p.type,
      message: clean(String(message)),
      location: path
        ? clean(path + ":" + ((frame?.lineNumber ?? e?.lineNumber ?? 0) + 1))
        : "",
    });
    if (logs.length > 3000) logs.shift();
  };
}

function targetMetadata(t: { title?: unknown; url?: unknown }) {
  const url = typeof t.url === "string" ? URL.parse(t.url) : null;
  const title =
    typeof t.title === "string"
      ? clean(
          t.title
            .slice(0, 512)
            .replace(/(?:file|data|blob):[\s\S]*/gi, "[url]")
            .replace(/[a-z][\w+.-]*:\/\/\S+/gi, "[url]")
            .replace(/(^|\s)(?:[A-Za-z]:[\\/]|\/(?=\S))[\s\S]*/g, "$1[path]")
            .replace(/\S+@\S+/g, "[email]")
            .replace(/[\u0000-\u001f]/g, " "),
        ).slice(0, 120)
      : undefined;
  return {
    title,
    url:
      url && ["http:", "https:", "app:"].includes(url.protocol) && url.host
        ? url.protocol + "//" + url.host
        : undefined,
  };
}
type DomainState = "connecting" | "enabled" | "unavailable" | "disabled";
type Diagnostics = { network: DomainState; browserLog: DomainState };
const connections = new Map<
  string,
  {
    socket: WebSocket;
    session: object;
    diagnostics?: Diagnostics;
    metadata: ReturnType<typeof targetMetadata>;
  }
>();
const health: Record<string, string> = {};
export function heapTarget(id: string) {
  const entry = connections.get(id);
  if (entry?.socket.readyState === 1)
    return { url: entry.socket.url, session: entry.session };
}
export function status() {
  return {
    health,
    targets: [...connections].map(([id, s]) => ({
      id,
      open: s.socket.readyState === 1,
      ...s.metadata,
      ...s.diagnostics,
    })),
    oldest: logs[0]?.seq,
    latest: seq,
  };
}
async function discover(main: boolean) {
  const kind = main ? "main" : "page";
  const port = Number(
    main ? process.env.MAIN_PORT || 9229 : process.env.RENDERER_PORT || 9222,
  );
  try {
    const base = "127.0.0.1:" + port;
    const r = await fetch("http://" + base + "/json/list", {
      signal: AbortSignal.timeout(1200),
      redirect: "error",
    });
    if (!r.ok) throw Error();
    const targets: any[] = await r.json();
    health[kind] = "no matching targets";
    for (const t of targets) {
      if (
        typeof t?.id !== "string" ||
        !t.id ||
        typeof t.webSocketDebuggerUrl !== "string" ||
        t.type !== (main ? "node" : "page") ||
        (typeof t.url === "string" && t.url.startsWith("devtools://"))
      )
        continue;
      const url = URL.parse(t.webSocketDebuggerUrl);
      if (
        !url ||
        url.protocol !== "ws:" ||
        url.host !== base ||
        url.username ||
        url.password ||
        url.hash
      )
        continue;
      const key = kind + "/" + t.id;
      const metadata = main
        ? { title: undefined, url: undefined }
        : targetMetadata(t);
      const existing = connections.get(key);
      if (existing) {
        existing.metadata = metadata;
        health[kind] = "discovered";
        continue;
      }
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        continue;
      }
      health[kind] = "discovered";
      const initial = networkEnabled ? "connecting" : "disabled";
      const diagnostics: Diagnostics | undefined = main
        ? undefined
        : { network: initial, browserLog: initial };
      const connection = { socket: ws, metadata, diagnostics, session: {} };
      connections.set(key, connection);
      const receive = receiver(key, main);
      const timer = setTimeout(() => ws.close(), 4000);
      ws.onopen = () => {
        ws.send(JSON.stringify({ id: 1, method: "Runtime.enable" }));
        if (diagnostics && networkEnabled) {
          ws.send(
            JSON.stringify({
              id: 2,
              method: "Network.enable",
              params: {
                maxPostDataSize: 0,
                maxTotalBufferSize: 0,
                maxResourceBufferSize: 0,
              },
            }),
          );
          ws.send(JSON.stringify({ id: 3, method: "Log.enable" }));
        }
      };
      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(String(event.data));
          if (data.id === 1) {
            clearTimeout(timer);
            if (data.error) ws.close();
          }
          if (diagnostics && networkEnabled && (data.id === 2 || data.id === 3))
            diagnostics[data.id === 2 ? "network" : "browserLog"] = data.error
              ? "unavailable"
              : "enabled";
          if (data.method === "Runtime.executionContextsCleared")
            connection.session = {};
          receive(data);
        } catch {
          /* ignore malformed messages */
        }
      };
      ws.onerror = () => ws.close();
      ws.onclose = () => {
        clearTimeout(timer);
        if (!main) network.disconnect(key);
        connections.delete(key);
      };
    }
  } catch {
    health[kind] = "unavailable";
  }
}
export async function watch() {
  await Promise.all([discover(true), discover(false)]);
  setTimeout(watch, 1500).unref();
}
