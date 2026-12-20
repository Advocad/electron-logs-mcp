# Changelog

## 0.1.0

First release for local Electron development on Node.js 24+.

- Read console messages and runtime exceptions from the main process, preload scripts, and renderers over MCP stdio.
- Inspect debugger connections with `get_status` and filter events with `get_logs`.
- Page through the last 3,000 events in memory and reconnect as debugger targets change.
- Run a two-window demo to check all three sources.

Preload detection and secret redaction are heuristic. Use a dedicated development profile and keep debugging ports local. File logs, IPC traces, and remote collection are outside this release.
