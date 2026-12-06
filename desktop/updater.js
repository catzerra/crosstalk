// Auto-update for Crosstalk Desktop (electron-updater, generic feed).
//
// The hub serves the update feed at <server>/download/desktop/latest.yml plus the installer it names
// (tools/deploy-vps.sh uploads both from dist/desktop). The app checks 15 s after start and then every
// 4 hours, downloads a newer version in the background and checks its sha512 against latest.yml.
// Then:
//   - a notification and the tray menu offer "Restart to update" now;
//   - if no Crosstalk window is in use for 10 minutes, it installs by itself (silently) and comes back
//     the way it was (in the tray if it was hidden);
//   - otherwise it installs when the app quits.
// Runs only in the installed app (not `npm start`).
const fs = require('node:fs');
const path = require('node:path');

const FIRST_CHECK_MS = 15_000;
const CHECK_EVERY_MS = 4 * 60 * 60_000;
const IDLE_INSTALL_MS = 10 * 60_000;

// opts: { app, server, onChange, beforeInstall (async), busy () => bool (a window is in use), notify (title, body, onClick) }
function createUpdater(opts) {
  const { app } = opts;
  const st = { state: 'idle', version: '', percent: 0, error: '', current: app.getVersion() };
  const hiddenMarker = path.join(app.getPath('userData'), 'update-relaunch-hidden');
  const changed = () => opts.onChange?.();

  // After an update that was installed while the app sat in the tray: start in the tray again.
  const startHidden = fs.existsSync(hiddenMarker);
  if (startHidden) fs.rmSync(hiddenMarker, { force: true });

  if (!app.isPackaged) {
    st.state = 'dev';
    return { st, startHidden, check() {}, install() {}, label: () => '' };
  }

  const { autoUpdater } = require('electron-updater');
  autoUpdater.setFeedURL({ provider: 'generic', url: opts.server + '/download/desktop' });
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowDowngrade = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.disableDifferentialDownload = true; // the hub serves whole installers only
  autoUpdater.disableWebInstaller = true;
  autoUpdater.logger = { info() {}, warn: (m) => console.warn('[update]', m), error: (m) => console.warn('[update]', m), debug() {} };

  autoUpdater.on('checking-for-update', () => {
    if (st.state !== 'ready' && st.state !== 'downloading') Object.assign(st, { state: 'checking', error: '' });
    changed();
  });
  autoUpdater.on('update-not-available', () => {
    Object.assign(st, { state: 'latest', checkedAt: Date.now() });
    changed();
  });
  autoUpdater.on('update-available', (info) => {
    Object.assign(st, { state: 'downloading', version: info.version, percent: 0 });
    changed();
  });
  autoUpdater.on('download-progress', (p) => {
    st.percent = Math.round(p.percent || 0);
    changed();
  });
  let readyAt = 0;
  autoUpdater.on('update-downloaded', (info) => {
    Object.assign(st, { state: 'ready', version: info.version });
    readyAt = Date.now();
    changed();
    opts.notify?.(`Crosstalk Desktop ${info.version} is ready`, 'Click to restart and update now. Otherwise it updates when you are away or quit the app.', install);
  });
  autoUpdater.on('error', (e) => {
    // A failed check is not worth bothering anyone: try again at the next check.
    if (st.state !== 'ready') Object.assign(st, { state: 'error', error: String(e?.message ?? e).split('\n')[0].slice(0, 160) });
    changed();
  });

  function check() {
    if (st.state === 'downloading' || st.state === 'ready') return;
    // Failures (no network, a bad download) are reported through 'error'.
    autoUpdater
      .checkForUpdates()
      .then((r) => r?.downloadPromise?.catch(() => {}))
      .catch(() => {});
  }

  let installing = false;
  async function install({ hidden = false } = {}) {
    if (st.state !== 'ready' || installing) return;
    installing = true;
    try {
      if (hidden) fs.writeFileSync(hiddenMarker, '1');
      await Promise.race([opts.beforeInstall?.(), new Promise((r) => setTimeout(r, 4000))]);
    } catch {
      /* install anyway */
    }
    // Silent install, then start the app again.
    autoUpdater.quitAndInstall(true, true);
  }

  // Install by itself once nobody has used a Crosstalk window for a while.
  let idleSince = Date.now();
  setInterval(() => {
    if (st.state !== 'ready') return;
    if (opts.busy?.()) {
      idleSince = Date.now();
      return;
    }
    if (Date.now() - Math.max(idleSince, readyAt) >= IDLE_INSTALL_MS) install({ hidden: !opts.visible?.() });
  }, 60_000).unref?.();

  setTimeout(check, FIRST_CHECK_MS);
  setInterval(check, CHECK_EVERY_MS).unref?.();

  const label = () =>
    ({
      checking: 'Checking for updates…',
      latest: `Up to date (${st.current})`,
      downloading: `Downloading update ${st.version}… ${st.percent}%`,
      ready: `Restart to update to ${st.version}`,
      error: `Update check failed (${st.current})`,
      idle: `Version ${st.current}`,
    })[st.state] ?? `Version ${st.current}`;

  return { st, startHidden, check, install, label };
}

module.exports = { createUpdater };
