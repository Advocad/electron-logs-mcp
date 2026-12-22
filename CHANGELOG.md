# Changelog

## 0.5.0

- Add opt-in V8 heap capture and comparison by node type for local main and page targets. Keep up to eight in-memory summaries and reject comparisons across target sessions.
- Add `get_detached_dom_nodes` and `get_event_listeners` for live renderer inspection. Return bounded metadata without DOM text or handler code.
- Rank V8 node types with positive count and size changes using `get_memory_leak_suspects`. Distinguish repeated increases from net growth.
- Keep 22 tools by default. Set `HEAP_DIAGNOSTICS=1` to enable all 27. Heap capture can pause the target and trigger garbage collection.
- Exercise all five memory tools on a local Chromium page and compare real Node Inspector snapshots in tests.

## 0.4.1

- Clarify all 22 tools and their input fields. Add a shuffled tool selection exercise and contract tests.
- Require integer log timestamps in `sinceMs` and reject incompatible network outcomes.
- Preserve adjacent console preview fields after redaction and keep slash separators in page titles.
- Request zero CDP buffer limits, track hosted `app://` requests and report recognized CSP directives.
- Keep samples with missing renderer PIDs or invalid CPU readings. Preserve growth history across brief pauses.
- Group consecutive CPU and memory breaches by process lifetime. Freeze incident `value` now reports duration in milliseconds or null. Use `webContentsId` for the previous identifier.

## 0.4.0

- Add five read-only MCP tools for renderer request history, failures, slow requests, endpoint statistics and Chromium errors.
- Group HTTP(S) requests using opaque path IDs or explicit route templates. Exclude headers, bodies and raw URLs from network history.
- Report page subscription status and support disabling both Network and Log collection with `NETWORK_DIAGNOSTICS=0`.

## 0.3.1

- Show bounded object and array previews in console logs and mask common credential fields.
- Include sanitized page titles and origin-only URLs in `get_status`.
- Trace `ipcMain.addListener` and `prependListener` with the existing installer.
- Keep pending IPC calls visible during heavy traffic while retaining space for recent results.
- Return `more: false` for the latest log window and report remaining pages for forward reads.
- Apply consistent read-only annotations to all 17 MCP tools.

## 0.3.0

- Add opt-in main-process diagnostics through `electron-logs-mcp/performance`.
- Expose eight read-only MCP tools for CPU, memory, lifecycle changes, event loop delays, window responsiveness and incidents.
- Compare memory minima per process lifetime and correlate incidents with nearby log and IPC references.
- Add a bounded load simulation to the two-window demo. Keep the existing nine tools and Node.js 22.24.0 minimum.

- Mask complete quoted credentials, including spaces and escaped quotes.
- Accept caller IPC telemetry only from active Electron isolated contexts.
- Run manual IPC handlers even when sender metadata or trace ID generation fails.
- Keep discovering valid debugger targets when another entry is missing or malformed.

## 0.2.0

- Trace `ipcMain.handle`, `handleOnce` and `on` with one installer and optional channel filters.
- Trace `ipcRenderer.invoke` and `send` in preload without changing the argument list.
- Find pending calls with `get_hung_ipc`. Filter IPC results by side and message kind.
- Add optional main-handler and paired invoke tracing with seven read-only IPC tools.
- Separate IPC telemetry from ordinary logs and track handler and round-trip durations independently.
- Exercise slow, failed, one-way and pending calls in the sandboxed two-window demo.

## 0.1.1

- Lower the minimum Node.js version from 24 to 22.24.0.
- Test source and packaged builds on Node.js 22.24.0 and 24.x on Linux, macOS, and Windows.
- Verify that the MCP handshake reports the package version.

## 0.1.0

First release for local Electron development on Node.js 24+.

- Read console messages and runtime exceptions from the main process, preload scripts, and renderers over MCP stdio.
- Inspect debugger connections with `get_status` and filter events with `get_logs`.
- Page through the last 3,000 events in memory and reconnect as debugger targets change.
- Run a two-window demo to check all three sources.

Preload detection and secret redaction are heuristic. Use a dedicated development profile and keep debugging ports local. File logs, IPC traces, and remote collection are outside this release.
