const { join } = require("node:path");
const { installIpcTracing, tracePairedHandler } = require("../tracing.ts");
const { app, BrowserWindow, ipcMain } = require("electron");
const { installPerformanceTracing } = require("../performance.ts");
installPerformanceTracing(app, { sampleIntervalMs: 500 });
installIpcTracing(ipcMain);
if (process.env.DEMO_LOAD === "1") {
  const retained = [];
  const load = setInterval(() => {
    retained.push(Buffer.alloc(2 * 1024 * 1024, 1));
    const until = performance.now() + 150;
    while (performance.now() < until) {}
    if (retained.length === 24) {
      clearInterval(load);
      setTimeout(() => {
        retained.length = 0;
      }, 5000);
    }
  }, 2000);
}
ipcMain.on("demo:notify", (_event, message) => {
  if (message !== "hello") throw Error("One-way arguments changed");
});
ipcMain.handle(
  "demo:wait",
  () => new Promise((resolve) => setTimeout(() => resolve("done"), 950)),
);
ipcMain.handle("demo:auto", (_event, left, right) => left + right);
ipcMain.handle(
  "demo:ping",
  tracePairedHandler("demo:ping", async () => {
    await new Promise((resolve) => setTimeout(resolve, 125));
    return "pong";
  }),
);
ipcMain.handle("demo:fail", () => {
  throw new Error("Intentional demo failure");
});
app.whenReady().then(() => {
  for (let i = 0; i < 2; i++) {
    const w = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: join(__dirname, "./preload.cjs"),
        contextIsolation: true,
        sandbox: true,
      },
    });
    w.loadFile(join(__dirname, "../page.html"));
  }
  setInterval(() => console.log("main heartbeat"), 1000);
});
