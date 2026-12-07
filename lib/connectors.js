// Connectors (MCP servers) for the bots that run through a CLI: Claude Code and Codex.
//
// Where they come from:
//   - Claude Code's own config (~/.claude.json): user-level servers first, then project-level ones.
//     Nothing is copied: the definition (and any secret in it) is read at call time.
//   - Ones added in Crosstalk (Settings → Connectors), kept in data/connectors.json.
// Which bot gets which connectors is also kept in data/connectors.json. A bot with none keeps
// running with no tools at all, as before.
//
// Secrets never go on a command line: Claude Code gets a temporary --mcp-config file (deleted after
// the call), and Codex gets the server through -c with its env values passed in the child's
// environment (env_vars / env_http_headers).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/;
const SKIP = new Set(['crosstalk']); // the hub itself: bots already talk here

const KNOWN = {
  astralis: 'Astralis notes and memories (read and write)',
  roblox_studio: 'Roblox Studio: read and change the open place',
  obsidian: 'Obsidian vault',
};

function hint(name) {
  return KNOWN[name.toLowerCase()] ?? '';
}

// Hides token-looking parts of a command line or URL for display.
function mask(s) {
  return String(s)
    .replace(/([?&](?:key|token|auth|access_token|api_key)=)[^&\s]+/gi, '$1••••')
    .replace(/\b(?:sk|ghp|github_pat|ast|xox[abp])[-_][A-Za-z0-9_-]{8,}/g, '••••')
    .replace(/[A-Za-z0-9_-]{32,}/g, '••••');
}

const tomlStr = (s) => JSON.stringify(String(s));
const tomlKey = (k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
const toml = (v) => {
  if (Array.isArray(v)) return `[${v.map(toml).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.entries(v).map(([k, x]) => `${tomlKey(k)}=${toml(x)}`).join(',')}}`;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return tomlStr(v);
};

// Expands ${VAR} and ${VAR:-default} like Claude Code does in its MCP config.
function expand(s, env) {
  return String(s).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, k, d) => env[k] ?? process.env[k] ?? d ?? '');
}

export class Connectors {
  constructor(dataDir, { claudeConfig } = {}) {
    this.file = path.join(dataDir, 'connectors.json');
    this.claudeConfig = claudeConfig || process.env.CROSSTALK_CLAUDE_CONFIG || path.join(os.homedir(), '.claude.json');
    this.state = { bots: {}, custom: {} };
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.state = { bots: s.bots ?? {}, custom: s.custom ?? {} };
    } catch {
      /* first run */
    }
  }

  #save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  // name → { def, source }
  #all() {
    const out = new Map();
    let j = null;
    try {
      j = JSON.parse(fs.readFileSync(this.claudeConfig, 'utf8'));
    } catch {
      /* no Claude Code config */
    }
    const add = (servers, source) => {
      for (const [name, def] of Object.entries(servers ?? {})) {
        if (!NAME_RE.test(name) || SKIP.has(name.toLowerCase()) || out.has(name) || !def || typeof def !== 'object') continue;
        if (!def.command && !def.url) continue;
        out.set(name, { def, source });
      }
    };
    for (const [name, def] of Object.entries(this.state.custom)) out.set(name, { def, source: 'Added in Crosstalk', custom: true });
    if (j) {
      add(j.mcpServers, 'Claude Code (user)');
      const home = path.resolve(os.homedir()).toLowerCase();
      for (const [dir, p] of Object.entries(j.projects ?? {})) {
        const where = path.resolve(dir).toLowerCase() === home ? 'home folder' : `${path.basename(dir) || dir} folder`;
        add(p?.mcpServers, `Claude Code (${where})`);
      }
    }
    return out;
  }

  list() {
    const all = this.#all();
    return [...all.entries()].map(([name, { def, source, custom }]) => ({
      name,
      source,
      custom: Boolean(custom),
      hint: hint(name),
      kind: def.url ? 'url' : 'command',
      target: mask(def.url ? def.url : [def.command, ...(def.args ?? [])].join(' ')),
      bots: Object.entries(this.state.bots)
        .filter(([, names]) => names.includes(name))
        .map(([b]) => b),
    }));
  }

  info() {
    return { connectors: this.list(), bots: this.state.bots };
  }

  // A connector's definition (with its keys), for the hub's own MCP client.
  definition(name) {
    return this.#all().get(name)?.def ?? null;
  }

  // The connectors a bot or agent has that still exist.
  forBot(bot) {
    const all = this.#all();
    return (this.state.bots[bot] ?? []).filter((n) => all.has(n));
  }

  setBot(bot, names) {
    const all = this.#all();
    const keep = [...new Set((Array.isArray(names) ? names : []).map(String))].filter((n) => all.has(n));
    if (keep.length) this.state.bots[bot] = keep;
    else delete this.state.bots[bot];
    this.#save();
    return keep;
  }

  addCustom({ name, command, url, env } = {}) {
    name = String(name ?? '').trim();
    if (!NAME_RE.test(name)) throw new Error('Name: letters, numbers, - and _ only (up to 40)');
    if (SKIP.has(name.toLowerCase())) throw new Error('That name is reserved');
    const e = {};
    for (const line of String(env ?? '').split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) e[m[1]] = m[2];
    }
    let def;
    if (String(url ?? '').trim()) {
      const u = String(url).trim();
      if (!/^https?:\/\//i.test(u)) throw new Error('The URL must start with http:// or https://');
      def = { type: 'http', url: u };
      const auth = e.AUTHORIZATION ?? e.Authorization;
      if (auth) def.headers = { Authorization: auth };
    } else {
      const parts = splitCommand(String(command ?? '').trim());
      if (!parts.length) throw new Error('Give a command to run, or a URL');
      def = { type: 'stdio', command: parts[0], args: parts.slice(1) };
      if (Object.keys(e).length) def.env = e;
    }
    this.state.custom[name] = def;
    this.#save();
    return name;
  }

  removeCustom(name) {
    if (!this.state.custom[name]) throw new Error(`${name} was not added in Crosstalk`);
    delete this.state.custom[name];
    for (const b of Object.keys(this.state.bots)) {
      this.state.bots[b] = this.state.bots[b].filter((n) => n !== name);
      if (!this.state.bots[b].length) delete this.state.bots[b];
    }
    this.#save();
  }

  // Claude Code: a temporary --mcp-config file. Returns { file, allow } or null; delete file after.
  claudeCode(bot) {
    const names = this.forBot(bot);
    if (!names.length) return null;
    const all = this.#all();
    const servers = Object.fromEntries(names.map((n) => [n, all.get(n).def]));
    const file = path.join(os.tmpdir(), `crosstalk-mcp-${crypto.randomBytes(6).toString('hex')}.json`);
    fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
    return { file, names, allow: names.map((n) => 'mcp__' + n).join(',') };
  }

  // Codex: -c overrides that switch off the servers in its own config.toml and add ours as ct_<name>,
  // plus env values for the child process. Always returns args (so a bot with no connectors has none).
  codex(bot, codexHome) {
    const args = [];
    const env = {};
    const home = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    let cfg = '';
    try {
      cfg = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    } catch {
      /* no config */
    }
    const own = new Set();
    for (const m of cfg.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\]\s*$/gm)) own.add(m[1] ?? m[2]);
    for (const n of own) args.push('-c', `mcp_servers.${tomlKey(n)}.enabled=false`);
    const names = this.forBot(bot);
    const all = this.#all();
    let k = 0;
    for (const n of names) {
      const def = all.get(n).def;
      const id = 'ct_' + n.replace(/[^A-Za-z0-9_]/g, '_');
      // default_tools_approval_mode: codex exec can't ask anyone, so an unapproved tool call is just cancelled.
      const t = { startup_timeout_sec: 60, tool_timeout_sec: 300, default_tools_approval_mode: 'approve' };
      if (def.url) {
        t.url = expand(def.url, {});
        const hdr = {};
        for (const [h, v] of Object.entries(def.headers ?? {})) {
          const var_ = `CT_MCP_H${k++}`;
          env[var_] = expand(v, def.env ?? {});
          hdr[h] = var_;
        }
        if (Object.keys(hdr).length) t.env_http_headers = hdr;
      } else {
        let cmd = expand(def.command, def.env ?? {});
        let a = (def.args ?? []).map(String); // left as-is: tools like mcp-remote expand ${VAR} themselves
        // Codex starts the program directly; npx, npm etc. are .cmd scripts on Windows.
        if (process.platform === 'win32' && !/\.(exe|com)$/i.test(cmd) && !/[\\/]/.test(cmd) && cmd.toLowerCase() !== 'cmd') {
          a = ['/c', cmd, ...a];
          cmd = 'cmd.exe';
        }
        t.command = cmd;
        t.args = a;
        const keys = Object.keys(def.env ?? {}).filter((x) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(x));
        for (const x of keys) env[x] = expand(def.env[x], {});
        if (keys.length) t.env_vars = keys;
      }
      args.push('-c', `mcp_servers.${id}=${toml(t)}`);
    }
    return { args, env, names, ids: names.map((n) => 'ct_' + n.replace(/[^A-Za-z0-9_]/g, '_')) };
  }
}

// "npx -y thing --flag "a b"" → ['npx','-y','thing','--flag','a b']
function splitCommand(s) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export { hint as connectorHint };
