// Auto-update: checks a signed feed (latest.json), downloads the release archive,
// verifies it (Ed25519 signature on the manifest + SHA-256 of the archive), stages it,
// and installs it with a backup so it can be rolled back.
//
// Feed format (written by tools/publish.js):
//   { "payload": "<manifest JSON as a string>", "sig": "<base64 Ed25519 signature of payload>" }
//   manifest = { name: "crosstalk", version, notes, date, url, sha256, size }
// The public key lives in update-public.pem; the private key never leaves the publisher's machine.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { githubToken, forgetGitToken, parseReleaseUrl, fetchReleaseAsset } from './github.js';

// What a release contains (paths relative to the crosstalk folder). data/, node_modules/, .env and agents.json are never touched.
export const BUNDLE = ['server.js', 'bridge.js', 'mnemos-listen.js', 'package.json', 'package-lock.json', 'README.md', 'agents.example.json', '.env.example', '.gitignore', 'update-public.pem', 'lib', 'public', 'tools', 'test', 'app'];
const SKIP = /(^|\/)(node_modules|\.git)(\/|$)|\.(old|new|bak|tmp)$/i;
export const EXE = 'app/Crosstalk.exe';
// Windows ships bsdtar (handles C: paths and .tar.gz); a GNU tar from Git Bash on PATH would not.
const winTar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : '';
export const TAR = winTar && fs.existsSync(winTar) ? winTar : 'tar';

export function bundleFiles(root) {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs) || SKIP.test(rel)) return;
    if (fs.statSync(abs).isDirectory()) for (const f of fs.readdirSync(abs)) walk(rel + '/' + f);
    else out.push(rel);
  };
  BUNDLE.forEach(walk);
  return out;
}

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function newer(a, b) {
  const pa = String(a).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return false;
}

export function verifyFeed(feed, publicKeyPem) {
  if (!feed || typeof feed.payload !== 'string' || typeof feed.sig !== 'string') throw new Error('feed is not a signed Crosstalk feed');
  const ok = crypto.verify(null, Buffer.from(feed.payload, 'utf8'), crypto.createPublicKey(publicKeyPem), Buffer.from(feed.sig, 'base64'));
  if (!ok) throw new Error('feed signature does not match update-public.pem: refusing it');
  const m = JSON.parse(feed.payload);
  if (m.name !== 'crosstalk' || !m.version || !m.url || !/^[a-f0-9]{64}$/.test(m.sha256 ?? '')) throw new Error('feed manifest is incomplete');
  return m;
}

export function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, ...opts });
    let out = '';
    p.stdout?.on('data', (d) => (out += d));
    p.stderr?.on('data', (d) => (out += d));
    const timer = opts.timeoutMs ? setTimeout(() => p.kill(), opts.timeoutMs) : null;
    p.on('error', reject);
    p.on('close', (code) => {
      clearTimeout(timer);
      code === 0 ? resolve(out) : reject(new Error(`${path.basename(cmd)} exited with ${code}: ${out.trim().slice(-400)}`));
    });
  });
}

const isUrl = (s) => /^https?:\/\//i.test(s);
const fromFileUrl = (s) => (s.startsWith('file://') ? decodeURIComponent(new URL(s).pathname).replace(/^\/([A-Za-z]:)/, '$1') : s);

export class Updater extends EventEmitter {
  constructor({ root, dataDir, defaultFeed = '', log = console }) {
    super();
    this.root = root;
    this.dir = path.join(dataDir, 'update');
    this.backups = path.join(dataDir, 'backups');
    this.settingsFile = path.join(dataDir, 'update-settings.json');
    this.log = log;
    this.settings = { feedUrl: defaultFeed, autoCheck: true, autoInstall: false, intervalHours: 6, lastCheck: 0 };
    try {
      Object.assign(this.settings, JSON.parse(fs.readFileSync(this.settingsFile, 'utf8')));
    } catch {
      /* first run */
    }
    if (!this.settings.feedUrl && defaultFeed) this.settings.feedUrl = defaultFeed;
    this.state = { status: 'idle', latest: null, error: '', progress: 0, lastInstall: this.#readJson(path.join(this.dir, 'last-install.json')) };
  }

  #readJson(f) {
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      return null;
    }
  }

  current() {
    return JSON.parse(fs.readFileSync(path.join(this.root, 'package.json'), 'utf8')).version;
  }

  publicKey() {
    const f = path.join(this.root, 'update-public.pem');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
  }

  info() {
    return { ...this.state, current: this.current(), settings: { ...this.settings }, keyInstalled: Boolean(this.publicKey()) };
  }

  #set(patch) {
    Object.assign(this.state, patch);
    this.emit('state', this.info());
  }

  saveSettings(patch = {}) {
    const s = this.settings;
    if (patch.feedUrl !== undefined) s.feedUrl = String(patch.feedUrl).trim();
    if (patch.autoCheck !== undefined) s.autoCheck = Boolean(patch.autoCheck);
    if (patch.autoInstall !== undefined) s.autoInstall = Boolean(patch.autoInstall);
    if (patch.intervalHours !== undefined) s.intervalHours = Math.min(Math.max(Number(patch.intervalHours) || 6, 1), 168);
    fs.mkdirSync(path.dirname(this.settingsFile), { recursive: true });
    fs.writeFileSync(this.settingsFile, JSON.stringify(s, null, 2));
    this.emit('state', this.info());
    return this.info();
  }

  async #read(location, binary) {
    if (isUrl(location)) {
      const signal = AbortSignal.timeout(binary ? 10 * 60_000 : 20_000);
      // GitHub release files go through the API with a token when there is one, so private repositories work too.
      const gh = parseReleaseUrl(location) && githubToken('update');
      let res;
      if (gh?.token) {
        try {
          res = await fetchReleaseAsset(location, gh.token, signal);
        } catch (e) {
          if (e.status === 401) forgetGitToken();
          throw new Error(`${e.message}${e.status === 404 ? ' (no access: the token needs read access to that repository)' : ''}`);
        }
      } else res = await fetch(location, { redirect: 'follow', signal, headers: { 'user-agent': 'crosstalk-updater' } });
      if (!res.ok) {
        const hint = res.status === 404 && parseReleaseUrl(location) ? ' (a private repository needs CROSSTALK_UPDATE_TOKEN in .env, or a GitHub sign-in in Git on this PC)' : '';
        throw new Error(`${res.status} ${res.statusText} for ${location}${hint}`);
      }
      if (!binary) return res.text();
      const total = Number(res.headers.get('content-length')) || 0;
      const chunks = [];
      let got = 0;
      for await (const c of res.body) {
        chunks.push(c);
        got += c.length;
        // Only emit when the whole-number percent moves forward (no per-chunk event spam, never goes backwards).
        const pct = total ? Math.min(99, Math.floor((got / total) * 100)) : 0;
        if (pct > (this.state.progress || 0)) this.#set({ progress: pct });
      }
      return Buffer.concat(chunks);
    }
    const f = fromFileUrl(location);
    return binary ? fs.readFileSync(f) : fs.readFileSync(f, 'utf8');
  }

  #resolve(url) {
    const feed = this.settings.feedUrl;
    if (isUrl(url)) return url;
    if (isUrl(feed)) return new URL(url, feed).toString();
    return path.resolve(path.dirname(fromFileUrl(feed)), url);
  }

  async check() {
    if (!this.settings.feedUrl) throw new Error('No update feed set. Add one in Admin → Updates (or CROSSTALK_UPDATE_URL in .env).');
    const key = this.publicKey();
    if (!key) throw new Error('update-public.pem is missing, so updates cannot be verified. Run `node tools/publish.js --init-key` on the publishing machine.');
    // A check during a download would reset status/progress mid-stream; leave the download alone.
    if (this.downloading) return this.info();
    this.#set({ status: 'checking', error: '' });
    try {
      const manifest = verifyFeed(JSON.parse(await this.#read(this.settings.feedUrl)), key);
      this.settings.lastCheck = Date.now();
      this.saveSettings();
      const available = newer(manifest.version, this.current());
      const staged = available && this.#readJson(path.join(this.dir, 'staged.json'));
      this.#set({
        status: available ? (staged?.version === manifest.version ? 'ready' : 'available') : 'uptodate',
        latest: manifest,
        progress: 0,
      });
      return this.info();
    } catch (e) {
      this.#set({ status: 'error', error: e.message });
      throw e;
    }
  }

  // Downloads, verifies and unpacks the release into data/update/staged.
  // Single-flight: a second call (button double-click, Install while downloading, the auto-update tick)
  // joins the running download instead of starting a parallel one that fights over `progress`.
  download() {
    if (!this.downloading) this.downloading = this.#download().finally(() => (this.downloading = null));
    return this.downloading;
  }

  async #download() {
    if (!this.state.latest || this.state.status === 'uptodate') await this.check();
    const m = this.state.latest;
    if (!newer(m.version, this.current())) throw new Error(`Already on ${this.current()}`);
    this.#set({ status: 'downloading', progress: 0, error: '' });
    try {
      const buf = await this.#read(this.#resolve(m.url), true);
      if (sha256(buf) !== m.sha256) throw new Error('downloaded archive does not match the signed SHA-256: refusing it');
      fs.mkdirSync(this.dir, { recursive: true });
      const archive = path.join(this.dir, `crosstalk-${m.version}.tar.gz`);
      fs.writeFileSync(archive, buf);
      const staged = path.join(this.dir, 'staged');
      fs.rmSync(staged, { recursive: true, force: true });
      fs.mkdirSync(staged, { recursive: true });
      await run(TAR, ['-xzf', archive, '-C', staged], { timeoutMs: 120_000 });
      const pkg = JSON.parse(fs.readFileSync(path.join(staged, 'package.json'), 'utf8'));
      if (pkg.version !== m.version) throw new Error(`archive says version ${pkg.version}, feed says ${m.version}`);
      fs.writeFileSync(path.join(this.dir, 'staged.json'), JSON.stringify({ version: m.version, notes: m.notes ?? '', at: Date.now() }));
      fs.rmSync(archive, { force: true });
      this.#set({ status: 'ready', progress: 100 });
      return this.info();
    } catch (e) {
      this.#set({ status: 'error', error: e.message });
      throw e;
    }
  }

  // Copies the staged release over the install (after backing up the files it replaces).
  // Returns { exeChanged } so the caller can pick the right restart.
  async install() {
    const stagedInfo = this.#readJson(path.join(this.dir, 'staged.json'));
    if (!stagedInfo || !newer(stagedInfo.version, this.current())) await this.download();
    const staged = path.join(this.dir, 'staged');
    const from = this.current();
    const to = JSON.parse(fs.readFileSync(path.join(staged, 'package.json'), 'utf8')).version;
    this.#set({ status: 'installing', error: '' });
    try {
      const files = bundleFiles(staged);
      const backup = path.join(this.backups, `pre-update-${from}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      for (const rel of bundleFiles(this.root)) {
        const dst = path.join(backup, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(path.join(this.root, rel), dst);
      }
      const oldDeps = JSON.stringify(JSON.parse(fs.readFileSync(path.join(this.root, 'package.json'), 'utf8')).dependencies ?? {});
      let exeChanged = false;
      for (const rel of files) {
        const src = path.join(staged, rel);
        if (rel === EXE) {
          const cur = path.join(this.root, EXE);
          if (!fs.existsSync(cur) || sha256(fs.readFileSync(cur)) !== sha256(fs.readFileSync(src))) {
            fs.copyFileSync(src, cur + '.new'); // the running tray app swaps it in when it restarts
            exeChanged = true;
          }
          continue;
        }
        const dst = path.join(this.root, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
      const newDeps = JSON.stringify(JSON.parse(fs.readFileSync(path.join(this.root, 'package.json'), 'utf8')).dependencies ?? {});
      if (oldDeps !== newDeps) {
        this.log.log('[update] dependencies changed: running npm install');
        await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: this.root, shell: process.platform === 'win32', timeoutMs: 5 * 60_000 });
      }
      const record = { from, to, at: Date.now(), backup, exeChanged };
      fs.writeFileSync(path.join(this.dir, 'last-install.json'), JSON.stringify(record, null, 2));
      fs.rmSync(path.join(this.dir, 'staged.json'), { force: true });
      fs.rmSync(staged, { recursive: true, force: true });
      this.log.log(`[update] installed ${to} (was ${from}); backup in ${backup}`);
      this.#set({ status: 'installed', lastInstall: record });
      return record;
    } catch (e) {
      this.#set({ status: 'error', error: e.message });
      throw e;
    }
  }

  // Puts back the files saved before the last update.
  rollback() {
    const last = this.#readJson(path.join(this.dir, 'last-install.json'));
    if (!last?.backup || !fs.existsSync(last.backup)) throw new Error('No update backup to roll back to');
    for (const rel of bundleFiles(last.backup)) {
      if (rel === EXE) continue; // the old exe is kept as Crosstalk.exe.old by the tray app
      const dst = path.join(this.root, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(last.backup, rel), dst);
    }
    fs.rmSync(path.join(this.dir, 'last-install.json'), { force: true });
    this.log.log(`[update] rolled back to ${last.from}`);
    this.#set({ status: 'idle', lastInstall: null, latest: null });
    return { version: last.from };
  }

  // Periodic checks. onReady(info) is called when an update is staged and autoInstall is on.
  start(onReady) {
    const tick = async () => {
      const s = this.settings;
      if (!s.autoCheck || !s.feedUrl || !this.publicKey()) return;
      if (Date.now() - (s.lastCheck || 0) < s.intervalHours * 3600_000 && this.state.status !== 'idle') return;
      try {
        await this.check();
        if (s.autoInstall && (this.state.status === 'available' || this.state.status === 'ready')) {
          if (this.state.status === 'available') await this.download();
          onReady?.(this.info());
        }
      } catch (e) {
        this.log.warn(`[update] ${e.message}`);
      }
    };
    setTimeout(tick, 20_000).unref();
    setInterval(tick, 15 * 60_000).unref();
  }
}
