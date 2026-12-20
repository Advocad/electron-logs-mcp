// No Node or Electron imports: this module can be bundled into a sandboxed preload.
export const marker = "[electron-logs-mcp:ipc:1]";
export const tracePattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const channelPattern = /^[A-Za-z0-9_.:/-]{1,128}$/;
const wrapped = Symbol.for("electron-logs-mcp.traced-handler.v1");
function mark<F extends Function>(fn: F): F {
  Object.defineProperty(fn, wrapped, { value: true });
  return fn;
}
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

function begin(
  channel: string,
  traceId: string,
  side: "caller" | "handler",
  senderId?: number,
) {
  const info = { channel, traceId, side, senderId };
  emit({ ...info, phase: "start" });
  const start = performance.now();
  return (phase: "ok" | "error") =>
    emit({ ...info, phase, durationMs: performance.now() - start });
}

async function observe<T>(
  channel: string,
  traceId: string,
  side: "caller" | "handler",
  run: () => T,
  senderId?: number,
): Promise<Awaited<T>> {
  const finish = begin(channel, traceId, side, senderId);
  let phase: "ok" | "error" = "error";
  try {
    const value = await run();
    phase = "ok";
    return value;
  } finally {
    finish(phase);
  }
}

/** Main-only mode preserves the existing IPC argument list. */
export function traceHandler<E extends Sender, A extends unknown[], R>(
  channel: string,
  handler: (event: E, ...args: A) => R,
) {
  return mark(function (this: unknown, event: E, ...args: A) {
    return observe(
      channel,
      crypto.randomUUID(),
      "handler",
      () => handler.call(this, event, ...args),
      event.sender.id,
    );
  });
}

/** Paired mode uses the first argument on the wire for the trace ID. */
export function tracePairedHandler<E extends Sender, A extends unknown[], R>(
  channel: string,
  handler: (event: E, ...args: A) => R,
) {
  return mark(function (this: unknown, event: E, traceId: string, ...args: A) {
    if (typeof traceId !== "string" || !tracePattern.test(traceId))
      throw new TypeError("Expected traceInvoke on a paired IPC channel");
    return observe(
      channel,
      traceId,
      "handler",
      () => handler.call(this, event, ...args),
      event.sender.id,
    );
  });
}

export function traceInvoke(ipc: Invoker, channel: string, ...args: unknown[]) {
  const id = crypto.randomUUID();
  return observe(channel, id, "caller", () => ipc.invoke(channel, id, ...args));
}

type Listener<E extends Sender> = (event: E, ...args: any[]) => unknown;
type Register<E extends Sender> = (
  channel: string,
  handler: Listener<E>,
) => void;
type MainPort<E extends Sender> = {
  handle: Register<E>;
  handleOnce: Register<E>;
};
export interface IpcTracingOptions {
  /** Exact channel names. Omit to trace all supported names. */
  include?: readonly string[];
  /** Exact channel names. Exclusions take precedence. */
  exclude?: readonly string[];
}

const installed = Symbol.for("electron-logs-mcp.install.v1");

/** Install before registering handlers. Returns an idempotent uninstall function. */
export function installIpcTracing<E extends Sender>(
  ipcMain: MainPort<E>,
  options: IpcTracingOptions = {},
): () => void {
  const prior = (ipcMain.handle as Register<E> & { [installed]?: () => void })[
    installed
  ];
  if (prior) return prior;

  const include = options.include && new Set(options.include);
  const exclude = new Set(options.exclude);
  let active = true;
  // Electron's handleOnce can call this.handle internally with a new listener.
  let delegating = false;
  const restores: (() => void)[] = [];
  function stop() {
    if (!active) return;
    active = false;
    for (const restore of restores.reverse()) restore();
  }

  function patch(key: keyof MainPort<E>) {
    const original = ipcMain[key];
    const descriptor = Object.getOwnPropertyDescriptor(ipcMain, key);
    function register(
      this: MainPort<E>,
      channel: string,
      handler: Listener<E>,
    ) {
      if (!active || delegating || this !== ipcMain)
        return original.call(this, channel, handler);

      let listener = handler;
      if (
        typeof handler === "function" &&
        !(wrapped in handler) &&
        typeof channel === "string" &&
        channelPattern.test(channel) &&
        (!include || include.has(channel)) &&
        !exclude.has(channel)
      ) {
        listener = mark(function (this: unknown, event: E, ...args: any[]) {
          const run = () => handler.call(this, event, ...args);
          if (!active) return run();
          let finish: ReturnType<typeof begin>;
          try {
            finish = begin(
              channel,
              crypto.randomUUID(),
              "handler",
              event.sender.id,
            );
          } catch {
            // Diagnostics must not prevent dispatch, even if the sender has gone away.
            return run();
          }
          try {
            const result = run();
            if (
              result &&
              typeof (result as PromiseLike<unknown>).then === "function"
            ) {
              return Promise.resolve(result).then(
                (value) => {
                  finish("ok");
                  return value;
                },
                (error) => {
                  finish("error");
                  throw error;
                },
              );
            }
            finish("ok");
            return result;
          } catch (error) {
            finish("error");
            throw error;
          }
        });
      }
      delegating = key === "handleOnce";
      try {
        return original.call(this, channel, listener);
      } finally {
        delegating = false;
      }
    }
    Object.defineProperty(register, installed, { value: stop });
    Object.defineProperty(ipcMain, key, {
      value: register,
      writable: true,
      configurable: descriptor?.configurable ?? true,
      enumerable: descriptor?.enumerable ?? false,
    });
    restores.push(() => {
      if (ipcMain[key] !== register) return;
      if (descriptor) Object.defineProperty(ipcMain, key, descriptor);
      else Reflect.deleteProperty(ipcMain, key);
    });
  }
  try {
    patch("handle");
    patch("handleOnce");
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}
