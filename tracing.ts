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
  kind: "invoke" | "send" = "invoke",
) {
  const info = { channel, traceId, side, senderId, kind };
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

async function observeHandler<T>(
  channel: string,
  event: Sender,
  run: () => T,
  pairedId?: string,
): Promise<Awaited<T>> {
  let traceId: string;
  let senderId: number;
  try {
    traceId = pairedId ?? crypto.randomUUID();
    senderId = event.sender.id;
  } catch {
    // Only metadata collection may fail here. Never retry a failed handler.
    return await run();
  }
  return observe(channel, traceId, "handler", run, senderId);
}

/** Main-only mode preserves the existing IPC argument list. */
export function traceHandler<E extends Sender, A extends unknown[], R>(
  channel: string,
  handler: (event: E, ...args: A) => R,
) {
  return mark(function (this: unknown, event: E, ...args: A) {
    return observeHandler(channel, event, () =>
      handler.call(this, event, ...args),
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
    return observeHandler(
      channel,
      event,
      () => handler.call(this, event, ...args),
      traceId,
    );
  });
}

export function traceInvoke(ipc: Invoker, channel: string, ...args: unknown[]) {
  const id = crypto.randomUUID();
  const invoke = (ipc.invoke as PatchedInvoke)[rawInvoke] ?? ipc.invoke;
  return observe(channel, id, "caller", () =>
    invoke.call(ipc, channel, id, ...args),
  );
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

const rawInvoke = Symbol.for("electron-logs-mcp.original.invoke");
type PatchedInvoke = Invoker["invoke"] & { [rawInvoke]?: Invoker["invoke"] };
type Method = (this: any, ...args: any[]) => any;
type Kind = "invoke" | "send";

function observeAuto(
  channel: string,
  kind: Kind,
  run: () => unknown,
  event?: Sender,
) {
  let finish: ReturnType<typeof begin>;
  try {
    finish = begin(
      channel,
      crypto.randomUUID(),
      event ? "handler" : "caller",
      event?.sender.id,
      kind,
    );
  } catch {
    // A missing crypto API or destroyed sender must not prevent dispatch.
    return run();
  }
  try {
    const result = run();
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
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
}

// Install on one instance only. Preserve inherited methods and third-party hooks.
function install(
  port: object,
  side: "caller" | "handler",
  options: IpcTracingOptions,
) {
  const main = side === "handler";
  const methods = port as Record<string, Method>;
  const first = methods[main ? "handle" : "invoke"] as Method & {
    [installed]?: () => void;
  };
  if (first[installed]) return first[installed];
  const include = options.include && new Set(options.include);
  const exclude = new Set(options.exclude);
  const enabled = (name: string) =>
    typeof name === "string" &&
    channelPattern.test(name) &&
    (!include || include.has(name)) &&
    !exclude.has(name);
  let active = true;
  let delegating = false;
  const restores: (() => void)[] = [];
  function stop() {
    if (!active) return;
    active = false;
    for (const undo of restores.reverse()) undo();
  }
  function patch(key: string) {
    const original = methods[key];
    if (typeof original !== "function") return;
    const descriptor = Object.getOwnPropertyDescriptor(port, key);
    const subscription = ["on", "addListener", "prependListener"].includes(key);
    const kind: Kind = subscription || key === "send" ? "send" : "invoke";
    function intercept(this: unknown, channel: string, ...args: any[]) {
      const run = () => original.call(this, channel, ...args);
      if (!active || this !== port || delegating) return run();
      if (!main)
        return enabled(channel) ? observeAuto(channel, kind, run) : run();

      const handler = args[0];
      if (
        enabled(channel) &&
        typeof handler === "function" &&
        !(wrapped in handler) &&
        !(
          subscription &&
          (handler.listener ||
            ["newListener", "removeListener"].includes(channel))
        )
      ) {
        const listener = mark(function (this: unknown, ...received: any[]) {
          const dispatch = () => handler.apply(this, received);
          const event = received[0];
          if (!active || !event?.sender) return dispatch();
          return observeAuto(channel, kind, dispatch, event);
        });
        // Node's EventEmitter uses .listener for listeners(), off() and removeListener(). Leave once wrappers untouched.
        if (subscription)
          Object.defineProperty(listener, "listener", { value: handler });
        args[0] = listener;
      }
      // handleOnce may delegate to handle internally.
      delegating = key === "handleOnce";
      try {
        return run();
      } finally {
        delegating = false;
      }
    }
    Object.defineProperty(intercept, installed, { value: stop });
    if (key === "invoke")
      Object.defineProperty(intercept, rawInvoke, { value: original });
    Object.defineProperty(port, key, {
      value: intercept,
      writable: true,
      configurable: descriptor?.configurable ?? true,
      enumerable: descriptor?.enumerable ?? false,
    });
    restores.push(() => {
      if (methods[key] !== intercept) return;
      if (descriptor) Object.defineProperty(port, key, descriptor);
      else Reflect.deleteProperty(port, key);
    });
  }
  try {
    for (const key of main
      ? ["handle", "handleOnce", "on", "addListener", "prependListener"]
      : ["invoke", "send"])
      patch(key);
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}

/** Install before registering main handlers and event listeners. */
export function installIpcTracing<E extends Sender>(
  ipcMain: MainPort<E>,
  options: IpcTracingOptions = {},
): () => void {
  return install(ipcMain, "handler", options);
}

/** Install in preload before invoking or sending. Leaves all wire arguments intact. */
export function installIpcRendererTracing(
  ipcRenderer: Invoker,
  options: IpcTracingOptions = {},
): () => void {
  return install(ipcRenderer, "caller", options);
}
