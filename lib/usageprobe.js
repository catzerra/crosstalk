// Keeps the plan usage bars (5 h, week) of the hub's Claude and ChatGPT accounts current between bot calls.
// Without this they only change when a bot answers through that account, so the bars go stale while the
// same sign-in is busy elsewhere (Claude Code on the PC, the Codex app).
//
// Claude: a tiny headless Claude Code call per account (Haiku, no tools, no MCP, a one-line system prompt),
// which prints the plan's rate_limit_event like every call does. It costs a few hundred Haiku tokens.
// ChatGPT: its windows are already read from the Codex session files whenever the state is built, so a state
// broadcast is enough.
//
// CROSSTALK_USAGE_REFRESH_MIN: minutes between checks of an account (default 15; 0 turns it off). An account a
// bot just used is skipped, since that call already brought fresh numbers. Only the hub's own accounts are
// checked, never a person's own sign-ins.
import { spawn } from 'node:child_process';
import os from 'node:os';
import { claudeWindows } from './accounts.js';

const PROMPT = 'Reply with the single word ok.';

export function probeArgs() {
  return ['-p', PROMPT, '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--system-prompt', PROMPT, '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--setting-sources', 'project,local'];
}

// The usage windows in a stream-json run's output (null when it printed none).
export function readProbe(stdout) {
  const events = String(stdout ?? '')
    .split('\n')
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    });
  return claudeWindows(events.findLast((e) => e?.type === 'rate_limit_event')?.rate_limit_info);
}

function runCli(cmd, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

export class UsageProbe {
  // accounts: lib/accounts.js. claudeExe: async () => path of the Claude Code CLI (Bots#claudeExe).
  constructor(accounts, { claudeExe, minutes = Number(process.env.CROSSTALK_USAGE_REFRESH_MIN ?? 15), run = runCli, now = () => Date.now() } = {}) {
    this.accounts = accounts;
    this.claudeExe = claudeExe;
    this.minutes = Number.isFinite(minutes) ? minutes : 15;
    this.run = run;
    this.now = now;
    this.tried = new Map(); // account id → when it was last checked
    this.busy = null;
    this.lastRun = 0;
  }

  start() {
    if (!(this.minutes > 0)) return;
    const tick = () => this.refresh().catch((e) => console.warn('[usage] refresh failed:', e.message));
    this.first = setTimeout(tick, 30_000);
    this.timer = setInterval(tick, 60_000);
    this.first.unref?.();
    this.timer.unref?.();
  }

  stop() {
    clearTimeout(this.first);
    clearInterval(this.timer);
  }

  // force: the Refresh button; checks every account not checked in the last minute.
  refresh({ force = false } = {}) {
    if (this.busy) return this.busy;
    this.busy = this.#refresh(force).finally(() => (this.busy = null));
    return this.busy;
  }

  async #refresh(force) {
    const now = this.now();
    const gap = force ? 60_000 : Math.max(1, this.minutes) * 60_000;
    const out = { checked: 0, failed: 0, skipped: 0 };
    const claude = this.accounts.all().filter((a) => !a.owner && a.enabled && this.accounts.providerOf(a) === 'claude' && this.accounts.signedIn(a));
    let exe = null;
    for (const a of claude) {
      const last = Math.max(a.usage?.at ?? 0, this.tried.get(a.id) ?? 0);
      if (now - last < gap) {
        out.skipped++;
        continue;
      }
      this.tried.set(a.id, now);
      try {
        exe ??= await this.claudeExe?.();
        if (!exe) throw new Error('no Claude Code CLI');
        const env = { ...process.env };
        for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) delete env[k];
        if (a.home) env.CLAUDE_CONFIG_DIR = a.home;
        const r = await this.run(exe, probeArgs(), { cwd: os.tmpdir(), env, timeoutMs: 90_000 });
        const windows = readProbe(r.stdout);
        if (!windows) throw new Error(`no usage in the reply (exit ${r.code})`);
        this.accounts.noteWindows(a.id, windows);
        out.checked++;
      } catch (e) {
        out.failed++;
        console.warn(`[usage] ${a.label}: ${e.message}`);
      }
    }
    // ChatGPT windows come from the Codex session files, read again when the state is built (at most once a
    // minute per account); a broadcast also moves every "read at" time along.
    if (force || now - this.lastRun >= gap) {
      this.lastRun = now;
      this.accounts.emit('change');
    }
    return out;
  }
}
