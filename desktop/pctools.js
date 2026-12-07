// PC tools: shares connectors (MCP servers) on this PC, such as Blender, Roblox Studio and Astralis, with
// YOUR OWN Claude Code agents on the Crosstalk server (Settings → AI agents there). The server never runs
// anything on this PC by itself: this app keeps a link open (long-poll over https, logged in as you),
// receives tool calls meant for your agents, runs them here and sends back the results.
//
// - Off until you turn it on (tray → PC tools). You pick which connectors are shared; only those run.
// - Turning it off, or quitting the app, ends the link at once; the server then shows your PC as offline.
// - Where connectors come from: Claude Code (~/.claude.json and Crosstalk's own Settings → Connectors on a
//   full install), Claude Desktop's config, and Claude Desktop extensions (Blender is one).
//
// lib/pclink.js is the server side.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const mnemos = require('./mnemos.js');

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/;
const SKIP = new Set(['crosstalk']); // the hub itself
const POLL_TIMEOUT_MS = 40_000;
const REHELLO_MS = 10 * 60_000;
const RETRY_FAILED_MS = 2 * 60_000;
// attach_picture { path }: your agent can post an image file from this PC in the chat (only while sharing,
// only for your own turns; the server refuses it for people you share an agent with).
const PIC_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const PIC_BYTES = 10 * 1024 * 1024;

// Reads one image file for attach_picture. Only PNG, JPG, GIF and WebP files whose bytes match, up to 10 MB.
function readPicture(file) {
  const p = path.resolve(String(file ?? '').replace(/^~(?=[\\/]|$)/, os.homedir()));
  const mime = PIC_MIME[path.extname(p).toLowerCase()];
  if (!mime) throw new Error('Only PNG, JPG, GIF or WebP files can be posted');
  const st = fs.statSync(p, { throwIfNoEntry: false });
  if (!st?.isFile()) throw new Error(`No file at ${p}`);
  if (st.size > PIC_BYTES) throw new Error('That picture is over 10 MB');
  const buf = fs.readFileSync(p);
  const real =
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'image/png'
    : buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg'
    : buf.subarray(0, 4).toString('latin1') === 'GIF8' ? 'image/gif'
    : buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp'
    : null;
  if (!real) throw new Error('That file is not a PNG, JPG, GIF or WebP image');
  return { content: [{ type: 'image', data: buf.toString('base64'), mimeType: real }] };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Hides token-looking parts of a command line or URL for display.
function mask(s) {
  return String(s)
    .replace(/([?&](?:key|token|auth|access_token|api_key)=)[^&\s]+/gi, '$1••••')
    .replace(/(Authorization:)\S+/gi, '$1••••')
    .replace(/\b(?:sk|ghp|github_pat|ast|xox[abp])[-_][A-Za-z0-9_-]{8,}/g, '••••')
    .replace(/[A-Za-z0-9_-]{32,}/g, '••••');
}

// Folders where the Claude desktop app keeps its data (standard, and per-profile copies).
function claudeDesktopDirs() {
  const out = [];
  if (process.env.APPDATA) out.push(path.join(process.env.APPDATA, 'Claude'));
  const local = path.join(process.env.LOCALAPPDATA || '', 'Claude-Data');
  try {
    for (const d of fs.readdirSync(local)) if (fs.statSync(path.join(local, d)).isDirectory()) out.push(path.join(local, d));
  } catch {
    /* none */
  }
  return out.filter((d) => fs.existsSync(d));
}

// The uv that the Claude desktop app ships (for Python extensions such as Blender), else uv on PATH.
function findUv(dirs) {
  for (const d of dirs) {
    try {
      for (const v of fs.readdirSync(path.join(d, 'uv-runtime')).sort().reverse()) {
        const exe = path.join(d, 'uv-runtime', v, process.platform === 'win32' ? 'uv.exe' : 'uv');
        if (fs.existsSync(exe)) return exe;
      }
    } catch {
      /* none here */
    }
  }
  return 'uv';
}

// A Claude Desktop extension's server as an MCP definition (or null).
function extensionDef(dir, manifest, settings, uv) {
  const srv = manifest?.server;
  const mc = srv?.mcp_config;
  if (!mc?.command) return null;
  const user = settings?.userConfig ?? {};
  const sub = (s) =>
    String(s)
      .split('${__dirname}')
      .join(dir)
      .replace(/\$\{user_config\.([A-Za-z0-9_]+)\}/g, (_, k) => (user[k] == null ? '' : Array.isArray(user[k]) ? user[k].join(',') : String(user[k])));
  let command = sub(mc.command);
  let args = (mc.args ?? []).map(sub);
  if (srv.type === 'uv') {
    // Claude Desktop runs uv extensions inside their own folder.
    command = uv;
    args = args[0] === 'run' ? ['run', '--directory', dir, ...args.slice(1)] : ['--directory', dir, ...args];
  }
  const env = {};
  for (const [k, v] of Object.entries(mc.env ?? {})) env[k] = sub(v);
  return { type: 'stdio', command, args, ...(Object.keys(env).length ? { env } : {}) };
}

class PcTools {
  // opts: { server, userData, session (the logged-in Electron session), version, localDataDir, onUpdate }
  constructor(opts) {
    this.server = opts.server;
    this.session = opts.session;
    this.version = opts.version || '';
    this.localDataDir = opts.localDataDir;
    this.onUpdate = opts.onUpdate || (() => {});
    this.file = path.join(opts.userData, 'pctools.json');
    const s = readJson(this.file) ?? {};
    this.settings = {
      share: s.share === true,
      connectors: Array.isArray(s.connectors) ? s.connectors.filter((n) => NAME_RE.test(n)) : [],
      device: /^[A-Za-z0-9_-]{8,64}$/.test(s.device ?? '') ? s.device : crypto.randomBytes(12).toString('hex'),
      // Mnemos: answers for your Mnemos agents on the server, on your Mnemos plan (see mnemos.js).
      mnemos: s.mnemos === true,
      mnemosDir: typeof s.mnemosDir === 'string' ? s.mnemosDir : '',
      mnemosWrite: s.mnemosWrite === true,
    };
    this.#save();
    this.state = 'off';
    this.error = '';
    this.you = '';
    this.tools = new Map(); // connector → { tools, error }
    this.log = [];
    this.gen = 0;
    this.running = new Map(); // call id → AbortController
    this.mn = { installed: mnemos.installed(), signedIn: false, account: '', plan: '', checked: false, signingIn: false, error: '' };
  }

  // ---------- Mnemos ----------

  async mnemosCheck() {
    try {
      Object.assign(this.mn, await mnemos.status(), { checked: true, error: '' });
    } catch (e) {
      this.mn.error = e.message;
    }
    this.onUpdate();
    return this.mn;
  }

  async setMnemos(patch = {}) {
    if (typeof patch.on === 'boolean') this.settings.mnemos = patch.on;
    if (typeof patch.write === 'boolean') this.settings.mnemosWrite = patch.write;
    if (typeof patch.dir === 'string') this.settings.mnemosDir = patch.dir;
    this.#save();
    if (this.settings.share) this.start(); // tells the server again
    else this.onUpdate();
  }

  // openUrl: opens the full sign-in address in the browser.
  async mnemosSignIn(openUrl) {
    if (this.mn.signingIn) return this.mn;
    this.mn.signingIn = true;
    this.mn.error = '';
    this.onUpdate();
    try {
      Object.assign(this.mn, await mnemos.signIn(openUrl), { checked: true });
    } catch (e) {
      this.mn.error = e.message;
    } finally {
      this.mn.signingIn = false;
    }
    if (this.settings.share) this.start();
    else this.onUpdate();
    return this.mn;
  }

  #save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.settings, null, 1));
    } catch {
      /* not fatal */
    }
  }

  async #modules() {
    if (!this.mods) {
      const dir = path.join(__dirname, 'shared');
      const [c, g] = await Promise.all([import(pathToFileURL(path.join(dir, 'connectors.mjs')).href), import(pathToFileURL(path.join(dir, 'gateway.mjs')).href)]);
      this.mods = { Connectors: c.Connectors, Gateway: g.Gateway };
    }
    return this.mods;
  }

  // Every connector found on this PC: name → { def, source }.
  async #discover() {
    const out = new Map();
    const add = (name, def, source) => {
      if (!NAME_RE.test(name) || SKIP.has(name.toLowerCase()) || !def || (!def.command && !def.url)) return;
      if ([...out.keys()].some((k) => k.toLowerCase() === name.toLowerCase())) return;
      out.set(name, { def, source });
    };
    // Claude Code, plus Settings → Connectors of a full Crosstalk install on this PC.
    try {
      const { Connectors } = await this.#modules();
      const c = new Connectors(this.localDataDir);
      for (const x of c.list()) add(x.name, c.definition(x.name), x.source);
    } catch (e) {
      console.warn('[pctools] Claude Code connectors:', e.message);
    }
    const dirs = claudeDesktopDirs();
    for (const d of dirs) {
      const cfg = readJson(path.join(d, 'claude_desktop_config.json'));
      for (const [name, def] of Object.entries(cfg?.mcpServers ?? {})) add(name, def, 'Claude Desktop');
    }
    const uv = findUv(dirs);
    for (const d of dirs) {
      const extRoot = path.join(d, 'Claude Extensions');
      let list = [];
      try {
        list = fs.readdirSync(extRoot);
      } catch {
        continue;
      }
      for (const id of list) {
        const dir = path.join(extRoot, id);
        const manifest = readJson(path.join(dir, 'manifest.json'));
        if (!manifest) continue;
        const settings = readJson(path.join(d, 'Claude Extensions Settings', id + '.json'));
        if (settings && settings.isEnabled === false) continue;
        const name = String(manifest.name ?? id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
        add(name, extensionDef(dir, manifest, settings, uv), 'Claude Desktop extension');
      }
    }
    this.found = out;
    return out;
  }

  // What the PC tools window shows.
  async view(refresh = false) {
    if (refresh || !this.found) await this.#discover();
    const shared = new Set(this.settings.connectors);
    return {
      server: this.server,
      share: this.settings.share,
      state: this.state,
      error: this.error,
      you: this.you,
      pc: os.hostname(),
      connectors: [...this.found.entries()].map(([name, { def, source }]) => ({
        name,
        source,
        target: mask(def.url ? def.url : [def.command, ...(def.args ?? [])].join(' ')),
        shared: shared.has(name),
        tools: this.tools.get(name)?.tools?.length ?? null,
        error: this.tools.get(name)?.error ?? '',
      })),
      log: this.log.slice(-40).reverse(),
      mnemos: { ...this.mn, on: this.settings.mnemos, dir: this.settings.mnemosDir || os.homedir(), write: this.settings.mnemosWrite },
    };
  }

  #set(state, error = '') {
    this.state = state;
    this.error = error;
    this.onUpdate();
  }

  async setShare(on) {
    this.settings.share = Boolean(on);
    this.#save();
    if (this.settings.share) this.start();
    else await this.stop();
  }

  async setConnectors(names) {
    if (!this.found) await this.#discover();
    this.settings.connectors = [...new Set((Array.isArray(names) ? names : []).map(String))].filter((n) => this.found.has(n));
    this.#save();
    // Connectors no longer shared stop right away.
    if (this.gateway) for (const n of [...this.gateway.clients.keys()]) if (!this.settings.connectors.includes(n)) this.gateway.clients.get(n)?.client.close(), this.gateway.clients.delete(n);
    if (this.settings.share) this.start(); // says hello again with the new list
    else this.onUpdate();
  }

  // ---------- the link ----------

  start() {
    const gen = ++this.gen;
    this.abort?.abort();
    this.#loop(gen).catch((e) => this.#set('error', e.message));
  }

  async stop() {
    ++this.gen;
    this.abort?.abort();
    for (const c of this.running.values()) c.abort();
    this.running.clear();
    this.gateway?.close();
    this.gateway = null;
    this.tools.clear();
    if (this.helloed) {
      this.helloed = false;
      await this.#api('POST', '/api/pc/bye', { device: this.settings.device }, 5000).catch(() => {});
    }
    this.#set('off');
  }

  async #cookie() {
    const list = await this.session.cookies.get({ url: this.server + '/' });
    return list.map((c) => `${c.name}=${c.value}`).join('; ');
  }

  async #api(method, p, body, timeoutMs = 30_000, signal) {
    const cookie = await this.#cookie();
    if (!cookie) return { status: 401, data: {} };
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const res = await fetch(this.server + p, {
      method,
      headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), 'user-agent': `CrosstalkDesktop/${this.version}` },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
      signal: sig,
    });
    let data = {};
    try {
      data = JSON.parse(await res.text());
    } catch {
      /* not JSON */
    }
    return { status: res.status, data };
  }

  async #gateway() {
    if (!this.gateway) {
      const { Gateway } = await this.#modules();
      // Only shared connectors can ever start, whatever the server asks for.
      this.gateway = new Gateway({ definition: (n) => (this.settings.connectors.includes(n) ? this.found?.get(n)?.def ?? null : null) }, this.version);
    }
    return this.gateway;
  }

  // Starts each shared connector to learn its tools, then tells the server.
  async #hello(gen) {
    await this.#discover();
    const gw = await this.#gateway();
    const connectors = [];
    for (const name of this.settings.connectors) {
      if (!this.found.has(name)) continue;
      try {
        const tools = await Promise.race([gw.tools(name), new Promise((_, rej) => setTimeout(() => rej(new Error('did not start within 90 s')), 90_000))]);
        this.tools.set(name, { tools, error: '' });
        connectors.push({ name, tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
      } catch (e) {
        this.tools.set(name, { tools: [], error: e.message });
        connectors.push({ name, tools: [], error: e.message });
      }
      if (gen !== this.gen) return false;
      this.onUpdate();
    }
    let mn;
    if (this.settings.mnemos && this.mn.installed) {
      await this.mnemosCheck();
      mn = { signedIn: Boolean(this.mn.signedIn), account: this.mn.account };
    }
    const r = await this.#api('POST', '/api/pc/hello', { device: this.settings.device, name: os.hostname(), connectors, files: true, ...(mn ? { mnemos: mn } : {}) });
    if (r.status === 401) return null;
    if (r.status !== 200) throw new Error(r.data?.error || `HTTP ${r.status}`);
    this.you = r.data.you || '';
    this.helloed = true;
    this.helloAt = Date.now();
    this.anyFailed = connectors.some((c) => c.error);
    return true;
  }

  async #loop(gen) {
    let backoff = 2000;
    this.helloed = false;
    this.#set('connecting');
    while (gen === this.gen && this.settings.share) {
      try {
        if (!this.settings.connectors.length && !(this.settings.mnemos && this.mn.installed)) {
          this.#set('idle', 'Pick at least one connector (or Mnemos) to share.');
          return;
        }
        const stale = Date.now() - (this.helloAt ?? 0) > (this.anyFailed ? RETRY_FAILED_MS : REHELLO_MS);
        if (!this.helloed || stale) {
          const h = await this.#hello(gen);
          if (gen !== this.gen) return;
          if (h === null) {
            this.#set('signed-out', 'Log in to Crosstalk in the app window first.');
            await sleep(15_000);
            continue;
          }
          this.#set('online');
        }
        this.abort = new AbortController();
        const r = await this.#api('GET', `/api/pc/poll?device=${encodeURIComponent(this.settings.device)}`, undefined, POLL_TIMEOUT_MS, this.abort.signal);
        if (gen !== this.gen) return;
        if (r.status === 409) {
          this.helloed = false; // the server restarted or forgot this PC
          continue;
        }
        if (r.status === 401) {
          this.helloed = false;
          this.#set('signed-out', 'Log in to Crosstalk in the app window first.');
          await sleep(15_000);
          continue;
        }
        if (r.status !== 200) throw new Error(r.data?.error || `HTTP ${r.status}`);
        if (this.state !== 'online') this.#set('online');
        backoff = 2000;
        for (const call of r.data.calls ?? []) this.#run(call, gen);
      } catch (e) {
        if (gen !== this.gen) return;
        if (e.name === 'TimeoutError') continue; // a long poll that the proxy cut short
        this.helloed = false;
        this.#set('unreachable', `Can't reach ${new URL(this.server).host}: ${e.cause?.code || e.message}. Retrying…`);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  async #run(call, gen) {
    const isMnemos = call.kind === 'mnemos';
    const isFile = call.kind === 'file';
    const entry = { at: Date.now(), bot: String(call.bot ?? ''), connector: isMnemos ? 'Mnemos' : isFile ? 'Picture' : String(call.connector ?? ''), tool: isMnemos ? (call.readOnly ? 'answer (read-only)' : 'answer') : isFile ? path.basename(String(call.path ?? '')) : String(call.tool ?? ''), status: 'running' };
    this.log.push(entry);
    if (this.log.length > 200) this.log.splice(0, this.log.length - 200);
    this.onUpdate();
    const ac = new AbortController();
    this.running.set(call.id, ac);
    let body;
    try {
      let result;
      if (isMnemos) {
        if (!this.settings.mnemos) throw new Error('Mnemos is turned off on this PC (Crosstalk Desktop → PC tools…)');
        const text = await mnemos.answer(String(call.prompt ?? ''), { cwd: this.settings.mnemosDir, write: this.settings.mnemosWrite, readOnly: call.readOnly !== false, signal: ac.signal });
        result = { content: [{ type: 'text', text }] };
      } else if (isFile) {
        result = readPicture(call.path);
      } else {
        if (!this.settings.connectors.includes(entry.connector)) throw new Error(`${entry.connector} is not shared on this PC`);
        const gw = await this.#gateway();
        result = await gw.call(entry.connector, entry.tool, call.args ?? {}, ac.signal);
      }
      body = { device: this.settings.device, id: call.id, result };
      entry.status = result?.isError ? 'error' : 'ok';
    } catch (e) {
      body = { device: this.settings.device, id: call.id, error: e.message };
      entry.status = 'error';
      entry.error = e.message;
    } finally {
      this.running.delete(call.id);
    }
    entry.ms = Date.now() - entry.at;
    this.onUpdate();
    if (gen !== this.gen) return;
    await this.#api('POST', '/api/pc/result', body, 120_000).catch(() => {});
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { PcTools, extensionDef, mask };
