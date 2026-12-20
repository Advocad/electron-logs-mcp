const { join } = require("node:path");
const { tracePairedHandler } = require("../tracing.ts");
const { app, BrowserWindow, ipcMain } = require("electron");
ipcMain.handle(
  "demo:ping",
  tracePairedHandler("demo:ping", async () => {
    await new Promise((resolve) => setTimeout(resolve, 125));
    return "pong";
  }),
);
ipcMain.handle(
  "demo:fail",
  tracePairedHandler("demo:fail", () => {
    throw new Error("Intentional demo failure");
  }),
);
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
