const { ipcRenderer } = require("electron");
const { traceInvoke } = require("../tracing.ts");
setInterval(async () => {
  await traceInvoke(ipcRenderer, "demo:ping");
  await traceInvoke(ipcRenderer, "demo:fail").catch(() => {});
}, 1500);
setInterval(() => console.warn("bridge heartbeat"), 1000);
