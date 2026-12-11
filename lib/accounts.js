// Several sign-ins per AI, so the bots get the usage of every account:
//   codex  - ChatGPT sign-ins for the Codex bots (each a CODEX_HOME folder with its own `codex login`)
//   claude - Claude subscription sign-ins for the Claude Code bots (each a CLAUDE_CONFIG_DIR folder)
// The hub picks an account per call (balance: the one used least today; fill: in order), and when one
// hits its usage limit it moves on to the next and leaves that one alone until the reset time (or an hour).
// Accounts with an `owner` belong to one person on a hub with accounts: only that person's own bots use
// them and only they see them. Only folder paths are stored (data/accounts.json); sign-in tokens stay in
// each folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

export const PROVIDERS = ['codex', 'claude'];
export const LIMIT_RE = /usage limit|rate[ -]?limit|too many requests|\b429\b|insufficient_quota|quota exceeded|purchase more credits|upgrade to (?:plus|pro)|hit your limit|limit reached|out of extra usage/i;
const NAME = { codex: 'ChatGPT', claude: 'Claude' };
const MAX_PER_PERSON = 6;

const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const blank = () => ({ calls: 0, input: 0, output: 0, limits: 0 });

// "try again in 2 hours 5 minutes" / "try again at 3:05 PM" / "resets 5pm" / "limit reached|1733500000"
// → a time; otherwise an hour from now.
export function resetTime(text, now = Date.now()) {
  const s = String(text ?? '');
  const epoch = /limit reached\|(\d{10})\b/i.exec(s);
  if (epoch && Number(epoch[1]) * 1000 > now) return Number(epoch[1]) * 1000;
  const inM = /try again in ([^.\n]+)/i.exec(s);
  if (inM) {
    let ms = 0;
    for (const [, n, unit] of inM[1].matchAll(/(\d+(?:\.\d+)?)\s*(d|day|h|hr|hour|m|min|minute|s|sec|second)s?\b/gi)) {
      const u = unit.toLowerCase()[0];
      ms += Number(n) * (u === 'd' ? 864e5 : u === 'h' ? 36e5 : u === 'm' ? 6e4 : 1e3);
    }
    if (ms > 0) return now + ms;
  }
  const atM = /(?:try again at|resets(?: at)?) (\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(s);
  if (atM) {
    let h = Number(atM[1]) % (atM[3] ? 12 : 24);
    if (atM[3]?.toLowerCase() === 'pm') h += 12;
    const d = new Date(now);
    d.setHours(h, Number(atM[2] ?? 0), 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  return now + 60 * 60 * 1000;
}

// The plan's own usage windows, as the CLIs report them: [{ key: '5h' | 'week' | ..., used: 0-100, resetsAt: ms }].
// Claude Code prints a rate_limit_event (utilization 0-1, resetsAt in seconds) on every call; Codex writes
// rate_limits (used_percent, resets_at in seconds) into its session files.
const WINDOW = { five_hour: '5h', seven_day: 'week', seven_day_opus: 'week (Opus)', seven_day_sonnet: 'week (Sonnet)' };
const winKey = (minutes) => (minutes === 300 ? '5h' : minutes === 10080 ? 'week' : minutes >= 1440 ? `${Math.round(minutes / 1440)}d` : `${Math.round(minutes / 60)}h`);
export function claudeWindows(info) {
  if (!info || typeof info !== 'object') return null;
  const out = [];
  for (const [k, w] of Object.entries(info.unifiedWindows ?? {})) {
    if (!w || typeof w !== 'object') continue;
    out.push({ key: WINDOW[k] ?? k.replace(/_/g, ' '), used: Math.round(Math.min(1, Math.max(0, Number(w.utilization) || 0)) * 1000) / 10, resetsAt: Number(w.resetsAt) * 1000 || null, hit: w.status === 'rejected' });
  }
  // Older CLIs: only the window that is closest to its limit.
  if (!out.length && info.rateLimitType) out.push({ key: WINDOW[info.rateLimitType] ?? info.rateLimitType, used: info.status === 'rejected' ? 100 : null, resetsAt: Number(info.resetsAt) * 1000 || null, hit: info.status === 'rejected' });
  if (info.status === 'rejected' && !out.some((w) => w.hit)) {
    const w = out.find((x) => x.resetsAt === Number(info.resetsAt) * 1000) ?? out[0];
    if (w) w.hit = true;
  }
  return out.length ? out : null;
}
export function codexWindows(rl) {
  if (!rl || typeof rl !== 'object') return null;
  const out = [];
  for (const w of [rl.primary, rl.secondary]) {
    if (!w || typeof w !== 'object' || w.used_percent == null) continue;
    const used = Math.min(100, Math.max(0, Number(w.used_percent) || 0));
    out.push({ key: winKey(Number(w.window_minutes) || 0), used, resetsAt: Number(w.resets_at) * 1000 || null, hit: used >= 100 });
  }
  return out.length ? out : null;
}

// The newest rate_limits a Codex folder's session files hold (from the person's own Codex use with that
// sign-in; the hub's calls are ephemeral and leave none) and when it was written.
export function codexSnapshot(home, now = Date.now()) {
  const root = path.join(home, 'sessions');
  const kids = (d) => {
    try {
      return fs.readdirSync(d).sort().reverse();
    } catch {
      return [];
    }
  };
  // sessions/YYYY/MM/DD/rollout-*.jsonl: the newest day folder that has files.
  let best = null;
  outer: for (const y of kids(root)) for (const m of kids(path.join(root, y))) for (const d of kids(path.join(root, y, m))) {
    const dir = path.join(root, y, m, d);
    for (const n of kids(dir)) {
      if (!n.endsWith('.jsonl')) continue;
      try {
        const st = fs.statSync(path.join(dir, n));
        if (!best || st.mtimeMs > best.at) best = { file: path.join(dir, n), at: st.mtimeMs, size: st.size };
      } catch {}
    }
    if (best) break outer;
  }
  // Older than a week: its windows have all reset.
  if (!best || now - best.at > 7 * 864e5) return null;
  let text = '';
  try {
    const fd = fs.openSync(best.file, 'r');
    const len = Math.min(best.size, 512 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, best.size - len);
    fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch {
    return null;
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    try {
      const e = JSON.parse(lines[i]);
      const windows = codexWindows(e.payload?.rate_limits ?? e.rate_limits);
      if (windows) return { windows, at: Date.parse(e.timestamp) || best.at };
    } catch {}
  }
  return null;
}

// Which accounts are used first: "first" ones before "normal" ones, "last" ones only when the others are at their
// limit (to save an account's usage for something else). Study reads the same field from accounts.json.
export const PRIORITIES = ['first', 'normal', 'last'];
export const priorityRank = (a) => ({ first: 0, last: 2 })[a?.priority] ?? 1;

export class Accounts extends EventEmitter {
  // baseDir: where the hub's extra accounts get their folders. home.codex / home.claude: the folder of
  // account 1 (null = the normal sign-in of whoever runs the hub). personDir(owner): a person's folders.
  constructor(dataDir, { baseDir = process.env.CROSSTALK_ACCOUNTS_DIR || path.join(os.homedir(), '.crosstalk'), home = {}, personDir = null } = {}) {
    super();
    this.file = path.join(dataDir, 'accounts.json');
    this.baseDir = baseDir;
    this.personDir = personDir ?? ((owner) => path.join(baseDir, 'people', owner));
    this.data = { strategy: 'balance', codex: [], claude: [] };
    try {
      if (fs.existsSync(this.file)) Object.assign(this.data, JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch (e) {
      console.error('[accounts] accounts.json is unreadable:', e.message);
    }
    this.data.claude ??= [];
    // Account 1 of each AI is the hub's normal sign-in.
    const codexHome = home.codex ?? (process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
    const main = this.data.codex.find((a) => a.id === 'main');
    if (!main) this.data.codex.unshift({ id: 'main', label: 'ChatGPT 1', home: codexHome, enabled: true });
    else main.home = codexHome;
    const cmain = this.data.claude.find((a) => a.id === 'claude-main');
    const claudeHome = home.claude ?? null;
    if (!cmain) this.data.claude.unshift({ id: 'claude-main', label: 'Claude 1', home: claudeHome, enabled: true });
    else cmain.home = claudeHome;
    // The hub's extra accounts whose folder is gone (e.g. it was in the app folder, which a server
    // deploy replaces) get a folder under baseDir; they need a new sign-in either way.
    let moved = false;
    for (const p of PROVIDERS) {
      for (const a of this.data[p]) {
        if (a.owner || a.id === 'main' || a.id === 'claude-main' || !a.home || fs.existsSync(a.home)) continue;
        const next = path.join(baseDir, `${p}-${a.id}`);
        if (next !== a.home) (a.home = next), (moved = true);
      }
    }
    for (const a of this.all()) this.#roll(a);
    if (moved || !main || !cmain) this.#save();
  }

  #save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    } catch (e) {
      console.error('[accounts] could not save:', e.message);
    }
    this.emit('change');
  }

  #roll(a) {
    const day = localDay();
    if (a.day !== day) {
      a.day = day;
      a.today = blank();
    }
    a.total ??= blank();
    a.enabled ??= true;
    return a;
  }

  all() {
    return [...this.data.codex, ...this.data.claude];
  }

  providerOf(a) {
    return this.data.claude.includes(a) ? 'claude' : 'codex';
  }

  get(id) {
    return this.all().find((a) => a.id === id) ?? null;
  }

  // Signed in: the folder holds the CLI's sign-in. Claude account 1 without a folder is the normal
  // Claude Code sign-in of whoever runs the hub.
  signedIn(a) {
    if (this.providerOf(a) === 'codex') return Boolean(a.home) && fs.existsSync(path.join(a.home, 'auth.json'));
    if (a.home) return fs.existsSync(path.join(a.home, '.credentials.json'));
    const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    if (fs.existsSync(path.join(dir, '.credentials.json'))) return true;
    try {
      return 'oauthAccount' in JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    } catch {
      return false;
    }
  }

  state(a, now = Date.now()) {
    if (!a.enabled) return 'off';
    if (!this.signedIn(a)) return 'signin';
    if (a.coolUntil && a.coolUntil > now) return 'limited';
    return 'ready';
  }

  // Windows that have reset since they were read are dropped.
  #windows(a, now = Date.now()) {
    if (this.providerOf(a) === 'codex' && a.home && now - (a.snapAt ?? 0) > 60_000) {
      a.snapAt = now;
      const snap = codexSnapshot(a.home, now);
      if (snap && snap.at > (a.usage?.at ?? 0)) this.#takeWindows(a, snap.windows, snap.at);
    }
    const w = (a.usage?.windows ?? []).filter((x) => !x.resetsAt || x.resetsAt > now);
    return w.length ? { windows: w, at: a.usage.at } : null;
  }

  // New usage windows for an account; one at 100% means its limit is hit until that window resets.
  #takeWindows(a, windows, at = Date.now()) {
    a.usage = { windows, at };
    const hit = windows.filter((w) => w.hit && w.resetsAt && w.resetsAt > Date.now()).sort((x, y) => y.resetsAt - x.resetsAt)[0];
    if (hit && !(a.coolUntil > Date.now())) {
      this.#roll(a);
      a.coolUntil = hit.resetsAt;
      a.limitedAt = at;
      a.limitWindow = hit.key;
      a.today.limits++;
      a.total.limits++;
    } else if (hit) a.coolUntil = Math.max(a.coolUntil, hit.resetsAt);
  }

  noteWindows(id, windows) {
    const a = this.get(id);
    if (!a || !windows?.length) return;
    this.#takeWindows(a, windows);
    this.#save();
  }

  #view(a) {
    this.#roll(a);
    const usage = this.#windows(a);
    const limited = a.coolUntil && a.coolUntil > Date.now();
    return {
      id: a.id,
      label: a.label,
      provider: this.providerOf(a),
      home: a.owner ? '' : a.home ?? '',
      enabled: a.enabled,
      priority: a.priority ?? 'normal',
      signedIn: this.signedIn(a),
      state: this.state(a),
      coolUntil: limited ? a.coolUntil : null,
      limitedAt: limited ? a.limitedAt ?? null : null,
      limitWindow: limited ? a.limitWindow ?? '' : '',
      usage,
      today: a.today,
      total: a.total,
      lastUsed: a.lastUsed ?? null,
      lastError: a.lastError ?? '',
    };
  }

  // owner null: the hub's own accounts (Settings → Accounts); a username: that person's accounts.
  info(owner = null) {
    const mine = (a) => (a.owner ?? null) === owner;
    return {
      strategy: this.data.strategy,
      codex: this.data.codex.filter(mine).map((a) => this.#view(a)),
      claude: this.data.claude.filter(mine).map((a) => this.#view(a)),
    };
  }

  #pool(provider, owner) {
    return (this.data[provider] ?? []).filter((a) => (a.owner ?? null) === (owner ?? null));
  }

  // Any account of this AI (for this owner) that is signed in at all.
  anySignedIn(provider = 'codex', owner = null) {
    return this.#pool(provider, owner).some((a) => a.enabled && this.signedIn(a));
  }

  // Accounts to try for one call, best first. `only` (a bot's "accounts" list) narrows the choice.
  // Priority first (First → Normal → Last resort), then the strategy within the same priority.
  candidates(only, provider = 'codex', owner = null) {
    const list = this.#pool(provider, owner).filter((a) => (!only?.length || only.includes(a.id)) && (this.#windows(a), this.state(a) === 'ready'));
    for (const a of list) this.#roll(a);
    const balance = this.data.strategy === 'balance';
    list.sort((x, y) => priorityRank(x) - priorityRank(y) || (balance ? x.today.calls - y.today.calls || (x.lastUsed ?? 0) - (y.lastUsed ?? 0) : 0));
    return list;
  }

  // Why nothing is available, for the error message.
  whyNone(only, provider = 'codex', owner = null) {
    const name = NAME[provider];
    const where = owner ? 'Settings → AI agents → Sign-ins' : 'Settings → Accounts';
    const list = this.#pool(provider, owner).filter((a) => !only?.length || only.includes(a.id));
    const cooling = list.filter((a) => this.state(a) === 'limited').sort((x, y) => x.coolUntil - y.coolUntil);
    if (cooling.length && cooling.length === list.filter((a) => a.enabled && this.signedIn(a)).length) {
      const t = new Date(cooling[0].coolUntil);
      return `every ${name} account is at its usage limit; the first one frees up at ${t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    }
    if (!list.some((a) => this.signedIn(a))) return `no ${name} account is signed in (${where})`;
    return `no ${name} account is available (${where})`;
  }

  record(id, usage = {}) {
    const a = this.get(id);
    if (!a) return;
    this.#roll(a);
    a.today.calls++;
    a.total.calls++;
    for (const k of ['input', 'output']) {
      const v = Number(usage[k]) || 0;
      a.today[k] += v;
      a.total[k] += v;
    }
    a.lastUsed = Date.now();
    a.lastError = '';
    this.#save();
  }

  // until: the reset time when the CLI said it exactly (Claude's rate_limit_event); otherwise read from the text.
  markLimited(id, text, until = null) {
    const a = this.get(id);
    if (!a) return;
    this.#roll(a);
    a.coolUntil = until && until > Date.now() ? until : resetTime(text);
    a.limitedAt = Date.now();
    a.limitWindow = '';
    a.today.limits++;
    a.total.limits++;
    a.lastError = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    this.#save();
  }

  // provider: 'codex' (ChatGPT) or 'claude'. owner: a person's own account (hubs with accounts).
  // home: the account's folder (the hub's own accounts only); "~" is the home folder. existing: home must
  // already be there, e.g. a folder signed in with `CODEX_HOME=~/.codex-work codex login`.
  add({ label, home, provider = 'codex', owner = null, existing = false } = {}) {
    if (!PROVIDERS.includes(provider)) throw new Error('Unknown AI');
    if (owner && this.#pool(provider, owner).length >= MAX_PER_PERSON) throw new Error(`You can have up to ${MAX_PER_PERSON} ${NAME[provider]} sign-ins`);
    home = String(home ?? '').trim().replace(/^"(.*)"$/, '$1');
    if (home && owner) throw new Error('Only the hub\'s own accounts can use a folder of your choice');
    if (existing && !home) throw new Error('Enter the folder');
    const prefix = provider === 'codex' ? 'acct' : 'claude';
    let n = this.data[provider].length + 1;
    while (this.get(prefix + n)) n++;
    const id = prefix + n;
    let dir;
    if (home) {
      dir = path.resolve(home.replace(/^~(?=$|[\\/])/, os.homedir()));
      if (existing && !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`There is no folder ${dir}`);
      const key = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
      const taken = this.data[provider].find((a) => a.home && key(a.home) === key(dir));
      if (taken) throw new Error(`${taken.label} already uses that folder`);
    } else dir = path.join(owner ? this.personDir(owner) : this.baseDir, `${provider}-${id}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const count = owner ? this.#pool(provider, owner).length + 1 : n;
    const a = this.#roll({ id, label: String(label || `${NAME[provider]} ${count}`).slice(0, 40), home: dir, enabled: true, ...(owner ? { owner } : {}) });
    this.data[provider].push(a);
    this.#save();
    return a;
  }

  update(id, { label, enabled, clearLimit, priority } = {}) {
    const a = this.get(id);
    if (!a) throw new Error(`No account ${id}`);
    if (priority !== undefined) {
      if (!PRIORITIES.includes(priority)) throw new Error('Priority is first, normal or last');
      if (priority === 'normal') delete a.priority;
      else a.priority = priority;
    }
    if (label !== undefined) a.label = String(label).trim().slice(0, 40) || a.label;
    if (enabled !== undefined) a.enabled = Boolean(enabled);
    // "Try it now": forget the limit and the windows read so far (newer ones are still taken).
    if (clearLimit) (a.coolUntil = 0), (a.usage = { windows: [], at: Date.now() });
    this.#save();
    return a;
  }

  // Removes the account from the list. The hub's folders stay on disk; a person's sign-in is deleted.
  remove(id) {
    if (id === 'main' || id === 'claude-main') throw new Error('Account 1 is the hub\'s normal sign-in; switch it off instead.');
    const a = this.get(id);
    if (!a) throw new Error(`No account ${id}`);
    const list = this.data[this.providerOf(a)];
    list.splice(list.indexOf(a), 1);
    if (a.owner && a.home) fs.rmSync(a.home, { recursive: true, force: true });
    this.#save();
  }

  removeOwner(owner) {
    for (const a of this.all().filter((x) => x.owner === owner)) this.remove(a.id);
  }

  renameOwner(from, to) {
    let n = 0;
    for (const a of this.all()) if (a.owner === from) (a.owner = to), n++;
    if (n) this.#save();
  }

  setStrategy(s) {
    this.data.strategy = s === 'fill' ? 'fill' : 'balance';
    this.#save();
  }

  // A sign-in finished (lib/signin.js): tell the pages.
  changed() {
    this.emit('change');
  }
}
