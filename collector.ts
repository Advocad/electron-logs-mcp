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
export function receiver(target: string, main: boolean) {
  const contexts = new Map<number, Source>();
  return ({ method, params: p }: any) => {
    if (method === "Runtime.executionContextsCleared") contexts.clear();
    if (!p) return;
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
      : (p.args ?? [])
          .slice(0, 20)
          .map((a: any) =>
            typeof a.value === "string"
              ? a.value
              : (a.description ?? a.unserializableValue ?? inspect(a.value)),
          )
          .join(" ");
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

const connections = new Map<string, WebSocket>();
const health: Record<string, string> = {};
export function status() {
  return {
    health,
    targets: [...connections].map(([id, s]) => ({
      id,
      open: s.readyState === 1,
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
      if (connections.has(key)) {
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
      connections.set(key, ws);
      const receive = receiver(key, main);
      const timer = setTimeout(() => ws.close(), 4000);
      ws.onopen = () =>
        ws.send(JSON.stringify({ id: 1, method: "Runtime.enable" }));
      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(String(event.data));
          if (data.id === 1) {
            clearTimeout(timer);
            if (data.error) ws.close();
          }
          receive(data);
        } catch {
          /* ignore malformed messages */
        }
      };
      ws.onerror = () => ws.close();
      ws.onclose = () => {
        clearTimeout(timer);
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
