// No Node or Electron imports: this module can be bundled into a sandboxed preload.
export const marker = "[electron-logs-mcp:ipc:1]";
export const tracePattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
type Sender = { sender: { id: number } };
type Invoker = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
};

function emit(data: object) {
  try {
    console.debug(marker + JSON.stringify({ ...data, time: Date.now() }));
  } catch {
    // A disconnected console must not change the IPC result.
  }
}

async function observe<T>(
  channel: string,
  traceId: string,
  side: "caller" | "handler",
  run: () => T,
  senderId?: number,
): Promise<Awaited<T>> {
  const info = { channel, traceId, side, senderId };
  emit({ ...info, phase: "start" });
  const start = performance.now();
  let phase = "error";
  try {
    const value = await run();
    phase = "ok";
    return value;
  } finally {
    emit({ ...info, phase, durationMs: performance.now() - start });
  }
}

/** Main-only mode preserves the existing IPC argument list. */
export function traceHandler<E extends Sender, A extends unknown[], R>(
  channel: string,
  handler: (event: E, ...args: A) => R,
) {
  return function (this: unknown, event: E, ...args: A) {
    return observe(
      channel,
      crypto.randomUUID(),
      "handler",
      () => handler.call(this, event, ...args),
      event.sender.id,
    );
  };
}

/** Paired mode uses the first argument on the wire for the trace ID. */
export function tracePairedHandler<E extends Sender, A extends unknown[], R>(
  channel: string,
  handler: (event: E, ...args: A) => R,
) {
  return function (this: unknown, event: E, traceId: string, ...args: A) {
    if (typeof traceId !== "string" || !tracePattern.test(traceId))
      throw new TypeError("Expected traceInvoke on a paired IPC channel");
    return observe(
      channel,
      traceId,
      "handler",
      () => handler.call(this, event, ...args),
      event.sender.id,
    );
  };
}

export function traceInvoke(ipc: Invoker, channel: string, ...args: unknown[]) {
  const id = crypto.randomUUID();
  return observe(channel, id, "caller", () => ipc.invoke(channel, id, ...args));
}
