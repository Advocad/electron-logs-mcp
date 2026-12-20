# Changelog

## Unreleased — 0.2.0

- Automatically trace new ipcMain.handle and ipcMain.handleOnce registrations with optional channel filters and reversible installation.
- Add optional main-handler and paired invoke tracing with six read-only MCP tools.
- Separate IPC telemetry from ordinary logs and track handler and round-trip durations independently.
- Exercise slow and failed calls in the sandboxed two-window demo.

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
