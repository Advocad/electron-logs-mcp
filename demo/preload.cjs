const { ipcRenderer } = require("electron");
const { traceInvoke } = require("../tracing.ts");
setInterval(async () => {
  await traceInvoke(ipcRenderer, "demo:ping");
  if ((await ipcRenderer.invoke("demo:auto", 4, 5)) !== 9)
    throw Error("IPC arguments changed");
  await ipcRenderer.invoke("demo:fail").catch(() => {});
}, 1500);
setInterval(() => console.warn("bridge heartbeat"), 1000);
