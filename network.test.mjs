import test from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createNetworkStore, registerNetworkTools } from "./network.ts";

async function setup(t, capacity = 3000) {
  const store = createNetworkStore("/users/:id,/login", capacity);
  const server = new McpServer({ name: "test", version: "1" });
  registerNetworkTools(server, store);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    assert(!r.isError, r.content[0].text);
    assert.doesNotMatch(r.content[0].text, /PRIVATE/);
    return JSON.parse(r.content[0].text);
  };
  const emit = (method, p = {}, target = "page/a") =>
    store.consume(target, "Network." + method, { requestId: "req", ...p });
  const start = (path = "/users/PRIVATE", p = {}, target) =>
    emit(
      "requestWillBeSent",
      {
        timestamp: 1,
        wallTime: 1234,
        type: "Fetch",
        request: {
          url:
            "https://PRIVATE:PRIVATE@example.org" + path + "?q=PRIVATE#PRIVATE",
          method: "GET",
          headers: { Authorization: "PRIVATE" },
          postData: "PRIVATE",
        },
        ...p,
      },
      target,
    );
  const response = (status, target) =>
    emit(
      "responseReceived",
      { response: { status, headers: { cookie: "PRIVATE" } } },
      target,
    );
  const end = (timestamp, target) =>
    emit("loadingFinished", { timestamp, encodedDataLength: 123 }, target);
  return { store, call, start, emit, response, end };
}
test("HTTP outcomes, cache and timings are isolated by window", async (t) => {
  const { call, start, response, end, emit } = await setup(t);
  start();
  start("/users/123", {}, "page/b");
  response(200);
  response(503, "page/b");
  emit("requestServedFromCache");
  end(1.25);
  end(2.5, "page/b");
  const history = await call("get_network_requests", { limit: 1 });
  assert.equal(history.total, 2);
  assert.equal(history.requests.length, 1);
  const [failed] = (await call("get_failed_requests")).requests;
  assert.equal(failed.target, "page/b");
  assert.equal(failed.status, 503);
  assert.equal(failed.durationMs, 1500);
  assert.equal(failed.origin, "https://example.org");
  assert.equal(failed.route, "/users/:id");
  assert.equal((await call("get_slow_requests")).total, 1);
  assert.equal((await call("get_slow_requests", { minMs: 1501 })).total, 0);
  const filtered = await call("get_network_requests", {
    target: "page/a",
    method: "get",
    type: "Fetch",
    status: 200,
    origin: failed.origin,
    route: failed.route,
    state: "finished",
    sinceMs: 1234000,
  });
  assert.equal(filtered.requests[0].cached, true);
  assert.equal(
    (await call("get_network_requests", { sinceMs: 1234001 })).total,
    0,
  );
  const stats = await call("get_network_stats", { limit: 1 });
  assert.equal(stats.totalGroups, 1);
  assert.equal(stats.count, 2);
  assert.equal(stats.failed, 1);
  assert.equal(stats.endpoints[0].avgMs, 875);
  assert.equal(stats.p95Ms, 1500);
  assert.equal(stats.bytes, 246);
});
test("redirects, repeated IDs and missing starts never merge attempts", async (t) => {
  const { start, emit, end, call } = await setup(t, 2);
  end(0);
  start("/login");
  start("/PRIVATE/other", {
    timestamp: 1.2,
    redirectResponse: { status: 302 },
  });
  end(2);
  const { requests } = await call("get_network_requests");
  assert.equal(requests[1].state, "redirected");
  assert.equal(requests[1].durationMs, 200);
  assert.equal(requests[0].durationMs, 800);
  assert.match(requests[0].route, /^path-/);
  start("/PRIVATE/other");
  end(1.1);
  const r = await call("get_network_requests");
  assert.equal(r.total, 2);
  assert.equal(r.requests[0].route, requests[0].route);
  assert.equal(r.requests[0].durationMs, 100);
});
test("transport errors, cancellation, disconnection and opaque URLs", async (t) => {
  const { start, emit, call, store } = await setup(t);
  start();
  emit("loadingFailed", {
    timestamp: 3,
    errorText: "net::ERR_CONNECTION_REFUSED",
  });
  start();
  emit("loadingFailed", { timestamp: 2, canceled: true });
  start();
  emit("loadingFailed", { timestamp: 2, errorText: "PRIVATE" });
  start();
  emit("loadingFailed", { timestamp: 2, blockedReason: "csp" });
  start();
  store.disconnect("page/a");
  emit("requestWillBeSent", {
    timestamp: 8,
    request: { url: "file:///PRIVATE" },
  });
  const r = await call("get_failed_requests");
  assert.deepEqual(
    r.requests.map((x) => x.error),
    ["csp", "network", "net::ERR_CONNECTION_REFUSED"],
  );
  assert.equal(
    (await call("get_network_requests", { state: "interrupted" })).total,
    1,
  );
  const s = await call("get_network_stats");
  assert.equal(s.count, 5);
  assert.equal(s.canceled, 1);
  assert.equal(s.pending, 0);
});
test("Chromium warnings and CSP issues link to requests without raw text", async (t) => {
  const { start, call, store, end } = await setup(t);
  start();
  end(1.4);
  const issue = (level, text) =>
    store.consume("page/a", "Log.entryAdded", {
      entry: {
        level,
        text,
        source: "security",
        networkRequestId: "req",
        timestamp: 1234,
        url: "https://example.org/PRIVATE",
        args: ["PRIVATE"],
      },
    });
  issue("info", "skip");
  issue("warning", "CORS PRIVATE");
  issue("error", "Content Security Policy PRIVATE");
  const r = await call("get_browser_errors");
  assert.equal(r.total, 2);
  assert.equal(r.errors[0].category, "csp");
  assert.equal(
    r.errors[0].requestId,
    (await call("get_network_requests")).requests[0].id,
  );
  assert.equal(
    (
      await call("get_browser_errors", {
        source: "security",
        category: "cors",
        level: "warning",
      })
    ).total,
    1,
  );
  assert.doesNotMatch(
    JSON.stringify([...store.requests.values(), ...store.issues]),
    /PRIVATE/,
  );
});
test("evicted requests stay evicted and unfinished requests have no duration", async (t) => {
  const { start, call, store, end } = await setup(t, 2);
  start("/login");
  start("/login", {}, "page/b");
  start("/login", {}, "page/c");
  end(12);
  assert.equal((await call("get_network_requests")).total, 2);
  assert.equal((await call("get_slow_requests", { minMs: 0 })).total, 0);
  const s = await call("get_network_stats");
  assert.equal(s.pending, 2);
  assert.equal(s.p95Ms, null);
  for (let i = 0; i < 5; i++)
    store.consume("page/a", "Log.entryAdded", {
      entry: { level: "error", text: "PRIVATE" },
    });
  assert.equal((await call("get_browser_errors")).total, 2);
});

test("app origins remain distinct and CSP metadata only retains recognized directives", async (t) => {
  const { call, start, store } = await setup(t);
  for (const host of ["a", "b"]) {
    start("/", {
      request: {
        url: "app://" + host + "/PRIVATE?secret=PRIVATE",
        method: "GET",
      },
    });
  }
  const { requests } = await call("get_network_requests");
  assert.deepEqual(
    requests.map((r) => r.origin),
    ["app://b", "app://a"],
  );
  assert.notEqual(requests[0].route, requests[1].route);
  for (const name of ["PRIVATE", "img-src"]) {
    store.consume("page/a", "Log.entryAdded", {
      entry: {
        level: "error",
        text: 'Content Security Policy directive: "' + name + ' PRIVATE"',
        url: "app://a/PRIVATE",
      },
    });
  }
  const { errors } = await call("get_browser_errors");
  assert.equal(errors[0].directive, "img-src");
  assert.equal(errors[1].directive, undefined);
  assert.equal(errors[0].origin, "app://a");
});
