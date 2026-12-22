// Export only the catalog and prompts. Keep the scoring key out of model context.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual as equal } from "node:util";
import assert from "node:assert/strict";

const cases = [
  [
    "Which debuggers are connected and what is the ID of the Call page?",
    "get_status",
    {},
  ],
  [
    "Find the last 5 preload warnings containing retry.",
    "get_logs",
    { source: "preload", level: "warn", query: "retry", limit: 5 },
  ],
  [
    "Show the last 4 one-way IPC sends on chat:new, regardless of outcome.",
    "get_ipc_history",
    { kind: "send", channel: "chat:new", limit: 4 },
  ],
  [
    "Which IPC handlers failed for sender WebContents 7?",
    "get_failed_ipc",
    { side: "handler", senderId: 7 },
  ],
  [
    "Which completed IPC calls on call:init took at least half a second?",
    "get_slow_ipc",
    { minMs: 500, channel: "call:init" },
  ],
  [
    "Find IPC that is still waiting after 8 seconds.",
    "get_hung_ipc",
    { thresholdMs: 8000 },
  ],
  [
    "Show the phases of IPC trace 2a596ec0-6636-4804-8268-e815a92c9dc2.",
    "get_trace",
    { traceId: "2a596ec0-6636-4804-8268-e815a92c9dc2" },
  ],
  [
    "Which 3 IPC channels were seen most recently?",
    "get_ipc_channels",
    { limit: 3 },
  ],
  [
    "Compare p95 IPC handler latency by channel, handler side only.",
    "get_ipc_stats",
    { side: "handler" },
  ],
  [
    "Which processes disappeared in the last two minutes?",
    "get_processes",
    { minutes: 2 },
  ],
  [
    "Give me a current CPU and memory overview including startup readiness.",
    "get_performance",
    {},
  ],
  [
    "Show the last six raw CPU samples for PID 512.",
    "get_performance_history",
    { pid: 512, limit: 6 },
  ],
  ["Compare current main RSS and V8 heap sizes.", "get_memory_stats", {}],
  [
    "Has PID 123 shown sustained memory growth over 90 seconds?",
    "get_memory_growth",
    { pid: 123, minutes: 1.5 },
  ],
  [
    "Show p95 main event loop delays for the last minute.",
    "get_event_loop_stats",
    { minutes: 1 },
  ],
  [
    "Which windows stopped responding and then recovered during the last five minutes?",
    "get_unresponsive_windows",
    { minutes: 5 },
  ],
  [
    "Find CPU spikes and nearby logs and IPC in the last three minutes.",
    "get_performance_incidents",
    { minutes: 3 },
  ],
  [
    "List pending POST requests on page/a.",
    "get_network_requests",
    { target: "page/a", method: "POST", state: "pending" },
  ],
  [
    "Find failed requests with HTTP 503.",
    "get_failed_requests",
    { status: 503 },
  ],
  [
    "Find the two slowest renderer requests taking at least 1.5 seconds.",
    "get_slow_requests",
    { limit: 2, minMs: 1500 },
  ],
  [
    "Compare request counts and p95 latency by endpoint for https://example.org.",
    "get_network_stats",
    { origin: "https://example.org" },
  ],
  [
    "Which Chromium warnings mention a Content Security Policy violation?",
    "get_browser_errors",
    { level: "warning", category: "csp" },
  ],
];
const heap = process.env.HEAP_DIAGNOSTICS === "1";
if (heap)
  cases.push(
    [
      "List the top 3 detached DOM trees on page/call.",
      "get_detached_dom_nodes",
      { target: "page/call", limit: 3 },
    ],
    [
      "Group the event listeners in the document on page/call by registration site.",
      "get_event_listeners",
      { target: "page/call" },
    ],
    [
      "Rank potential leaks growing by at least 4096 bytes between snapshots 0fcb9a3e-4128-4ceb-b32d-b023dd17310c and 94115a7d-eb13-4975-a7ea-3188b28eae6a.",
      "get_memory_leak_suspects",
      {
        before: "0fcb9a3e-4128-4ceb-b32d-b023dd17310c",
        after: "94115a7d-eb13-4975-a7ea-3188b28eae6a",
        minBytes: 4096,
      },
    ],
    [
      "Capture a V8 heap snapshot of page/call now.",
      "take_heap_snapshot",
      { target: "page/call" },
    ],
    [
      "Compare heap snapshot 0fcb9a3e-4128-4ceb-b32d-b023dd17310c with the later snapshot 94115a7d-eb13-4975-a7ea-3188b28eae6a.",
      "compare_heap_snapshots",
      {
        before: "0fcb9a3e-4128-4ceb-b32d-b023dd17310c",
        after: "94115a7d-eb13-4975-a7ea-3188b28eae6a",
      },
    ],
  );
const client = new Client({ name: "routing", version: "1" });
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [process.env.SERVER_ENTRY || "server.ts"],
      env: {
        MAIN_PORT: "0",
        RENDERER_PORT: "0",
        HEAP_DIAGNOSTICS: heap ? "1" : "0",
      },
    }),
  );
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    cases.map((c) => c[1]).sort(),
  );
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  const [mode, keyFile, answersFile] = process.argv.slice(2);
  if (mode === "quiz") {
    for (let i = tools.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [tools[i], tools[j]] = [tools[j], tools[i]];
    }
    const quiz = {
      instruction:
        "For each prompt independently select one best first tool. Use explicit constraints only. Return a JSON array of [tool number, arguments] pairs in prompt order. Tool numbers start at 1.",
      tools: tools.map(({ description, inputSchema }, index) => ({
        number: index + 1,
        description,
        inputSchema,
      })),
      prompts: cases.map((c) => c[0]),
    };
    console.log(JSON.stringify(quiz, null, 2));
  } else {
    const quiz = mode === "score" ? read(keyFile) : null;
    const answers = quiz ? read(answersFile) : null;
    if (quiz) {
      assert.deepEqual(
        quiz.prompts,
        cases.map((c) => c[0]),
      );
      assert.equal(answers.length, cases.length);
    } else assert.equal(mode, "check");
    let names = 0,
      exact = 0,
      accepted = 0;
    for (const [index, [prompt, expected, params]] of cases.entries()) {
      const [number, args] = answers ? answers[index] : [0, params];
      const entry = quiz?.tools.find((t) => t.number === number);
      const name = quiz
        ? tools.find(
            (t) =>
              t.description === entry?.description &&
              equal(t.inputSchema, entry.inputSchema),
          )?.name
        : expected;
      if (!name) {
        console.error("Unknown tool or changed catalog", prompt);
        continue;
      }
      const schema = tools.find((t) => t.name === name).inputSchema;
      const validKeys = Object.keys(args).every((k) =>
        Object.hasOwn(schema.properties, k),
      );
      const response = await client.callTool({ name, arguments: args });
      // With discovery disabled, a valid heap call reaches the handler but has no live target or saved snapshots.
      const expectedError = [
        "take_heap_snapshot",
        "get_detached_dom_nodes",
        "get_event_listeners",
      ].includes(name)
        ? "target_unavailable"
        : ["compare_heap_snapshots", "get_memory_leak_suspects"].includes(name)
          ? "snapshot_not_found"
          : undefined;
      const reachedHandler = expectedError
        ? response.isError &&
          response.content[0].text === JSON.stringify({ error: expectedError })
        : !response.isError;
      if (reachedHandler && validKeys) accepted++;
      if (name === expected) names++;
      if (name === expected && equal(args, params)) exact++;
      else console.error({ prompt, name, args, expected, params });
    }
    console.log({ mode, cases: cases.length, names, exact, accepted });
    if (exact !== cases.length || accepted !== cases.length)
      process.exitCode = 1;
  }
} finally {
  await client.close();
}
