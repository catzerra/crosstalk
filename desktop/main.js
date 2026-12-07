// Crosstalk desktop app (Electron; installs to %LOCALAPPDATA%\Programs\crosstalk-app\CrosstalkDesktop.exe,
// its own folder and exe name so it never touches a full Crosstalk install): opens your Crosstalk server (server.json, default
// https://crosstalk.kiet.tech) in its own window, with a tray icon. Chats live on the server, so it
// works whenever the server is up. No browser (Edge/Chrome) is used.
//
//   CrosstalkDesktop.exe                 open the window
//   CrosstalkDesktop.exe --hidden        start in the tray only (Start with Windows uses this)
//   CrosstalkDesktop.exe --url <url>     open another page of the server, or a Crosstalk hub on this PC
//                                 (http://127.0.0.1:<port>/...), in its own window
//
// On a PC that also has a full Crosstalk install (a local hub for your own bots), the app starts
// that install's tray quietly in the background, so the hub keeps running.
//
// PC tools (tray → PC tools, off by default): your own Claude Code agents on the server can use the
// connectors on this PC (Blender, Roblox Studio, Astralis, ...) while the app is open. See pctools.js.
//
// Auto-update (installed app only): checks the server's feed (<server>/download/desktop/latest.yml) and updates
// itself in the background. See updater.js.
const { app, BrowserWindow, Tray, Menu, shell, nativeTheme, session, dialog, nativeImage, ipcMain, Notification } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { PcTools } = require('./pctools.js');
const { createUpdater } = require('./updater.js');

const APP_ID = 'tech.kiet.crosstalk.desktop';
const DEFAULT_SERVER = 'https://crosstalk.kiet.tech';

function readServer() {
  const fromEnv = process.env.CROSSTALK_SERVER;
  let s = fromEnv || DEFAULT_SERVER;
  if (!fromEnv) {
    try {
      s = JSON.parse(fs.readFileSync(path.join(__dirname, 'server.json'), 'utf8')).server || s;
    } catch {
      /* default */
    }
  }
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.origin;
  } catch {
    /* bad value */
  }
  return DEFAULT_SERVER;
}
const SERVER = readServer();
const SERVER_HOST = new URL(SERVER).host;
const isLocalHub = (u) => (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname));
const allowedOrigin = (u) => u.origin === SERVER || isLocalHub(u);

app.setAppUserModelId(APP_ID); // Windows notifications show "Crosstalk"
nativeTheme.themeSource = 'dark';

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let tray = null;
  let quitting = false;
  const windows = new Map(); // url origin+path key -> BrowserWindow
  const stateFile = () => path.join(app.getPath('userData'), 'window.json');
  const icon = nativeImage.createFromPath(path.join(__dirname, 'icon.ico'));

  const loadBounds = () => {
    try {
      const b = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
      if (b && b.width >= 600 && b.height >= 400) return b;
    } catch {
      /* first run */
    }
    return { width: 1440, height: 900 };
  };
  const saveBounds = (win) => {
    try {
      if (!win.isMinimized()) fs.writeFileSync(stateFile(), JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() }));
    } catch {
      /* not important */
    }
  };

  function parseUrlArg(argv) {
    const i = argv.indexOf('--url');
    if (i < 0 || !argv[i + 1]) return null;
    try {
      const u = new URL(argv[i + 1]);
      return allowedOrigin(u) ? u : null;
    } catch {
      return null;
    }
  }

  function openWindow(target = new URL(SERVER + '/')) {
    const main = target.origin === SERVER;
    const key = main ? 'main' : target.origin + target.pathname;
    const existing = windows.get(key);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      if (!main) existing.loadURL(target.href);
      return existing;
    }
    const b = main ? loadBounds() : { width: 1280, height: 860 };
    const win = new BrowserWindow({
      width: b.width,
      height: b.height,
      x: b.x,
      y: b.y,
      minWidth: 720,
      minHeight: 480,
      show: false,
      title: 'Crosstalk',
      icon,
      backgroundColor: '#0b0d2a',
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: true,
        partition: 'persist:crosstalk', // keeps the login between runs
      },
    });
    win.setMenuBarVisibility(false);
    if (main && b.maximized) win.maximize();
    windows.set(key, win);

    win.once('ready-to-show', () => win.show());
    if (main) {
      win.on('close', (e) => {
        saveBounds(win);
        if (!quitting) {
          // Closing hides to the tray, so notifications keep arriving.
          e.preventDefault();
          win.hide();
        }
      });
    }
    win.on('closed', () => windows.delete(key));

    // Links to other sites open in the default browser; Crosstalk pages stay in the app.
    win.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const u = new URL(url);
        if (allowedOrigin(u)) {
          openWindow(u);
          return { action: 'deny' };
        }
        if (['https:', 'http:', 'mailto:'].includes(u.protocol)) shell.openExternal(url);
      } catch {
        /* ignore */
      }
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (e, url) => {
      try {
        const u = new URL(url);
        if (u.protocol === 'file:' || allowedOrigin(u)) return;
        e.preventDefault();
        if (['https:', 'http:', 'mailto:'].includes(u.protocol)) shell.openExternal(url);
      } catch {
        e.preventDefault();
      }
    });

    // Server unreachable: a small page that retries by itself.
    win.webContents.on('did-fail-load', (e, code, desc, url, isMain) => {
      if (!isMain || code === -3) return; // -3: navigation replaced
      win.loadFile(path.join(__dirname, 'offline.html'), { query: { url: target.href, host: target.host, error: desc } });
    });
    win.loadURL(target.href);
    return win;
  }

  function mainWindow() {
    const w = windows.get('main');
    return w && !w.isDestroyed() ? w : null;
  }
  function showMain() {
    openWindow(new URL(SERVER + '/'));
  }

  // ---------- a full Crosstalk install on this PC (local hub for your own bots) ----------
  const localInstall = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Crosstalk');
  const localTray = path.join(localInstall, 'app', 'Crosstalk.exe');
  function localHubPort() {
    try {
      const m = /^\s*CROSSTALK_PORT\s*=\s*(\d+)/m.exec(fs.readFileSync(path.join(localInstall, '.env'), 'utf8'));
      return m ? Number(m[1]) : 7777;
    } catch {
      return 7777;
    }
  }
  function startLocalHub() {
    if (!fs.existsSync(localTray) || path.resolve(localTray) === path.resolve(process.execPath)) return;
    // The tray app is single-instance: if it already runs, --background does nothing visible.
    try {
      spawn(localTray, ['--background'], { detached: true, stdio: 'ignore', cwd: localInstall }).unref();
    } catch {
      /* not fatal */
    }
  }

  // ---------- PC tools ----------
  let pcTools = null;
  let pcWin = null;
  const PC_STATE = { off: 'off', connecting: 'connecting…', online: 'sharing', idle: 'nothing picked', 'signed-out': 'log in first', unreachable: 'server unreachable', error: 'error' };
  function openPcTools() {
    if (pcWin && !pcWin.isDestroyed()) {
      if (pcWin.isMinimized()) pcWin.restore();
      pcWin.show();
      pcWin.focus();
      return;
    }
    pcWin = new BrowserWindow({
      width: 720,
      height: 760,
      minWidth: 520,
      minHeight: 420,
      title: 'PC tools · Crosstalk',
      icon,
      backgroundColor: '#0b0d2a',
      autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, 'pctools-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    pcWin.setMenuBarVisibility(false);
    pcWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    pcWin.webContents.on('will-navigate', (e) => e.preventDefault());
    pcWin.on('closed', () => (pcWin = null));
    pcWin.loadFile(path.join(__dirname, 'pctools.html'));
  }
  function pcUpdated() {
    if (pcWin && !pcWin.isDestroyed()) pcWin.webContents.send('pctools:update');
    if (tray) {
      tray.setToolTip(`Crosstalk · ${SERVER_HOST}${pcTools?.settings.share ? ' · PC tools: ' + (PC_STATE[pcTools.state] ?? pcTools.state) : ''}`);
      tray.setContextMenu(buildMenu());
    }
  }
  // Only the PC tools window may change PC tools; the server's page can only open that window.
  const fromPcWin = (e) => pcWin && !pcWin.isDestroyed() && e.sender === pcWin.webContents;
  ipcMain.handle('pctools:get', async (e, refresh) => (fromPcWin(e) ? pcTools.view(refresh) : null));
  ipcMain.handle('pctools:share', async (e, on) => {
    if (fromPcWin(e)) await pcTools.setShare(on);
  });
  ipcMain.handle('pctools:connectors', async (e, names) => {
    if (fromPcWin(e)) await pcTools.setConnectors(names);
  });
  // Mnemos (desktop/mnemos.js): on/off, working folder, allow changes, sign-in.
  ipcMain.handle('pctools:mnemos', async (e, patch) => {
    if (!fromPcWin(e)) return;
    const p = patch && typeof patch === 'object' ? patch : {};
    await pcTools.setMnemos({ ...(typeof p.on === 'boolean' ? { on: p.on } : {}), ...(typeof p.write === 'boolean' ? { write: p.write } : {}) });
  });
  ipcMain.handle('pctools:mnemosDir', async (e) => {
    if (!fromPcWin(e)) return;
    const r = await dialog.showOpenDialog(pcWin, { title: 'Folder Mnemos works in', properties: ['openDirectory'], defaultPath: pcTools.settings.mnemosDir || undefined });
    if (!r.canceled && r.filePaths[0]) await pcTools.setMnemos({ dir: r.filePaths[0] });
  });
  ipcMain.handle('pctools:mnemosCheck', async (e) => (fromPcWin(e) ? pcTools.mnemosCheck() : null));
  ipcMain.handle('pctools:mnemosLogin', async (e) => {
    if (!fromPcWin(e)) return null;
    // Only Mnemos' own sign-in page is opened.
    return pcTools.mnemosSignIn((url) => {
      try {
        const u = new URL(url);
        if (u.protocol === 'https:' && u.hostname.endsWith('holberg.cloud')) shell.openExternal(u.href);
      } catch {
        /* not a URL */
      }
    });
  });
  // The page's "Check for updates" button: only Crosstalk's own windows (not the PC tools window).
  const fromApp = (e) => [...windows.values()].some((w) => !w.isDestroyed() && w.webContents === e.sender);
  const updState = () => (updater ? { ...updater.st } : { state: 'dev' });
  ipcMain.handle('update:check', (e) => {
    if (!fromApp(e)) return null;
    // Forget an old "latest" so the page waits for this check's answer.
    if (updater && !['downloading', 'ready', 'dev'].includes(updater.st.state)) updater.st.state = 'checking';
    updater?.check();
    return updState();
  });
  ipcMain.handle('update:state', (e) => (fromApp(e) ? updState() : null));
  ipcMain.on('update:install', (e) => {
    if (fromApp(e)) updater?.install();
  });
  ipcMain.on('pctools:open', (e) => {
    try {
      if (allowedOrigin(new URL(e.senderFrame?.url ?? ''))) openPcTools();
    } catch {
      /* not from a Crosstalk page */
    }
  });

  // ---------- tray ----------
  function autoStart() {
    return app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin;
  }
  function buildMenu() {
    const items = [
      { label: `Crosstalk · ${SERVER_HOST}`, enabled: false },
      { type: 'separator' },
      { label: 'Open Crosstalk', click: showMain },
      { label: 'Open in my browser', click: () => shell.openExternal(SERVER + '/') },
    ];
    if (fs.existsSync(localTray)) {
      const port = localHubPort();
      items.push(
        { type: 'separator' },
        { label: 'PC hub (your own bots)', enabled: false },
        { label: 'Open PC hub', click: () => openWindow(new URL(`http://127.0.0.1:${port}/`)) },
        { label: 'PC hub admin panel', click: () => openWindow(new URL(`http://127.0.0.1:${port}/admin`)) },
      );
    }
    const pcOn = Boolean(pcTools?.settings.share);
    items.push(
      { type: 'separator' },
      { label: pcOn ? `PC tools: ${PC_STATE[pcTools.state] ?? pcTools.state}` : 'PC tools: off', enabled: false },
      { label: 'Share PC tools with my agents', type: 'checkbox', checked: pcOn, click: (mi) => pcTools?.setShare(mi.checked) },
      { label: 'PC tools…', click: openPcTools },
    );
    if (updater && updater.st.state !== 'dev') {
      const ready = updater.st.state === 'ready';
      items.push(
        { type: 'separator' },
        ready ? { label: updater.label(), click: () => updater.install() } : { label: updater.label(), enabled: false },
        { label: 'Check for updates', enabled: !ready && updater.st.state !== 'downloading', click: () => updater.check() },
      );
    }
    items.push(
      { type: 'separator' },
      {
        label: 'Start with Windows',
        type: 'checkbox',
        checked: autoStart(),
        click: (mi) => app.setLoginItemSettings({ openAtLogin: mi.checked, args: ['--hidden'] }),
      },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    );
    return Menu.buildFromTemplate(items);
  }

  app.on('second-instance', (e, argv) => {
    const u = parseUrlArg(argv);
    if (u) openWindow(u);
    else showMain();
  });

  let pcStopped = false;
  let updater = null;
  let lastNote = null; // keeps the update notification alive until clicked
  function notify(title, body, onClick) {
    if (!Notification.isSupported()) return;
    lastNote = new Notification({ title, body, icon });
    if (onClick) lastNote.on('click', onClick);
    lastNote.show();
  }
  app.on('before-quit', (e) => {
    quitting = true;
    const w = mainWindow();
    if (w) saveBounds(w);
    // Tell the server this PC is going away (at most 3 s), so it shows as offline at once.
    if (pcTools && pcTools.state !== 'off' && !pcStopped) {
      e.preventDefault();
      pcStopped = true;
      Promise.race([pcTools.stop(), new Promise((r) => setTimeout(r, 3000))]).finally(() => app.quit());
    }
  });

  app.on('window-all-closed', () => {
    /* stay in the tray */
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    // Only what a chat page needs: notifications, clipboard, fullscreen for videos.
    session.fromPartition('persist:crosstalk').setPermissionRequestHandler((wc, perm, cb, details) => {
      let ok = false;
      try {
        ok = allowedOrigin(new URL(details.requestingUrl)) && ['notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen'].includes(perm);
      } catch {
        ok = false;
      }
      cb(ok);
    });
    session.fromPartition('persist:crosstalk').on('will-download', (e, item) => {
      // Ask where to save, like a browser would.
      item.setSaveDialogOptions({ title: 'Save file' });
    });

    pcTools = new PcTools({
      server: SERVER,
      userData: app.getPath('userData'),
      session: session.fromPartition('persist:crosstalk'),
      version: app.getVersion(),
      localDataDir: path.join(localInstall, 'data'),
      onUpdate: pcUpdated,
    });
    if (pcTools.settings.share) pcTools.start();

    updater = createUpdater({
      app,
      server: SERVER,
      onChange: () => tray?.setContextMenu(buildMenu()),
      notify,
      // Before installing: tell the server this PC is going away, like on quit.
      beforeInstall: async () => {
        pcStopped = true;
        quitting = true;
        const w = mainWindow();
        if (w) saveBounds(w);
        if (pcTools && pcTools.state !== 'off') await pcTools.stop();
      },
      busy: () => BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isFocused()),
      visible: () => BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized()),
    });

    tray = new Tray(icon);
    tray.setToolTip(`Crosstalk · ${SERVER_HOST}`);
    tray.on('click', showMain);
    tray.setContextMenu(buildMenu());
    tray.on('right-click', () => tray.setContextMenu(buildMenu()));

    startLocalHub();
    const u = parseUrlArg(process.argv);
    if (u) openWindow(u);
    else if (!process.argv.includes('--hidden') && !updater.startHidden) showMain();
  });

  process.on('uncaughtException', (err) => {
    try {
      dialog.showErrorBox('Crosstalk', String(err && err.stack ? err.stack : err));
    } catch {
      /* nothing else to do */
    }
  });
}
