import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test(
  "packaged MCP client checks network and all five memory tools from an isolated Chromium page",
  { timeout: 45000 },
  async (t) => {
    const http = createServer((req, res) => {
      if (req.url === "/") {
        res.setHeader("Content-Type", "text/html");
        res.setHeader(
          "Content-Security-Policy",
          "default-src 'self'; img-src 'none'; script-src 'unsafe-inline'",
        );
        res.end(`<!doctype html><title>Network demo</title><script>
      document.addEventListener("DOMContentLoaded",()=>{
        const detached=document.createElement("section");
        detached.textContent="PRIVATE";
        document.body.append(detached);
        detached.remove();
        window.kept=[detached];
        for(let i=0;i<3;i++){
          const button=document.createElement("button");
          button.addEventListener("click",()=>window.kept.length);
          document.body.append(button);
        }
        document.addEventListener("PRIVATE",()=>{});
      });
      setInterval(()=>{
        fetch('/orders/PRIVATE?auth=PRIVATE',{method:"POST",headers:{Authorization:"Bearer PRIVATE"},body:"PRIVATE"});
        fetch('/missing');
        new Image().src='/blocked?data=PRIVATE';
      },500);
      </script>`);
      } else if (req.url.startsWith("/orders/")) {
        setTimeout(() => res.end("PRIVATE"), 200);
      } else {
        res.writeHead(404);
        res.end("not found");
      }
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    t.after(() => {
      http.close();
      http.closeAllConnections();
    });
    const origin = "http://127.0.0.1:" + http.address().port;
    const dir = await mkdtemp(join(tmpdir(), "electron-mcp-test-"));
    const chrome = spawn(
      process.env.CHROME_BIN || "google-chrome",
      [
        "--headless",
        "--disable-gpu",
        "--disable-background-networking",
        "--no-first-run",
        "--no-default-browser-check",
        "--user-data-dir=" + dir,
        "--remote-debugging-port=0",
        origin,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    t.after(async () => {
      if (chrome.pid && chrome.exitCode === null && !chrome.signalCode) {
        const done = once(chrome, "exit");
        chrome.kill();
        await done;
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const port = await new Promise((resolve, reject) => {
      chrome.once("error", reject);
      let log = "";
      chrome.stderr.on("data", (chunk) => {
        log = (log + chunk).slice(-4096);
        const match = log.match(
          /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/,
        );
        if (match) resolve(match[1]);
      });
      chrome.once("exit", () =>
        reject(Error("Chromium startup failed: " + log.slice(-600))),
      );
    });
    const client = new Client({ name: "browser-test", version: "1" });
    t.after(() => client.close());
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [process.env.SERVER_ENTRY || "server.ts"],
        env: {
          MAIN_PORT: "0",
          RENDERER_PORT: port,
          HEAP_DIAGNOSTICS: "1",
          NETWORK_ROUTES: "/orders/:id,/missing",
        },
      }),
    );
    const call = async (name, args = { origin }) => {
      const r = await client.callTool({ name, arguments: args });
      assert(!r.isError, r.content[0].text);
      assert.doesNotMatch(r.content[0].text, /PRIVATE/);
      return JSON.parse(r.content[0].text);
    };
    for (let i = 0; i < 30; i++) {
      await delay(350);
      if (
        (
          await call("get_slow_requests", {
            origin,
            minMs: 150,
            route: "/orders/:id",
          })
        ).total &&
        (await call("get_browser_errors", { category: "csp" })).total
      )
        break;
    }
    assert(
      (await call("get_status", {})).targets.some(
        (r) => r.network === "enabled" && r.browserLog === "enabled",
      ),
    );
    assert(
      (await call("get_network_requests")).requests.some(
        (r) => r.method === "POST" && r.status === 200,
      ),
    );
    assert(
      (await call("get_failed_requests")).requests.some(
        (r) => r.status === 404 && r.route === "/missing",
      ),
    );
    assert(
      (await call("get_slow_requests", { origin, minMs: 150 })).requests.some(
        (r) => r.route === "/orders/:id",
      ),
    );
    assert(
      (await call("get_network_stats")).endpoints.some(
        (r) => r.route === "/missing" && r.failed > 0,
      ),
    );
    assert(
      (await call("get_browser_errors", {})).errors.some(
        (r) => r.category === "csp",
      ),
    );
    const page = (await call("get_status", {})).targets.find(
      (t) => t.url === origin && t.open,
    );
    assert(page);
    const before = await call("take_heap_snapshot", { target: page.id });
    const detached = await call("get_detached_dom_nodes", {
      target: page.id,
      limit: 100,
    });
    assert(
      detached.trees.some(
        (tree) => tree.root === "SECTION" && tree.retained >= 1,
      ),
    );
    const listeners = await call("get_event_listeners", { target: page.id });
    assert(
      listeners.groups.some(
        (group) => group.type === "click" && group.count >= 3,
      ),
    );
    assert(listeners.renderer.jsEventListeners >= 3);
    const after = await call("take_heap_snapshot", { target: page.id });
    assert(before.count > 0 && after.shallowBytes > 0);
    const { delta } = await call("compare_heap_snapshots", {
      before: before.snapshotId,
      after: after.snapshotId,
    });
    assert.equal(delta.count, after.count - before.count);
    const report = await call("get_memory_leak_suspects", {
      before: before.snapshotId,
      after: after.snapshotId,
    });
    assert.equal(report.samples, 2);
    t.diagnostic(
      JSON.stringify({
        retainedNodes: detached.retainedNodes,
        documentListeners: listeners.documentListeners,
        samples: report.samples,
      }),
    );
  },
);
