const { app, BrowserWindow, screen } = require('electron'); app.setPath('userData', require('path').join(require('os').tmpdir(), 'streifen'));
app.whenReady().then(async () => { const w = new BrowserWindow({ ...screen.getPrimaryDisplay().bounds, frame: false, focusable: false, show: false });
  await w.loadURL('data:text/html,<body style="margin:0;height:100vh;background:repeating-linear-gradient(45deg,%23e11 0 60px,%23fd0 60px 120px,%2309f 120px 180px)">'); w.showInactive(); });
