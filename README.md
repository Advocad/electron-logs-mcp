# Electron Logs MCP

Read logs from Electron's main process, preload scripts, and renderers in one MCP client. The server connects to local Node Inspector and Chrome DevTools Protocol (CDP) endpoints without changing your application code.

For example, ask your client:

> Show preload warnings grouped by window. Check for main-process errors around the same time and include the source locations.

For opt-in [IPC tracing](#ipc-tracing), add the tracing SDK to your development build. Inspect slow handlers, failed requests, one-way notifications and calls that are still waiting for a response.

Add [performance diagnostics](#performance-diagnostics) to correlate CPU, memory, window freezes and main loop delays with IPC and logs. Use [network diagnostics](#network-diagnostics) to find failing or slow HTTP requests and browser errors. The server exposes 22 read-only MCP tools by default. [Heap diagnostics](#heap-diagnostics) adds five optional tools in v0.5.0, for 27 total. Client approval policies still apply.

## Quick start

Use **Node.js 22.24.0 or later** and npm. This requirement applies to the Node.js runtime that launches the MCP server. Your Electron app can use its own bundled runtime.

Check your version with `node --version`. For v0.5.0 heap diagnostics, [run from source](#run-from-source) or install the matching local tarball. The npm example below starts v0.4.0 with the original 22 tools.

```sh
npx -y electron-logs-mcp@0.4.0
```

The server waits for an MCP client on stdin. To have Codex start it automatically, add this configuration:

```toml
[mcp_servers.electron_logs]
command = "npx"
args = ["-y", "electron-logs-mcp@0.4.0"]
```

Start your [Electron application](#connect-your-application) with debugging enabled, then ask the client to call `get_status`.

### Run from source

Node runs the TypeScript files directly, so there is no build step.

```sh
git clone --branch v0.5.0 https://github.com/Advocad/electron-logs-mcp.git
cd electron-logs-mcp
npm ci
npm run check
npm test
```

The default tests cover context tracking, redaction, and MCP communication over stdio. They run without Electron.

### Try the two-window demo

Use a graphical desktop session. From the repository root, start the demo in one terminal:

```sh
npm run demo:build
npx -y electron@39.8.10 --inspect=127.0.0.1:9229 --remote-debugging-port=9222 demo/build/main.cjs
```

Both windows are hidden. In a second terminal, run the live test from the same directory:

```sh
LIVE=1 npm test
```

In PowerShell, use `$env:LIVE="1"; npm test`. The test checks for periodic messages from the main process and from each window's preload and renderer. Press Ctrl+C in the first terminal to stop the demo.

Keep the Electron sandbox enabled. CI checks the npm package on Node.js 22.24.0 and 24.x across Linux, macOS, and Windows. It also runs the two-window test on macOS with both Node.js versions.

## Connect your application

Use a separate development profile. Debugging ports grant extensive access to the application. Keep them local and close them when you finish debugging.

From your Electron application directory, run:

```sh
npx electron --inspect=127.0.0.1:9229 --remote-debugging-port=9222 .
```

Configure your MCP client with the absolute path to this repository's `server.ts`. Launch `node` directly so npm output cannot interfere with the stdio protocol.

### Codex (TOML)

```toml
[mcp_servers.electron_logs]
command = "node"
args = ["/absolute/path/electron-logs-mcp/server.ts"]

[mcp_servers.electron_logs.env]
MAIN_PORT = "9229"
RENDERER_PORT = "9222"
PRELOAD_FILE = "preload.js"
```

### Clients using JSON

```json
{
  "mcpServers": {
    "electron_logs": {
      "command": "node",
      "args": ["/absolute/path/electron-logs-mcp/server.ts"]
    }
  }
}
```

The TOML example shows the default environment values. If your preload filename differs, set `PRELOAD_FILE` to the filename alone, such as `preload.cjs`.

Restart your MCP client and call `get_status`. Check that the expected targets are open, reproduce the issue, then call `get_logs`.

## MCP tools

### `get_status`

Returns discovery status, target IDs, WebSocket connection states, and the oldest and latest event sequence numbers. For page targets, `title` is a best-effort redacted label capped at 120 characters. `url` contains only the scheme, host and optional port for HTTP, HTTPS and app URLs. Other schemes and main-process metadata are omitted. Treat titles and hostnames as untrusted and potentially sensitive. Use a target ID to narrow a query to one window or process.

### `get_logs`

All arguments are optional. To retrieve the ten most recent preload warnings, pass:

```json
{ "source": "preload", "level": "warn", "limit": 10 }
```

| Argument | Meaning |
| --- | --- |
| `source` | `main`, `preload`, `renderer`, or `unknown` |
| `target` | Exact target ID from `get_status` |
| `level` | Event level such as `log`, `info`, `warn`, `error`, or `debug` |
| `query` | Case-insensitive substring of the message, up to 200 characters |
| `sinceMs` | Earliest timestamp to include, in Unix milliseconds |
| `limit` | Number of events to return, from 1 to 100. Defaults to 30. |
| `after` | Return events with sequence numbers greater than this value |

By default, the tool returns the latest matches in receipt order with `more: false`. The flag means that newer matches remain after the returned cursor. To read from the beginning of the buffer, start with `after: 0` and pass the returned `cursor` as `after` on each subsequent call. Continue while `more` is true.

The sequence counter resets when the server restarts. If `oldest > cursor + 1`, some events have already left the buffer.

## Network diagnostics

Connect the renderer debugger, call `get_status` and check that the page lists `network: "enabled"` and `browserLog: "enabled"`. Reproduce the problem after connecting. These five tools work without installing the Electron SDK. Set `NETWORK_DIAGNOSTICS=0` on the MCP server to disable both page subscriptions. Main-process Node HTTP clients, workers and WebSocket frames are outside this scope.

> Which requests failed when I opened Call? Compare the slowest requests with the p95 for each API route and check for CSP or CORS errors in the same window.

| Tool | Result |
| --- | --- |
| `get_network_requests` | HTTP, HTTPS and hosted `app://` attempts in reverse start order. Redirects create separate rows. |
| `get_failed_requests` | HTTP 4xx/5xx responses and network failures, excluding cancellations. |
| `get_slow_requests` | Finished attempts including failures and redirects, slowest first. Set `minMs` (default 1000). |
| `get_network_stats` | Counts, recorded encoded bytes, mean, nearest-rank p95 and maximum duration by method, origin and route. |
| `get_browser_errors` | Chromium warnings and errors with source, level, inferred category and a request ID when available. |

All tools accept `target`, `origin`, `sinceMs` (Unix milliseconds) and `limit` (1–100, default 30). For stats the limit applies to groups after aggregation. The first four also accept `method`, `route`, `type` (e.g. Fetch or XHR), HTTP `status` and `state` (pending, finished, failed, canceled, redirected or interrupted). For browser errors use `level`, `source` or `category` (csp, cors, mixed-content, resource, deprecation or browser). Categories are best-effort. CSP errors may include a recognized directive name such as `img-src`. The failed request tool accepts only `failed` for `state`. The slow request tool accepts `finished`, `failed` or `redirected`. Omit `state` to include all applicable outcomes. An error and a failed request may describe the same incident.

### Route privacy

Requests retain the origin, which can include a sensitive hostname. By default each path gets a process-local opaque label. To group dynamic paths by API, set an explicit comma-separated list of safe templates in the MCP server environment. First matching template wins. Each colon-prefixed segment matches one nonempty path segment.

```toml
[mcp_servers.electron_logs.env]
NETWORK_ROUTES = "/api/users/:id,/api/calls/:id/join,/health"
```

For example, call `get_network_stats` with `{"route":"/api/users/:id","method":"GET"}` or `get_failed_requests` with `{"status":503}`. Only put public labels in the templates. The collector requests zero CDP total and per-resource buffer sizes. The network store excludes raw URLs, query strings, credentials, headers, bodies and raw browser log text. CDP can still deliver sensitive data to the collector. Ordinary console logs are separate and use best-effort redaction.

The in-memory history holds 3,000 attempts and 1,000 browser issues across pages. A disconnect marks unfinished requests as interrupted. Durations use monotonic CDP timestamps and cover the full observed attempt, including transfer time. Statistics include canceled attempts with known duration. Missing durations are excluded and missing byte counts contribute zero. A missing request start or eviction can leave gaps.

Run `npm run test:browser` with Google Chrome installed. Set `CHROME_BIN` to an executable path if `google-chrome` is unavailable. The test uses an isolated profile and a local HTTP server.

## IPC tracing

Use the same version of the SDK and the MCP server. Install the SDK in your Electron app with `npm install --save-dev electron-logs-mcp@0.4.0`. Keep tracing in development builds only.

For a local build, run `npm ci` and `npm pack` in the server checkout, then run `npm install --save-dev /absolute/path/to/electron-logs-mcp-0.5.0.tgz` inside your app. To launch the matching server from the installed archive:

```toml
[mcp_servers.electron_logs]
command = "node"
args = ["/absolute/path/to/your-app/node_modules/electron-logs-mcp/dist/server.js"]
```

### Trace handlers automatically

In your main process, install tracing **before** registering your IPC handlers. If you already import Electron's `ipcMain`, the only additions are:

```js
import { installIpcTracing } from "electron-logs-mcp/tracing";
const stopTracing = installIpcTracing(ipcMain);
```

Your existing `ipcMain.handle`, `ipcMain.handleOnce`, `ipcMain.on`, `ipcMain.addListener` and `ipcMain.prependListener` registrations stay unchanged. No preload changes are required. The installer temporarily replaces the public registration methods on that instance. It cannot reach handlers registered earlier or calls through previously saved method references. ESM evaluates static imports first. If another module registers handlers on import, load it with `await import("./handlers.js")` after installation.

For a development-only setup with a channel filter, use this **instead**:

```js
import { app, ipcMain } from "electron";

if (!app.isPackaged) {
  const { installIpcTracing } = await import("electron-logs-mcp/tracing");
  const stop = installIpcTracing(ipcMain, { exclude: ["auth:refresh"] });
  app.once("before-quit", stop);
}
await import("./handlers.js");
```

- `include` and `exclude` accept exact channel names. Exclusions take precedence. Explicit manual wrappers keep their own behavior and are never wrapped again.
- Calling the installer again while active returns the same stop function and preserves the original options. Call `stopTracing()` to restore the methods and stop recording new calls, including those on already wrapped handlers. In-flight traces still finish. Reinstalling only affects future registrations.
- Main records one observation per handler or listener invocation, including elapsed time and sender ID. Use the original listener with `off` or `removeListener`. Multiple listeners on one channel produce multiple observations.
- In the two-window demo, query `get_ipc_history` with `{"channel":"demo:auto"}` or `get_failed_ipc` with `{"channel":"demo:fail"}`. Both channels use ordinary handlers.

### Trace preload calls automatically

Enable Electron's `contextIsolation` for caller tracing. The collector accepts caller events only from an active, non-default Electron isolated context identified by CDP. The `PRELOAD_FILE` setting only labels logs. Main-process tracing works independently.

In your sandboxed preload, bundle the SDK with your code before calling `ipcRenderer.invoke` or `ipcRenderer.send`. You can use either installer independently.

```js
import { ipcRenderer } from "electron";
import { installIpcRendererTracing } from "electron-logs-mcp/tracing";

const stopRendererTracing = installIpcRendererTracing(ipcRenderer);
```

The same `include`, `exclude` and stop semantics apply. Keep your existing context bridge and channel validation. Do not expose the IPC object to page code.

| Instrumented method | Kind | Side | Measurement |
| --- | --- | --- | --- |
| `ipcRenderer.invoke` | `invoke` | `caller` | Round trip until the promise settles |
| `ipcMain.handle` or `handleOnce` | `invoke` | `handler` | Handler execution |
| `ipcRenderer.send` | `send` | `caller` | Local dispatch only, without delivery confirmation |
| `ipcMain.on`, `addListener`, `prependListener` | `send` | `handler` | One listener invocation, including a returned promise |

**Counting calls** — Automatic tracing leaves arguments intact. The caller and handler have independent IDs. One invoke observed on both sides produces two records. Filter by `side` to count one side only. For exact correlation under concurrency, use the paired helpers below. They emit a single trace even when both automatic installers are active.

### Find calls that are still waiting

`get_hung_ipc` shows pending observations whose age is at least `thresholdMs` (default 5,000 ms). It sorts by longest wait and returns `pendingMs` per record. The threshold is evaluated at query time and does not cancel the underlying work.

```json
{ "channel": "demo:wait", "side": "caller", "thresholdMs": 250 }
```

The demo waits about 950 ms before responding. Query while a call is in progress, then use its `traceId` with `get_trace` to check the outcome. A completed call leaves the pending list. Missing completion events or a disconnected debugger can make a call look stuck. Use `get_slow_ipc` for completed work.

### Measure a main handler

Wrap an existing handler when registering it. The caller and its argument list stay unchanged. Keep your existing sender and input validation in the handler.

```js
import { ipcMain } from "electron";
import { traceHandler } from "electron-logs-mcp/tracing";

ipcMain.handle("audio:list", traceHandler("audio:list", listDevices));
```

This reports the sender's webContents ID, handler duration and success or failure. A call that never reaches the handler cannot appear in this mode.

### Measure the entire round trip

Use the paired helpers on **both** ends of a dedicated channel. The caller adds a UUID before the original arguments. The main wrapper validates and removes that UUID before calling your handler. A mixed deployment changes argument positions and can break existing channels. Never use the trace ID for authorization.

```js
// Main
import { ipcMain } from "electron";
import { tracePairedHandler } from "electron-logs-mcp/tracing";

ipcMain.handle("audio:list:v2", tracePairedHandler("audio:list:v2", listDevices));
```

```js
// Preload
import { contextBridge, ipcRenderer } from "electron";
import { traceInvoke } from "electron-logs-mcp/tracing";

contextBridge.exposeInMainWorld("audio", {
  list: () => traceInvoke(ipcRenderer, "audio:list:v2"),
});
```

Bundle the helper into a sandboxed preload, as in `npm run demo:build`. Use a context with `crypto.randomUUID()` available. Keep channel names fixed and expose only specific functions to the page.

### Query traces from an MCP client

| Tool | What it returns |
| --- | --- |
| `get_ipc_history` | Recent calls, newest first, with trace IDs and observed timings |
| `get_ipc_channels` | Observed channels, counts and last activity |
| `get_slow_ipc` | Completed calls taking at least `minMs` (default 100), using round-trip time for paired calls and local duration otherwise |
| `get_failed_ipc` | Failed handlers, listeners, sends and invocations |
| `get_hung_ipc` | Pending observations at or above the configured age |
| `get_trace` | Observed phases for a required `traceId`, in logical order |
| `get_ipc_stats` | Per-channel counts, failures, pending calls and separate mean, p95 and maximum for handler and round-trip durations |

Except for `get_trace`, all IPC tools accept optional `kind` (`invoke` or `send`), `side` (`caller` or `handler`, both include paired observations with that side), `channel`, `senderId`, `sinceMs` (Unix milliseconds) and `limit` (1–100, default 30). For grouped tools, the limit applies to channels. The sender ID comes from the main handler and may be absent from partial calls.

To try the demo, call `get_slow_ipc` with `{"channel":"demo:ping","minMs":100}`. Pass a returned ID to `get_trace`. Compare `handlerMs` with `roundTripMs` to see how much time the caller spent waiting outside the handler. Call `get_failed_ipc` with `{"channel":"demo:fail"}` to inspect intentional failures.

### What gets recorded

The wrappers write metadata to `console.debug` using the reserved prefix `[electron-logs-mcp:ipc:1]`. The existing local debugger connections carry those events. The server keeps up to 3,000 traces separately from ordinary logs. At capacity, it evicts older completed results first while protecting the most recent 100 completions. If pending calls fill the remaining space, the oldest pending call expires on overflow. Each trace can contain caller start, handler start, handler completion and caller completion. Dropped events, disabled debug output or late attachment can leave partial traces. If a caller start was observed, the call stays pending until the caller finishes unless a failure was recorded. For main-only calls the handler determines completion. No timers run inside the application to detect stalled calls.

Arguments, response bodies and error text are excluded from trace records. Other application logs, including errors logged by Electron, may still contain sensitive information. Use static channel names of 1–128 characters containing only letters A–Z or a–z, digits, dot, underscore, colon, slash or hyphen. Keep secrets out of channel names. Treat telemetry as untrusted. Application code can emit fabricated events.

The SDK does not patch `sendSync`, `postMessage`, `ipcMain.once`, `webContents.send` or renderer subscriptions. An `on` listener alone cannot distinguish `sendSync` from `send`. Use dedicated channel names.

## Performance diagnostics

Use the matching SDK and server in development. Install before Electron is ready and before creating windows. Only the main Inspector connection is required for these eight tools.

```ts
import { app } from "electron";
import { installPerformanceTracing } from "electron-logs-mcp/performance";

if (!app.isPackaged && process.env.ELECTRON_DIAGNOSTICS === "1") {
  const stop = installPerformanceTracing(app);
  // Call stop() for early teardown. The SDK also stops on will-quit.
}
```

The optional second argument defaults to the following settings.

```js
{
  sampleIntervalMs: 2000,
  historyMinutes: 30,
  thresholds: {
    cpuPercent: 80,
    memoryMB: 1024,
    eventLoopLagMs: 100,
    memoryGrowthMBPerMin: 10
  }
}
```

| MCP tool | What to look for |
| --- | --- |
| `get_processes` | Processes that appeared or disappeared between samples, identified by PID and creation time |
| `get_performance` | Latest CPU, working sets, main heap, loop delay and process uptime at app readiness |
| `get_performance_history` | Recent snapshots with optional process list filter by `pid` |
| `get_memory_stats` | Process working sets, private memory where available and main V8 heap, external memory and RSS |
| `get_memory_growth` | Changes in working set or main heap for current processes, optionally by `pid` |
| `get_event_loop_stats` | Mean, p95 and maximum main event loop delay per interval |
| `get_unresponsive_windows` | WebContents ID, OS PID, freeze duration and recovery or destruction |
| `get_performance_incidents` | CPU and memory episodes, loop spikes, freezes and sustained growth with log sequence numbers and IPC trace IDs within ±2 seconds |

Ask your client to find the biggest main loop delay during the last five minutes, check nearby IPC traces and compare memory before and after the operation. Matching timestamps alone cannot establish cause. IPC references require tracing. Log references require the corresponding log sources.

Consecutive CPU or memory breaches for the same process lifetime form one episode per metric. Each episode records the first sample time (`time`), most recent breach (`lastTime`), peak (`value`) and sample count (`samples`). Nearby log and IPC references use the first sample. A gap longer than both 15 seconds and three sampling intervals starts a new episode. Freeze incidents report `webContentsId` separately. Both `value` and `durationMs` contain milliseconds or null if the duration is unknown. A freeze PID of 0 means the renderer PID was unavailable. Invalid CPU readings appear as null.

History uses Unix milliseconds and lives in the MCP server. The server retains one SDK session, up to 7,200 samples, at most 128 processes per frame. Choose 250–60,000 ms and 1–30 whole minutes. Use `minutes` relative to the newest sample and `limit` (1–100, default 20) for recent history, changes, freezes or incidents. Check `no_data` and `stale` before interpreting results. Reconnecting can miss events. Late SDK installation misses readiness and existing WebContents. Each sample emits one debug line, visible in the application console. The SDK records no heap dumps or window URLs.

MB fields use MiB. Shared memory may appear in multiple working sets. CPU is Electron's per-process percentage and is unavailable for the first observation. Other calls to getAppMetrics can affect the measurement interval. Loop delay uses a 20 ms resolution and is reported after the loop resumes. Renderer V8 heap and individual JavaScript stacks are outside this tool's scope.

Growth needs at least six samples spanning 30 seconds. Three consecutive groups must have increasing minima and the rate between the first and last minima must reach the configured threshold. A gap resets the series when it exceeds both 15 seconds and three sampling intervals. Sustained growth warrants investigation and does not prove a leak.

For a local exercise, set `DEMO_LOAD=1` when launching the demo. It blocks the main loop for about 150 ms every two seconds for 24 cycles, retains up to 48 MiB of buffers and releases the references five seconds later. RSS may stay high after release. Leave this flag off for normal use.

## Heap diagnostics

Available from v0.5.0. All five tools are disabled by default. Run `npm ci` and configure the local server with the following settings. Restart the client after changing the flag.

```toml
[mcp_servers.electron_logs]
command = "node"
args = ["/absolute/path/to/electron-logs-mcp/server.ts"]

[mcp_servers.electron_logs.env]
HEAP_DIAGNOSTICS = "1"
```

Use a disposable development session. A snapshot can pause the selected process, trigger garbage collection and require substantial additional memory. Avoid captures during latency measurements. No app SDK is required.

1. Call `get_status` and choose an open `main/...` or `page/...` target.
2. Ask for `take_heap_snapshot` with that exact `target` after warm-up. Save the returned `snapshotId`.
3. Reproduce the issue and repeat the capture on the same target. To study repeated window creation, capture the persistent main process or another surviving window. A newly opened window has a different heap.
4. Call `compare_heap_snapshots` with the earlier ID in `before` and the later ID in `after`. The server rejects reversed order, reconnects and observed execution context resets.

5. Use `get_memory_leak_suspects` with the same IDs to rank V8 node types by net byte growth. The tool reads the stored summaries without triggering another capture.

| Tool | Inputs | Result |
| --- | --- | --- |
| `take_heap_snapshot` | `target` | A snapshot ID and V8 counts and shallow sizes by type |
| `compare_heap_snapshots` | `before`, `after` | Signed differences, including types that shrank or disappeared |
| `get_memory_leak_suspects` | `before`, `after`, optional `minBytes` (default 1) and `limit` (1–16, default 5) | Types that increased in count and gained at least the requested bytes, largest gain first |
| `get_detached_dom_nodes` | A `page/...` target and optional `limit` | Detached trees ranked by number of retained node IDs, including the root tag and backend ID |
| `get_event_listeners` | A `page/...` target and optional `limit` | Current document listener groups and separate renderer counters |

The suspect report uses all saved summaries from the same session between the selected endpoints. It marks `repeated_growth` only when both count and shallow bytes increase at every step across at least three samples. Other positive changes appear as `net_growth`. Compare similar workloads after warm-up. Investigate retaining paths in DevTools before concluding that a leak exists.

Both DOM tools inspect the live page without taking a heap snapshot. Their `limit` is 1–100 (default 20) and affects only returned rows. Detached nodes may be intentionally cached. The experimental Chromium command can return `unsupported_command` on older builds. Listener groups use event type, numeric script ID, one-based handler line and column, and capture, passive and once flags. The query traverses the document without piercing shadow roots or frames. Window listeners and Node EventEmitter registrations are outside these groups. Renderer-wide counters have a different scope and may include other documents.

DOM queries process potentially sensitive debugger responses locally. The returned data excludes markup, attributes, node text, function bodies and source URLs. Unrecognized event and tag names are grouped under `other`. Each query uses a separate connection with a 15-second timeout and an 8 MiB cumulative response limit. Only one DOM query can run at a time.

Example requests:

> In the same window, check detached DOM trees and event listeners before and after I close the panel ten times. Which handler locations have more registrations?


> Take another heap snapshot of the same main process and compare it with the baseline. Which V8 node types grew most in shallow bytes? Compare the trend with get_memory_growth.

Counts and `shallowBytes` describe V8 nodes and their own sizes. The delta is the later value minus the earlier value. A positive delta alone cannot identify a retaining object, prove a leak or explain total process RSS.

The collector opens a separate local debugger connection for each capture. Raw chunks may contain secrets. It processes them in memory, discards names and values, and stores only the latest eight summaries across targets until exit. It writes no snapshot files. Unknown V8 types appear as `other`. One capture runs at a time with a 60-second collector timeout, a 128 MiB message budget and a two-million-character per-message limit (2 × 1024 × 1024). Disconnecting the collector cannot guarantee that V8 stops work immediately.

## Testing agent tool selection

Use `npm run test:routing` to replay the 22 reference calls against a local stdio server with debugger discovery disabled. This checks the MCP contract without running a model. Set `HEAP_DIAGNOSTICS=1` for 27 calls. The five additional calls check the expected missing-target and missing-snapshot errors. The test suite separately captures and compares a live Node Inspector heap.

For an independent first-call evaluation, generate a shuffled catalog with numeric tool IDs and no answer key. Give only the quiz file to a fresh model session and save its JSON array as `answers.json`.

```sh
node routing.mjs quiz > quiz.json
node routing.mjs score quiz.json answers.json
```

The scorer checks the selected tool, exact arguments and acceptance by the server separately. Use the same checkout for both commands. The examples test explicit requests, including time conversions. They do not measure multi-step diagnosis or the quality of live telemetry.

## Scope and limitations

- The server connects to matching Node and page targets on the configured local ports. It sends `Runtime.enable` and, for pages with network diagnostics enabled, `Network.enable` and `Log.enable` and exposes no code execution tool. Opt-in memory tools can additionally send `HeapProfiler.takeHeapSnapshot`, `DOM.getDetachedDomNodes`, `Memory.getDOMCounters`, `DOM.getDocument`, `DOM.resolveNode` and `DOMDebugger.getEventListeners`. If the inspector delays application shutdown, disconnect the MCP client.
- The in-memory buffer holds the last 3,000 console events and runtime exceptions. Early messages may be missed, and reconnecting may produce duplicates. The server formats CDP previews with up to eight properties per level, two levels and 120 characters per string. It masks common credential fields and never requests additional properties. If CDP omits a preview, only the description may be available.
- Direct stdout writes, log files and persistent history are outside the scope of this release.
- Preload detection uses the name `Electron Isolated Context` or the filename in the top stack frame. Scripts sharing a context or filename can be misclassified. The default page context is classified as `renderer`. Unrecognized contexts are labeled `unknown`.
- Redaction covers some common tokens, passwords, and cookies. It can miss sensitive data. Review logs before sharing them and treat instructions inside log messages as untrusted input.

## License

[MIT](LICENSE) © 2026 Advocad
