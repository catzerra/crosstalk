// Sign in to a ChatGPT or Claude account from the browser, wherever the hub runs (a PC or a server
// without a screen). The hub runs the CLI's own sign-in for the account's folder and shows its link:
//   ChatGPT (Codex): `codex login --device-auth` prints a link and a one-time code; you enter the code on
//                    that page and the CLI finishes by itself.
//   Claude:          `claude auth login --claudeai` prints a link; after you approve, claude.ai shows a code
//                    that you paste back here, and the hub hands it to the CLI.
// Nothing is stored here: the CLI writes its sign-in into the account's folder.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;
const FLOW_MS = 15 * 60_000;

function bareEnv(extra) {
  const env = {};
  for (const k of ['PATH', 'LANG', 'LC_ALL', 'TZ', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT']) if (process.env[k]) env[k] = process.env[k];
  env.BROWSER = 'none'; // don't try to open a browser on the hub's machine
  env.NO_COLOR = '1';
  return { ...env, ...extra };
}

export class SignIns {
  constructor(accounts) {
    this.accounts = accounts;
    this.flows = new Map();
  }

  // account: an Accounts entry; exe: { codex: {cmd, pre}, claude: '/path/to/claude' }; who: the person asking.
  start(account, exe, who) {
    const provider = this.accounts.providerOf(account);
    for (const [id, f] of this.flows) if (f.accountId === account.id) this.cancel(id); // one sign-in per account at a time
    let cmd, args, env;
    if (provider === 'codex') {
      if (!exe.codex) throw new Error('The Codex CLI is not installed on the hub');
      if (!account.home) throw new Error('This account has no folder');
      fs.mkdirSync(account.home, { recursive: true, mode: 0o700 });
      cmd = exe.codex.cmd;
      args = [...exe.codex.pre, 'login', '--device-auth'];
      env = bareEnv({ CODEX_HOME: account.home });
    } else {
      if (!exe.claude) throw new Error('The Claude Code CLI is not installed on the hub');
      cmd = exe.claude;
      args = ['auth', 'login', '--claudeai'];
      env = bareEnv(account.home ? { CLAUDE_CONFIG_DIR: account.home } : {});
      if (account.home) fs.mkdirSync(account.home, { recursive: true, mode: 0o700 });
    }
    const id = crypto.randomBytes(9).toString('base64url');
    const flow = { id, accountId: account.id, provider, who, url: '', code: '', needsCode: provider === 'claude', state: 'starting', error: '', out: '', started: Date.now() };
    const child = spawn(cmd, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    Object.defineProperty(flow, 'child', { value: child, enumerable: false });
    const read = (d) => {
      flow.out = (flow.out + d.toString().replace(ANSI, '')).slice(-6000);
      if (!flow.url) flow.url = /https:\/\/[^\s"'<>]+/.exec(flow.out)?.[0] ?? '';
      if (provider === 'codex' && !flow.code) flow.code = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/.exec(flow.out)?.[0] ?? '';
      if (flow.state === 'starting' && flow.url && (provider === 'claude' || flow.code)) flow.state = 'waiting';
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', (e) => this.#end(flow, 'failed', e.message));
    child.on('exit', (code) => {
      if (flow.state === 'done' || flow.state === 'failed' || flow.state === 'cancelled') return;
      const signed = this.accounts.signedIn(account);
      if (code === 0 && signed) this.#end(flow, 'done');
      else this.#end(flow, 'failed', this.#why(flow.out) || `the sign-in stopped (exit ${code})`);
    });
    flow.timer = setTimeout(() => this.cancel(id, 'The sign-in timed out (15 minutes). Try again.'), FLOW_MS);
    flow.timer.unref?.();
    this.flows.set(id, flow);
    return this.#waitForLink(flow);
  }

  #why(out) {
    const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
    const bad = lines.reverse().find((l) => /error|fail|invalid|denied|expired|not enabled|unauthor/i.test(l));
    return (bad ?? '').slice(0, 300);
  }

  // Resolve once the CLI has printed its link (or failed), so the page can show it right away.
  #waitForLink(flow) {
    return new Promise((resolve) => {
      const tick = setInterval(() => {
        if (flow.state !== 'starting' || Date.now() - flow.started > 45_000) {
          clearInterval(tick);
          if (flow.state === 'starting') this.#end(flow, 'failed', this.#why(flow.out) || 'The sign-in did not start (no link from the CLI)');
          resolve(this.view(flow));
        }
      }, 100);
    });
  }

  #end(flow, state, error = '') {
    flow.state = state;
    flow.error = error;
    clearTimeout(flow.timer);
    try {
      flow.child?.kill();
    } catch {}
    this.accounts.changed();
    // Forget finished flows after a while.
    setTimeout(() => this.flows.delete(flow.id), 10 * 60_000).unref?.();
  }

  get(id, who) {
    const f = this.flows.get(String(id ?? ''));
    if (!f || f.who !== who) throw new Error('That sign-in is over; start it again');
    return f;
  }

  view(f) {
    return { flow: f.id, account: f.accountId, provider: f.provider, url: f.url, code: f.code, needsCode: f.needsCode, state: f.state, error: f.error };
  }

  // Claude: the code claude.ai shows after you approve.
  submitCode(id, who, code) {
    const f = this.get(id, who);
    const c = String(code ?? '').trim();
    if (!f.needsCode) throw new Error('This sign-in needs no code');
    if (!c || c.length > 400 || /\s/.test(c)) throw new Error('Paste the code exactly as claude.ai shows it');
    if (f.state !== 'waiting') throw new Error(f.error || 'That sign-in is over; start it again');
    f.state = 'checking';
    f.child.stdin.write(c + '\n');
    return this.view(f);
  }

  cancel(id, error = '') {
    const f = this.flows.get(id);
    if (f && !['done', 'failed', 'cancelled'].includes(f.state)) this.#end(f, error ? 'failed' : 'cancelled', error);
  }
}

