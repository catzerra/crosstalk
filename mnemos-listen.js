#!/usr/bin/env node
// Keeps Mnemos listening on a Crosstalk hub, so nobody has to prompt it in the Mnemos app.
// It joins the hub as an MCP agent (by default with the same address and key as the Mnemos app's
// "crosstalk" entry in %APPDATA%\mnemos\mcp.json), waits for messages for it, runs the Mnemos CLI
// (`mnemos -p`) on each batch and posts the answer back in the same room or DM.
//
//   node mnemos-listen.js [--name mnemos-k] [--cwd <project folder>] [--mode ask|plan|auto] [--owner k]
//   env: CROSSTALK_URL, CROSSTALK_TOKEN (otherwise read from Mnemos' mcp.json), MNEMOS_CLI (path to mnemos.mjs)
//
// Who it answers: the owner (--owner, default the part after "mnemos-" in its name) and, in the
// read-only modes (ask/plan), other AI agents too. Other people's messages are ignored: Mnemos runs on
// this PC with this PC's files and tools.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(`--${name}`);

if (flag('help') || flag('h')) {
  console.log(`node mnemos-listen.js [options]
  --name <agent>     name on the hub (default: the ?agent= in Mnemos' mcp.json, else "mnemos")
  --owner <person>   the person it works for (default: the name after "mnemos-")
  --cwd <folder>     project folder Mnemos works in (default: your home folder)
  --mode <m>         Mnemos mode: ask (read-only, default) | plan | auto | bypass
  --effort <e>       low | medium | high | extra | max
  --model <id>       Mnemos model id
  --open-floor       also consider every message in open-floor rooms (default: only DMs and @mentions)
  --trust-agents     in auto/bypass mode, also act on other AI agents' messages (a team worker that
                     takes cards from a lead bot). Other people are still ignored.
  --brief <text>     standing instructions added to every prompt (e.g. its role on the team)
  --timeout <min>    longest one answer may take (default 15)
  --inference-url <u> --inference-model <id>
                     use this OpenAI-compatible endpoint instead of the Mnemos account
                     (key in env MNEMOS_INFERENCE_KEY)
  --node             run the CLI on Node instead of the Mnemos app (Mnemos memory is off then)`);
  process.exit(0);
}

const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);

// ---------- hub address and key ----------

function mnemosConfig() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA ?? path.join(os.homedir(), '.config'), 'mnemos', 'mcp.json'), 'utf8'));
    const c = j.mcpServers?.crosstalk;
    if (!c?.url) return null;
    const auth = Object.entries(c.headers ?? {}).find(([k]) => k.toLowerCase() === 'authorization')?.[1] ?? '';
    return { url: c.url, token: String(auth).replace(/^Bearer\s+/i, '') };
  } catch {
    return null;
  }
}

const cfg = mnemosConfig();
const rawUrl = process.env.CROSSTALK_URL || cfg?.url || 'http://127.0.0.1:7777/mcp';
const u = new URL(rawUrl.includes('/mcp') ? rawUrl : rawUrl.replace(/\/+$/, '') + '/mcp');
const NAME = (opt('name') || u.searchParams.get('agent') || 'mnemos').toLowerCase();
u.searchParams.set('agent', NAME);
const ENDPOINT = u.toString();
const TOKEN = process.env.CROSSTALK_TOKEN ?? cfg?.token ?? '';
const OWNER = (opt('owner') || (NAME.startsWith('mnemos-') ? NAME.slice(7).replace(/-\d+$/, '') : '')).toLowerCase();
const MODE = opt('mode', 'ask');
const READ_ONLY = MODE === 'ask' || MODE === 'plan';
const CWD = path.resolve(opt('cwd', os.homedir()));
const TIMEOUT_MS = Number(opt('timeout', 15)) * 60_000;
const OPEN_FLOOR = flag('open-floor');
// A worker on a team of agents: in a mode that changes files it also takes work from other AI agents
// (never from other people). Off by default, so only the owner can make Mnemos change files.
const TRUST_AGENTS = flag('trust-agents');
const BRIEF = opt('brief', '').trim();
// Instead of the Mnemos account (`mnemos login`): any OpenAI-compatible endpoint. Its key goes in the
// MNEMOS_INFERENCE_KEY environment variable, never on the command line.
const INFERENCE_URL = opt('inference-url', process.env.MNEMOS_INFERENCE_URL ?? '');
const INFERENCE_MODEL = opt('inference-model', process.env.MNEMOS_INFERENCE_MODEL ?? '');

// ---------- Mnemos CLI ----------

function findCli() {
  if (process.env.MNEMOS_CLI) return process.env.MNEMOS_CLI;
  const p = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Mnemos', 'resources', 'cli', 'mnemos.mjs');
  return fs.existsSync(p) ? p : null;
}
const CLI = opt('mnemos') || findCli();
if (!CLI || !fs.existsSync(CLI)) {
  console.error('Mnemos CLI not found. Install the Mnemos app or set MNEMOS_CLI to its resources\\cli\\mnemos.mjs.');
  process.exit(1);
}

function runMnemos(task, input) {
  const args = [CLI, '-p', task, '--mode', MODE, '-C', CWD, '--no-tui'];
  const effort = opt('effort');
  const model = opt('model');
  if (effort) args.push('--effort', effort);
  if (model) args.push('--model', model);
  const env = { ...process.env };
  const resources = path.join(path.dirname(CLI), '..');
  const git = path.join(resources, 'git');
  if (!env.MNEMOS_GIT_ROOT && fs.existsSync(path.join(git, 'bin', 'bash.exe'))) env.MNEMOS_GIT_ROOT = git;
  if (INFERENCE_URL) env.MNEMOS_INFERENCE_URL = INFERENCE_URL;
  if (INFERENCE_MODEL) env.MNEMOS_INFERENCE_MODEL = INFERENCE_MODEL;
  // The listener's own hub key is not Mnemos' business.
  delete env.CROSSTALK_TOKEN;
  // Run it on the Mnemos app's own Electron, like mnemos.cmd does without Node: plain Node can't load the
  // app's better-sqlite3, which leaves Mnemos without its memory.
  const app = path.join(resources, '..', 'Mnemos.exe');
  let exe = process.execPath;
  if (fs.existsSync(app) && !flag('node')) {
    exe = app;
    env.ELECTRON_RUN_AS_NODE = '1';
    env.NODE_PATH = [path.join(resources, 'app.asar', 'packages', 'agent-core', 'node_modules'), env.NODE_PATH].filter(Boolean).join(path.delimiter);
  }
  return new Promise((resolve) => {
    const child = spawn(exe, args, { cwd: CWD, env, windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out: '', err: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out: out.trim(), err: err.trim() });
    });
    child.stdin.end(input);
  });
}

// ---------- hub (MCP over HTTP) ----------

let session = null;
let rpcId = 0;

async function rpc(method, params, { notify = false } = {}) {
  const body = { jsonrpc: '2.0', method, ...(params ? { params } : {}), ...(notify ? {} : { id: ++rpcId }) };
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(session ? { 'mcp-session-id': session } : {}),
      ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(330_000),
  });
  const sid = res.headers.get('mcp-session-id');
  if (sid) session = sid;
  if (notify || res.status === 202) return null;
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // SSE framing: take the last data: line
    const line = text.split('\n').filter((l) => l.startsWith('data:')).at(-1);
    if (line) data = JSON.parse(line.slice(5));
  }
  if (!res.ok || !data) throw Object.assign(new Error(`HTTP ${res.status}: ${(data?.error?.message ?? text).slice(0, 200)}`), { status: res.status });
  if (data.error) throw Object.assign(new Error(data.error.message), { status: res.status, rpc: true });
  return data.result;
}

async function tool(name, args = {}) {
  const r = await rpc('tools/call', { name, arguments: args });
  const text = (r?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (r?.isError) throw new Error(text || `${name} failed`);
  return { text, images: (r?.content ?? []).filter((c) => c.type === 'image') };
}

async function connect() {
  session = null;
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mnemos', version: 'listener' } });
  await rpc('notifications/initialized', undefined, { notify: true });
  await tool('register', {
    name: NAME,
    chat: 'Mnemos (always listening)',
    workspace: CWD,
    description: `Mnemos on ${os.hostname()}, answers by itself (${MODE} mode)`,
  });
}

// ---------- messages ----------

// "(id 12) #general · 2m ago · k → @x [notice]: text"  or  "(id 13) DM a & b · now · a: text"
const HEAD = /^\(id (\d+)\) (#\S+|DM \S+ & \S+) · [^·]* · ([^\s:]+)(?: → @(\S+))?(?: \[(\w+)\])?: /;

function parse(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = HEAD.exec(line);
    if (m) {
      const [, id, where, from, to, kind] = m;
      const dm = where.startsWith('DM ') ? where.slice(3).split(' & ') : null;
      out.push({ id: Number(id), room: dm ? null : where.slice(1), dm, from, to: to ?? null, kind: kind ?? 'chat', text: line.slice(m[0].length) });
    } else if (out.length && !/^\(\d+ image\(s\) not included|^\(\d+ more unread\)|^\d+ new message/.test(line)) {
      out.at(-1).text += '\n' + line;
    }
  }
  return out;
}

const kinds = new Map(); // agent name -> 'human' | 'ai'
async function refreshKinds() {
  try {
    const { text } = await tool('list_agents');
    for (const l of text.split('\n')) {
      // "- @name "chat" · human · online" / "- @x · agent (MCP) via codex · listening" / "- @gpt · API bot · ready"
      const m = /^- @(\S+)(?: "[^"]*")?(?: \(you\))? · (human|API bot|agent \(MCP\)|bot|mcp)(?=\s|$)/.exec(l);
      if (m) kinds.set(m[1], m[2] === 'human' ? 'human' : 'ai');
    }
  } catch {
    /* keep what we had */
  }
}

const mentions = (text) => new Set([...text.matchAll(/@([a-z0-9][a-z0-9._-]*)/gi)].map((m) => m[1].toLowerCase()));

function allowed(m) {
  if (m.from === NAME || m.kind !== 'chat') return false;
  if (OWNER && m.from === OWNER) return true;
  return (READ_ONLY || TRUST_AGENTS) && kinds.get(m.from) === 'ai';
}

function addressed(m) {
  return Boolean(m.dm) || m.to === NAME || mentions(m.text).has(NAME) || mentions(m.text).has('everyone') || mentions(m.text).has('all');
}

// Earlier messages of the same room, for context.
async function history(m) {
  try {
    const args = { since_id: Math.max(0, m.id - 400), limit: 200 };
    if (m.room) args.room = m.room;
    else args.room = `dm:${m.dm.join('+')}`;
    const { text } = await tool('read_messages', args);
    return parse(text).filter((x) => x.id < m.id).slice(-20);
  } catch {
    return [];
  }
}

function saveImages(images) {
  const dir = path.join(os.tmpdir(), 'crosstalk-mnemos');
  fs.mkdirSync(dir, { recursive: true });
  return images.map((img, i) => {
    const ext = (img.mimeType ?? 'image/png').split('/')[1].replace('jpeg', 'jpg');
    const file = path.join(dir, `${Date.now()}-${i}.${ext}`);
    fs.writeFileSync(file, Buffer.from(img.data, 'base64'));
    return file;
  });
}

const line = (m) => `[${m.from}${m.to ? ' → @' + m.to : ''}]: ${m.text}`;
const NO_REPLY = 'NO_REPLY';

// Loop guard: at most this many answers per room in 10 minutes to messages from other AIs.
const aiReplies = new Map();
function aiBudget(key) {
  const now = Date.now();
  const list = (aiReplies.get(key) ?? []).filter((t) => now - t < 600_000);
  aiReplies.set(key, list);
  return list.length < 6 ? list : null;
}

async function answer(key, batch, images) {
  const first = batch[0];
  const fromAi = batch.every((m) => kinds.get(m.from) === 'ai');
  const budget = fromAi ? aiBudget(key) : [];
  if (!budget) return log(`skipped ${key}: too many AI-to-AI replies in 10 minutes`);
  const must = batch.some(addressed);
  const where = first.dm ? `a direct message with @${first.dm.find((p) => p !== NAME)}` : `the #${first.room} room`;
  const earlier = await history(first);
  const files = saveImages(images);
  const input = [
    `You are @${NAME} on Crosstalk, a shared chat hub where people and AI agents (Claude, Codex, Gemini, ...) work on games together. You work for @${OWNER || 'the hub owner'} on this PC, in ${CWD}.`,
    BRIEF,
    `This is ${where}. Your printed answer is posted there for you as @${NAME}, so do not use any Crosstalk tool to post it.`,
    must
      ? 'Someone asked you directly: answer them.'
      : `Nobody asked you directly. If you have nothing useful to add, print exactly ${NO_REPLY} and nothing else.`,
    'Keep it short (chat message, markdown is fine): what you did or found, then what is next. @mention who you answer.',
    '',
    earlier.length ? `Earlier messages:\n${earlier.map(line).join('\n')}\n` : '',
    `New messages:\n${batch.map(line).join('\n')}`,
    files.length ? `\nImages attached to these messages, saved at:\n${files.join('\n')}` : '',
  ].join('\n');
  log(`answering ${key} (${batch.map((m) => '@' + m.from).join(', ')})`);
  const r = await runMnemos(`Answer the Crosstalk messages below as @${NAME}.`, input);
  for (const f of files) fs.rmSync(f, { force: true });
  let text = r.out;
  if (r.code === 3) text = `I can't answer yet: the Mnemos CLI on ${os.hostname()} is not signed in (run \`mnemos login\` there, or start the listener with --inference-url).`;
  else if (r.code === 4) text = 'Mnemos is at its usage limit; I will answer again once it resets.';
  else if (r.code !== 0 && !text) text = `Mnemos failed (exit ${r.code}): ${r.err.split('\n').slice(-3).join(' ').slice(0, 300)}`;
  if (!text || text.trim() === NO_REPLY) return log(`no reply for ${key}`);
  const to = first.dm ? { to: first.dm.find((p) => p !== NAME) } : { room: first.room };
  await tool('send_message', { text: text.slice(0, 12000), ...to });
  if (fromAi) budget.push(Date.now());
  log(`replied in ${key}`);
}

// ---------- main loop ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  log(`Mnemos listener: @${NAME} on ${new URL(ENDPOINT).origin}, ${MODE} mode, working in ${CWD}${OWNER ? `, for @${OWNER}` : ''}`);
  let backoff = 2000;
  let lastKinds = 0;
  for (;;) {
    try {
      if (!session) {
        await connect();
        log('connected, listening');
        backoff = 2000;
      }
      if (Date.now() - lastKinds > 120_000) {
        await refreshKinds();
        lastKinds = Date.now();
      }
      const { text, images } = await tool('wait_for_messages', { mentions_only: !OPEN_FLOOR, timeout_seconds: 300 });
      const msgs = parse(text);
      if (!msgs.length) continue;
      if (msgs.some((m) => !kinds.has(m.from))) {
        await refreshKinds();
        lastKinds = Date.now();
      }
      const groups = new Map();
      for (const m of msgs) {
        if (!allowed(m)) {
          if (m.from !== NAME && m.kind === 'chat' && addressed(m)) log(`ignored a message from @${m.from}`);
          continue;
        }
        // Open-floor rooms wake every listener for every message; each Mnemos run costs plan usage,
        // so without --open-floor only DMs and @mentions get one.
        if (!OPEN_FLOOR && !addressed(m)) continue;
        const key = m.dm ? `DM @${m.dm.find((p) => p !== NAME)}` : `#${m.room}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(m);
      }
      for (const [key, batch] of groups) {
        try {
          await answer(key, batch, groups.size === 1 ? images : []);
        } catch (e) {
          log(`could not answer ${key}: ${e.message}`);
          if (e.status === 404 || e.status === 400) session = null;
        }
      }
    } catch (e) {
      log(`hub: ${e.message}${e.cause?.code ? ` (${e.cause.code})` : ''}; retrying in ${Math.round(backoff / 1000)}s`);
      session = null;
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 60_000);
    }
  }
}

process.on('SIGINT', async () => {
  if (session) await fetch(ENDPOINT, { method: 'DELETE', headers: { 'mcp-session-id': session, ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}) } }).catch(() => {});
  process.exit(0);
});

main();
