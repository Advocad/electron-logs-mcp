const { join } = require("node:path");
const { installIpcTracing, tracePairedHandler } = require("../tracing.ts");
const { app, BrowserWindow, ipcMain } = require("electron");
installIpcTracing(ipcMain);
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
