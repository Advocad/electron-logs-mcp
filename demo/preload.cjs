const { ipcRenderer } = require("electron");
const { traceInvoke, installIpcRendererTracing } = require("../tracing.ts");
installIpcRendererTracing(ipcRenderer);
setInterval(async () => {
  ipcRenderer.send("demo:notify", "hello");
  void ipcRenderer.invoke("demo:wait");
  await traceInvoke(ipcRenderer, "demo:ping");
  if ((await ipcRenderer.invoke("demo:auto", 4, 5)) !== 9)
    throw Error("IPC arguments changed");
  await ipcRenderer.invoke("demo:fail").catch(() => {});
}, 1500);
setInterval(() => console.warn("bridge heartbeat"), 1000);
