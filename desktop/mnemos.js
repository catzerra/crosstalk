// Mnemos on this PC, for your Mnemos agents on the Crosstalk server (Settings → AI agents → Mnemos there).
// The server sends each turn over the PC tools link (lib/pclink.js askMnemos); this runs the Mnemos CLI
// that ships inside the Mnemos app (`mnemos -p`), on your own Mnemos plan, and sends the answer back.
//
// - The CLI runs on the Mnemos app's own Electron (like its mnemos.cmd does when Node isn't installed),
//   with the app's modules, so Mnemos keeps its memory (better-sqlite3).
// - Sign-in: `mnemos login` opens its sign-in page with `cmd /c start <url>` unquoted, which cuts the address
//   at the first "&" ("The sign-in request must use PKCE..."). mnemos-noopen.mjs stops that broken launch and
//   this opens the full address the CLI prints instead.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

function paths() {
  const root = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Mnemos');
  const resources = path.join(root, 'resources');
  return { exe: path.join(root, 'Mnemos.exe'), cli: path.join(resources, 'cli', 'mnemos.mjs'), resources };
}

function installed() {
  const p = paths();
  return fs.existsSync(p.exe) && fs.existsSync(p.cli);
}

// Runs the CLI. Resolves { code, out, err }.
function runCli(args, { input = '', cwd = os.homedir(), signal, timeoutMs = 15 * 60_000, onOut, preload } = {}) {
  const p = paths();
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  env.NODE_PATH = [path.join(p.resources, 'app.asar', 'packages', 'agent-core', 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  const git = path.join(p.resources, 'git');
  if (!env.MNEMOS_GIT_ROOT && fs.existsSync(path.join(git, 'bin', 'bash.exe'))) env.MNEMOS_GIT_ROOT = git;
  const pre = preload ? ['--import', pathToFileURL(preload).href] : [];
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(p.exe, [...pre, p.cli, ...args], { cwd, env, windowsHide: true });
    } catch (e) {
      return resolve({ code: -1, out: '', err: e.message });
    }
    let out = '';
    let err = '';
    const kill = () => child.kill();
    const timer = setTimeout(kill, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    child.stdout.on('data', (d) => {
      out += d;
      onOut?.(out);
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: err || e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      resolve({ code, out: out.trim(), err: err.trim() });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// { signedIn, account, plan } from `mnemos status`.
async function status() {
  if (!installed()) return { installed: false, signedIn: false };
  const r = await runCli(['status'], { timeoutMs: 30_000 });
  const account = /account:\s*(.+)/i.exec(r.out)?.[1]?.trim() ?? '';
  return {
    installed: true,
    signedIn: r.code === 0 && account && !/not signed in/i.test(account),
    account: /not signed in/i.test(account) ? '' : account,
    plan: /plan:\s*(.+)/i.exec(r.out)?.[1]?.trim() ?? '',
  };
}

// `mnemos login`, opening the full sign-in address with openUrl(url). Resolves when the CLI finishes
// (you signed in in the browser, or it gave up).
async function signIn(openUrl) {
  let opened = false;
  const r = await runCli(['login'], {
    timeoutMs: 10 * 60_000,
    preload: path.join(__dirname, 'mnemos-noopen.mjs'),
    onOut: (out) => {
      if (opened) return;
      const url = /https:\/\/\S+\/authorize\?\S+/.exec(out)?.[0];
      if (url) {
        opened = true;
        openUrl(url);
      }
    },
  });
  if (r.code !== 0) throw new Error((r.err || r.out).split('\n').filter(Boolean).slice(-2).join(' ') || `mnemos login stopped (exit ${r.code})`);
  return status();
}

// One answer. readOnly → "ask" mode; otherwise "auto" when the owner allowed changes.
async function answer(prompt, { cwd, write = false, readOnly = true, signal } = {}) {
  if (!installed()) throw new Error('Mnemos is not installed on this PC');
  const dir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
  const mode = !readOnly && write ? 'auto' : 'ask';
  const r = await runCli(['-p', 'Write the reply described in the input below.', '--mode', mode, '-C', dir, '--no-tui'], { input: prompt, cwd: dir, signal });
  if (r.code === 3) throw new Error('Mnemos on this PC is not signed in (Crosstalk Desktop → PC tools… → Mnemos → Sign in)');
  if (r.code === 4) throw new Error('Mnemos is at its usage limit; try again after it resets');
  if (r.code !== 0 && !r.out) throw new Error(`Mnemos failed (exit ${r.code}): ${r.err.split('\n').slice(-3).join(' ').slice(0, 300)}`);
  return r.out;
}

module.exports = { installed, status, signIn, answer, paths };
