// Several ChatGPT (Codex) sign-ins for the Codex bots, so they get the usage of every account.
// Each account is a CODEX_HOME folder holding its own `codex login`. The hub picks an account per call
// (balance: the one used least today; fill: in order), and when one hits its usage limit it moves on
// to the next and leaves that one alone until the reset time Codex reports (or an hour).
// Only folder paths are stored (data/accounts.json); sign-in tokens stay in each folder's auth.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

export const LIMIT_RE = /usage limit|rate[ -]?limit|too many requests|\b429\b|insufficient_quota|quota exceeded|purchase more credits|upgrade to (?:plus|pro)/i;

const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const blank = () => ({ calls: 0, input: 0, output: 0, limits: 0 });

// "try again in 2 hours 5 minutes" / "try again at 3:05 PM" → a time; otherwise an hour from now.
export function resetTime(text, now = Date.now()) {
  const s = String(text ?? '');
  const inM = /try again in ([^.\n]+)/i.exec(s);
  if (inM) {
    let ms = 0;
    for (const [, n, unit] of inM[1].matchAll(/(\d+(?:\.\d+)?)\s*(d|day|h|hr|hour|m|min|minute|s|sec|second)s?\b/gi)) {
      const u = unit.toLowerCase()[0];
      ms += Number(n) * (u === 'd' ? 864e5 : u === 'h' ? 36e5 : u === 'm' ? 6e4 : 1e3);
    }
    if (ms > 0) return now + ms;
  }
  const atM = /try again at (\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(s);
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

export class Accounts extends EventEmitter {
  constructor(dataDir, { baseDir = process.env.CROSSTALK_ACCOUNTS_DIR || path.join(os.homedir(), '.crosstalk') } = {}) {
    super();
    this.file = path.join(dataDir, 'accounts.json');
    this.baseDir = baseDir;
    this.data = { strategy: 'balance', codex: [] };
    try {
      if (fs.existsSync(this.file)) Object.assign(this.data, JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch (e) {
      console.error('[accounts] accounts.json is unreadable:', e.message);
    }
    // Account 1 is always your normal Codex sign-in.
    const main = this.data.codex.find((a) => a.id === 'main');
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    if (!main) this.data.codex.unshift({ id: 'main', label: 'ChatGPT 1', home, enabled: true });
    else main.home = home;
    for (const a of this.data.codex) this.#roll(a);
  }

  #save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 1));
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

  get(id) {
    return this.data.codex.find((a) => a.id === id) ?? null;
  }

  signedIn(a) {
    return fs.existsSync(path.join(a.home, 'auth.json'));
  }

  state(a, now = Date.now()) {
    if (!a.enabled) return 'off';
    if (!this.signedIn(a)) return 'signin';
    if (a.coolUntil && a.coolUntil > now) return 'limited';
    return 'ready';
  }

  info() {
    return {
      strategy: this.data.strategy,
      codex: this.data.codex.map((a) => {
        this.#roll(a);
        return {
          id: a.id,
          label: a.label,
          home: a.home,
          enabled: a.enabled,
          signedIn: this.signedIn(a),
          state: this.state(a),
          coolUntil: a.coolUntil && a.coolUntil > Date.now() ? a.coolUntil : null,
          today: a.today,
          total: a.total,
          lastUsed: a.lastUsed ?? null,
          lastError: a.lastError ?? '',
        };
      }),
    };
  }

  // Accounts to try for one call, best first. `only` (a bot's "accounts" list) narrows the choice.
  candidates(only) {
    const list = this.data.codex.filter((a) => (!only?.length || only.includes(a.id)) && this.state(a) === 'ready');
    for (const a of list) this.#roll(a);
    if (this.data.strategy === 'balance') list.sort((x, y) => x.today.calls - y.today.calls || (x.lastUsed ?? 0) - (y.lastUsed ?? 0));
    return list;
  }

  // Why nothing is available, for the error message.
  whyNone(only) {
    const list = this.data.codex.filter((a) => !only?.length || only.includes(a.id));
    const cooling = list.filter((a) => this.state(a) === 'limited').sort((x, y) => x.coolUntil - y.coolUntil);
    if (cooling.length && cooling.length === list.filter((a) => a.enabled && this.signedIn(a)).length) {
      const t = new Date(cooling[0].coolUntil);
      return `every ChatGPT account is at its usage limit; the first one frees up at ${t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    }
    if (!list.some((a) => this.signedIn(a))) return 'no ChatGPT account is signed in (Settings → Accounts)';
    return 'no ChatGPT account is available (Settings → Accounts)';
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

  markLimited(id, text) {
    const a = this.get(id);
    if (!a) return;
    this.#roll(a);
    a.coolUntil = resetTime(text);
    a.today.limits++;
    a.total.limits++;
    a.lastError = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    this.#save();
  }

  add({ label, home } = {}) {
    let n = this.data.codex.length + 1;
    while (this.get('acct' + n)) n++;
    const id = 'acct' + n;
    const dir = home ? path.resolve(String(home)) : path.join(this.baseDir, `codex-${id}`);
    fs.mkdirSync(dir, { recursive: true });
    const a = this.#roll({ id, label: String(label || `ChatGPT ${n}`).slice(0, 40), home: dir, enabled: true });
    this.data.codex.push(a);
    this.#save();
    return a;
  }

  update(id, { label, enabled, clearLimit } = {}) {
    const a = this.get(id);
    if (!a) throw new Error(`No account ${id}`);
    if (label !== undefined) a.label = String(label).trim().slice(0, 40) || a.label;
    if (enabled !== undefined) a.enabled = Boolean(enabled);
    if (clearLimit) a.coolUntil = 0;
    this.#save();
    return a;
  }

  // Removes the account from the list; its folder (and sign-in) is left on disk.
  remove(id) {
    if (id === 'main') throw new Error('ChatGPT 1 is your normal Codex sign-in; switch it off instead.');
    const i = this.data.codex.findIndex((a) => a.id === id);
    if (i < 0) throw new Error(`No account ${id}`);
    this.data.codex.splice(i, 1);
    this.#save();
  }

  setStrategy(s) {
    this.data.strategy = s === 'fill' ? 'fill' : 'balance';
    this.#save();
  }

  // Opens a console window running `codex login` for that account's folder; the user signs in in the browser.
  login(id, exe) {
    const a = this.get(id);
    if (!a) throw new Error(`No account ${id}`);
    if (!exe) throw new Error('Codex CLI not found');
    fs.mkdirSync(a.home, { recursive: true });
    const env = { ...process.env, CODEX_HOME: a.home };
    const parts = [exe.cmd, ...exe.pre, 'login'];
    if (process.platform === 'win32') {
      const line = parts.map((p) => (/[\s&()^]/.test(p) ? `"${p}"` : p)).join(' ');
      // cmd /k strips the outer pair of quotes, so the whole line gets one extra pair.
      const child = spawn(process.env.ComSpec || 'cmd.exe', ['/c', 'start', `"Sign in - ${a.label.replace(/["&|<>^]/g, '')}"`, 'cmd', '/k', `"${line}"`], {
        env,
        detached: true,
        stdio: 'ignore',
        windowsVerbatimArguments: true,
      });
      child.unref();
    } else {
      const child = spawn(parts[0], parts.slice(1), { env, detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    }
    this.#watchSignIn(a);
    return a;
  }

  // Polls the account folder for a few minutes after a sign-in window opens and announces the change.
  #watchSignIn(a) {
    clearInterval(a._watch);
    const was = this.signedIn(a);
    const started = Date.now();
    const t = setInterval(() => {
      if (!this.get(a.id) || Date.now() - started > 15 * 60_000) return clearInterval(t);
      const now = this.signedIn(a);
      if (now !== was || (now && fs.statSync(path.join(a.home, 'auth.json')).mtimeMs > started)) {
        clearInterval(t);
        this.emit('change');
      }
    }, 2000);
    t.unref?.();
    Object.defineProperty(a, '_watch', { value: t, enumerable: false, configurable: true, writable: true });
  }
}
