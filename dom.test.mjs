import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerDomTools } from "./dom.ts";

async function setup(t, respond) {
  let session = {};
  const sockets = [];
  t.mock.property(
    globalThis,
    "WebSocket",
    class {
      constructor(url) {
        this.url = url;
        this.commands = [];
        sockets.push(this);
        queueMicrotask(() => this.onopen?.());
      }
      send(payload) {
        const command = JSON.parse(payload);
        this.commands.push(command);
        const response = respond(command, () => {
          session = {};
        });
        queueMicrotask(() =>
          this.onmessage?.({
            data: JSON.stringify({ id: command.id, ...response }),
          }),
        );
      }
      close() {
        this.closed = true;
      }
    },
  );
  const server = new McpServer({ name: "test", version: "1" });
  const client = new Client({ name: "test", version: "1" });
  registerDomTools(server, (id) =>
    id === "page/test"
      ? { url: "ws://127.0.0.1:1234/test", session }
      : undefined,
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name, args = {}) => {
    const result = await client.callTool({
      name,
      arguments: { target: "page/test", ...args },
    });
    assert.doesNotMatch(result.content[0].text, /PRIVATE/);
    return result;
  };
  const run = async (name, args) => {
    const response = await call(name, args);
    const data = JSON.parse(response.content[0].text);
    assert.equal(!!response.isError, !!data.error);
    return data;
  };
  return { sockets, call, run };
}

test("Detached DOM results rank roots and exclude content and unrecognized tag names", async (t) => {
  const tree = (nodeName, retainedNodeIds) => ({
    treeNode: {
      nodeName,
      backendNodeId: 7,
      attributes: ["PRIVATE"],
      children: [{ nodeValue: "PRIVATE" }],
    },
    retainedNodeIds,
  });
  const { sockets, run } = await setup(t, () => ({
    result: { detachedNodes: [tree("SPAN", [2]), tree("PRIVATE", [4, 5, 6])] },
  }));
  const report = await run("get_detached_dom_nodes", { limit: 1 });
  assert.equal(report.totalTrees, 2);
  assert.equal(report.retainedNodes, 4);
  assert.deepEqual(report.trees, [
    { root: "other", backendNodeId: 7, retained: 3 },
  ]);
  assert.deepEqual(
    sockets[0].commands.map((x) => x.method),
    ["DOM.getDetachedDomNodes"],
  );
  assert(sockets[0].closed);
});

test("Listener groups separate capture flags, hide handler data and retain renderer totals", async (t) => {
  const row = {
    type: "click",
    scriptId: "7",
    lineNumber: 5,
    columnNumber: 0,
    useCapture: false,
    passive: true,
    once: false,
    handler: { description: "PRIVATE" },
  };
  const responses = {
    "Memory.getDOMCounters": {
      documents: 1,
      nodes: 10,
      jsEventListeners: 22,
      extra: "PRIVATE",
    },
    "DOM.getDocument": { root: { nodeId: 8, documentURL: "PRIVATE" } },
    "DOM.resolveNode": { object: { objectId: "PRIVATE" } },
    "DOMDebugger.getEventListeners": {
      listeners: [
        row,
        { ...row, useCapture: true },
        row,
        { ...row, type: "PRIVATE", scriptId: "PRIVATE" },
      ],
    },
  };
  const { sockets, run } = await setup(t, ({ method }) => ({
    result: responses[method],
  }));
  const data = await run("get_event_listeners");
  assert.deepEqual(
    sockets[0].commands.map((x) => x.method),
    Object.keys(responses),
  );
  assert.deepEqual(sockets[0].commands[3].params, {
    objectId: "PRIVATE",
    depth: -1,
    pierce: false,
  });
  assert(sockets[0].closed);
  assert.equal(data.renderer.jsEventListeners, 22);
  assert.equal(data.documentListeners, 4);
  assert.equal(data.totalGroups, 3);
  assert.deepEqual(data.groups[0], {
    type: "click",
    scriptId: "7",
    line: 6,
    column: 1,
    count: 2,
    capture: false,
    passive: true,
    once: false,
  });
  assert.equal(data.groups[2].scriptId, null);
  assert.equal(data.groups[2].type, "other");
});

test("Reject invalid targets, unsupported commands, malformed responses, oversized input and stale sessions", async (t) => {
  let attempt = 0;
  const { sockets, run, call } = await setup(t, (_, change) => {
    attempt++;
    if (attempt === 1) return { error: { code: -32601, message: "PRIVATE" } };
    if (attempt === 2) return { result: { detachedNodes: [{}] } };
    if (attempt === 3) return { result: { s: "x".repeat(8 * 1024 * 1024) } };
    if (attempt === 4) change();
    return { result: { detachedNodes: [] } };
  });
  const name = "get_detached_dom_nodes";
  for (const args of [
    { target: "main/test" },
    { target: "ws://example.org" },
    { limit: 101 },
    { limit: 0 },
  ])
    assert((await call(name, args)).isError);
  assert.equal(
    (await run(name, { target: "page/missing" })).error,
    "target_unavailable",
  );
  assert.equal(sockets.length, 0);
  for (const expected of [
    "unsupported_command",
    "dom_query_failed",
    "dom_response_too_large",
    "target_changed",
  ])
    assert.equal((await run(name)).error, expected);
  assert.equal((await run(name)).totalTrees, 0);
  assert(sockets.every((x) => x.closed));
});
