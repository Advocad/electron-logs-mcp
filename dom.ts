import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readOnlyAnnotations } from "./ipc.ts";

type Lookup = (target: string) => { url: string; session: object } | undefined;
type Command =
  | "DOM.getDetachedDomNodes"
  | "Memory.getDOMCounters"
  | "DOM.getDocument"
  | "DOM.resolveNode"
  | "DOMDebugger.getEventListeners";
const natural = z.number().int().nonnegative();
const detached = z.object({
  detachedNodes: z.array(
    z.object({
      treeNode: z.object({ nodeName: z.string(), backendNodeId: natural }),
      retainedNodeIds: z.array(natural),
    }),
  ),
});
const counters = z.object({
  documents: natural,
  nodes: natural,
  jsEventListeners: natural,
});
const listeners = z.object({
  listeners: z.array(
    z.object({
      type: z.string(),
      scriptId: z.string(),
      lineNumber: natural,
      columnNumber: natural,
      useCapture: z.boolean(),
      passive: z.boolean(),
      once: z.boolean(),
    }),
  ),
});
const tags = new Set(
  "DIV SPAN INPUT BUTTON A P IMG CANVAS VIDEO AUDIO FORM UL LI TABLE TR TD SECTION MAIN HEADER FOOTER DIALOG SELECT OPTION TEXTAREA SVG BODY HTML IFRAME #TEXT #DOCUMENT-FRAGMENT".split(
    " ",
  ),
);
const events = new Set(
  "click dblclick input change submit focus blur keydown keyup mousedown mouseup mousemove mouseover mouseout pointerdown pointermove pointerup touchstart touchend scroll resize load error wheel dragstart drop contextmenu message visibilitychange DOMContentLoaded".split(
    " ",
  ),
);

// Use an isolated, short-lived CDP session. Closing it releases the document
// reference and any handler object IDs returned by DOMDebugger.
function queryPage(
  url: string,
  signal: AbortSignal,
  kind: "detached" | "listeners",
  limit: number,
) {
  return new Promise<object>((resolve, reject) => {
    const socket = new WebSocket(url);
    let id = 0,
      bytes = 0,
      closed = false;
    let command: Command;
    let totals: z.infer<typeof counters>;
    function finish(data?: object, code = "dom_query_failed") {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", cancel);
      socket.onopen = socket.onmessage = null;
      socket.close();
      if (data) resolve(data);
      else reject(new Error(code));
    }
    function cancel() {
      finish();
    }
    function send(method: Command, params = {}) {
      command = method;
      try {
        socket.send(JSON.stringify({ id: ++id, method, params }));
      } catch {
        cancel();
      }
    }
    socket.onerror = socket.onclose = cancel;
    socket.onopen = () =>
      send(
        kind === "detached"
          ? "DOM.getDetachedDomNodes"
          : "Memory.getDOMCounters",
      );
    socket.onmessage = ({ data }) => {
      try {
        if (
          typeof data !== "string" ||
          (bytes += Buffer.byteLength(data)) > 8 * 1024 * 1024
        )
          return finish(undefined, "dom_response_too_large");
        const msg = JSON.parse(data);
        if (msg.id !== id) return;
        if (msg.error)
          return finish(
            undefined,
            msg.error.code === -32601
              ? "unsupported_command"
              : "dom_query_failed",
          );
        const result = msg.result;
        switch (command) {
          case "DOM.getDetachedDomNodes": {
            const { detachedNodes } = detached.parse(result);
            const trees = detachedNodes
              .map(({ treeNode, retainedNodeIds }) => ({
                root: tags.has(treeNode.nodeName) ? treeNode.nodeName : "other",
                backendNodeId: treeNode.backendNodeId,
                retained: retainedNodeIds.length,
              }))
              .sort((a, b) => b.retained - a.retained);
            return finish({
              totalTrees: trees.length,
              retainedNodes: trees.reduce((n, t) => n + t.retained, 0),
              trees: trees.slice(0, limit),
            });
          }
          case "Memory.getDOMCounters":
            totals = counters.parse(result);
            return send("DOM.getDocument", { depth: 0 });
          case "DOM.getDocument":
            return send("DOM.resolveNode", {
              nodeId: natural.parse(result.root.nodeId),
            });
          case "DOM.resolveNode":
            return send("DOMDebugger.getEventListeners", {
              objectId: z
                .string()
                .min(1)
                .max(512)
                .parse(result.object.objectId),
              depth: -1,
              pierce: false,
            });
          case "DOMDebugger.getEventListeners": {
            const rows = listeners.parse(result).listeners;
            const groups = new Map<
              string,
              {
                type: string;
                scriptId: string | null;
                line: number;
                column: number;
                capture: boolean;
                passive: boolean;
                once: boolean;
                count: number;
              }
            >();
            for (const row of rows) {
              const entry = {
                type: events.has(row.type) ? row.type : "other",
                scriptId: /^\d{1,16}$/.test(row.scriptId) ? row.scriptId : null,
                line: row.lineNumber + 1,
                column: row.columnNumber + 1,
                capture: row.useCapture,
                passive: row.passive,
                once: row.once,
                count: 0,
              };
              const key = JSON.stringify(entry);
              const group = groups.get(key) ?? entry;
              group.count++;
              groups.set(key, group);
            }
            return finish({
              renderer: totals,
              documentListeners: rows.length,
              totalGroups: groups.size,
              groups: [...groups.values()]
                .sort((a, b) => b.count - a.count)
                .slice(0, limit),
            });
          }
        }
      } catch {
        cancel();
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

export function registerDomTools(server: McpServer, lookup: Lookup) {
  const target = z
    .string()
    .startsWith("page/")
    .min(6)
    .max(512)
    .describe(
      "Exact open page/ target ID from get_status. Main processes have no DOM.",
    );
  let busy = false;
  for (const [name, kind, description] of [
    [
      "get_detached_dom_nodes",
      "detached",
      "Find detached DOM trees still referenced in a renderer. Largest retained node counts first. Detached trees may be intentional.",
    ],
    [
      "get_event_listeners",
      "listeners",
      "Find repeated DOM listeners by event and one-based source location in the current document. Renderer counters have broader scope. Excludes window and Node EventEmitter from groups.",
    ],
  ] as const) {
    server.registerTool(
      name,
      {
        description,
        annotations: readOnlyAnnotations,
        inputSchema: {
          target,
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .default(20)
            .describe(
              kind === "detached"
                ? "Maximum detached tree roots to return."
                : "Maximum listener groups to return, most registrations first.",
            ),
        },
      },
      async ({ target, limit }, { signal }) => {
        const reply = (value: object, isError = false) => ({
          isError,
          content: [{ type: "text" as const, text: JSON.stringify(value) }],
        });
        const fail = (error: string) => reply({ error }, true);
        const current = lookup(target);
        if (!current) return fail("target_unavailable");
        if (busy) return fail("dom_query_in_progress");
        busy = true;
        const timeout = AbortSignal.timeout(15000);
        try {
          const data = await queryPage(
            current.url,
            AbortSignal.any([signal, timeout]),
            kind,
            limit,
          );
          if (lookup(target)?.session !== current.session)
            return fail("target_changed");
          return reply({ target, time: Date.now(), ...data });
        } catch (error) {
          if (timeout.aborted) return fail("dom_query_timeout");
          if (signal.aborted) return fail("dom_query_cancelled");
          return fail(
            error instanceof Error &&
              ["unsupported_command", "dom_response_too_large"].includes(
                error.message,
              )
              ? error.message
              : "dom_query_failed",
          );
        } finally {
          busy = false;
        }
      },
    );
  }
}
