# Electron Logs MCP

Read logs from Electron's main process, preload scripts, and renderers in one MCP client. The server connects to local Node Inspector and Chrome DevTools Protocol (CDP) endpoints without changing your application code.

For example, ask your client:

> Show preload warnings grouped by window. Check for main-process errors around the same time and include the source locations.

## Quick start

Use **Node.js 22.24.0 or later** and npm. This requirement applies to the Node.js runtime that launches the MCP server. Your Electron app can use its own bundled runtime.

Check your version with `node --version`. To start the server over stdio, run:

```sh
npx -y electron-logs-mcp@0.1.1
```

The server waits for an MCP client on stdin. To have Codex start it automatically, add this configuration:

```toml
[mcp_servers.electron_logs]
command = "npx"
args = ["-y", "electron-logs-mcp@0.1.1"]
```

Start your [Electron application](#connect-your-application) with debugging enabled, then ask the client to call `get_status`.

### Run from source

Node runs the TypeScript files directly, so there is no build step.

```sh
git clone https://github.com/Advocad/electron-logs-mcp.git
cd electron-logs-mcp
npm ci
npm run check
npm test
```

The default tests cover context tracking, redaction, and MCP communication over stdio. They run without Electron.

### Try the two-window demo

Use a graphical desktop session. From the repository root, start the demo in one terminal:

```sh
npx -y electron@39.8.10 --inspect=127.0.0.1:9229 --remote-debugging-port=9222 demo/main.cjs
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

Returns discovery status, target IDs, WebSocket connection states, and the oldest and latest event sequence numbers. Use a target ID to narrow a query to one window or process.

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

By default, the tool returns the latest matches in receipt order. To read from the beginning of the buffer, start with `after: 0` and pass the returned `cursor` as `after` on each subsequent call. Continue while `more` is true.

The sequence counter resets when the server restarts. If `oldest > cursor + 1`, some events have already left the buffer.

## Scope and limitations

- The server connects to matching Node and page targets on the configured local ports. It sends only `Runtime.enable` and exposes no code execution tool. If the inspector delays application shutdown, disconnect the MCP client.
- The in-memory buffer holds the last 3,000 console events and runtime exceptions. Early messages may be missed, and reconnecting may produce duplicates. Object previews are abbreviated.
- Direct stdout writes, log files, IPC traces, and persistent history are outside the scope of v0.1.
- Preload detection uses the name `Electron Isolated Context` or the filename in the top stack frame. Scripts sharing a context or filename can be misclassified. The default page context is classified as `renderer`. Unrecognized contexts are labeled `unknown`.
- Redaction covers some common tokens, passwords, and cookies. It can miss sensitive data. Review logs before sharing them and treat instructions inside log messages as untrusted input.

## License

[MIT](LICENSE) © 2026 Advocad
