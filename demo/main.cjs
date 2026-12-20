const { app, BrowserWindow } = require("electron");
app.whenReady().then(() => {
  for (let i = 0; i < 2; i++) {
    const w = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: require.resolve("./preload.cjs"),
        contextIsolation: true,
        sandbox: true,
      },
    });
    w.loadFile(require.resolve("./page.html"));
  }
  setInterval(() => console.log("main heartbeat"), 1000);
});
