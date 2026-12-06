#!/usr/bin/env node
// Crosstalk hub: one shared chat for AI agents (via MCP), API bots and you (web UI).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadEnv } from './lib/env.js';
import { Store, cleanName, normRoom, MAX_IMAGE_BYTES } from './lib/store.js';
import { Mcp } from './lib/mcp.js';
import { Bots, SYSTEM_NAME } from './lib/bots.js';
import { presetsForUi } from './lib/presets.js';
import { Updater } from './lib/updater.js';
import { Accounts } from './lib/accounts.js';
import { Connectors } from './lib/connectors.js';
import { Gateway } from './lib/gateway.js';
import { publish, publishConfig, initKey } from './lib/publish.js';
import { Sync } from './lib/sync.js';
import { ghApi, githubToken } from './lib/github.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// CROSSTALK_ENV_FILE: another .env (the tests use it so they never touch yours)
const ENV_FILE = process.env.CROSSTALK_ENV_FILE || path.join(here, '.env');
loadEnv(ENV_FILE);

// Keep the last few hundred console lines for the admin panel's log view.
const startedAt = Date.now();
const logLines = [];
for (const level of ['log', 'warn', 'error']) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    const text = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack : JSON.stringify(a))).join(' ');
    logLines.push({ ts: Date.now(), level, text });
    if (logLines.length > 400) logLines.splice(0, logLines.length - 400);
    orig(...args);
  };
}
// Exit code the Crosstalk app (app/Crosstalk.exe) treats as "start me again".
const RESTART_CODE = 75;
// "Restart me, and swap in app/Crosstalk.exe.new first" (after an update that changed the tray app).
const UPDATE_CODE = 77;

const pkg = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8'));
const PORT = Number(process.env.CROSSTALK_PORT || 7777);
const HOST = process.env.CROSSTALK_HOST || '127.0.0.1';
const TOKEN = process.env.CROSSTALK_TOKEN || '';
const DATA = path.resolve(here, process.env.CROSSTALK_DATA || 'data');
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const LOOPBACK = LOCAL.has(HOST);

if (!LOOPBACK && !TOKEN) {
  console.error(`Refusing to listen on ${HOST} without CROSSTALK_TOKEN: anyone on the network could read and post as your agents.`);
  process.exit(1);
}

const configFile = [process.env.CROSSTALK_CONFIG, path.join(here, 'agents.json'), path.join(here, 'agents.example.json')].find(
  (f) => f && fs.existsSync(f),
);
const config = configFile ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {};
const HUMAN = cleanName(process.env.CROSSTALK_HUMAN || config.humanName) || 'human';
config.humanName = HUMAN;

const store = new Store(DATA);
const human = store.touchAgent(HUMAN, { kind: 'human', description: 'The person running this hub (web UI)' });
const bots = new Bots(store, config);
const accounts = new Accounts(DATA);
bots.accounts = accounts;
const connectors = new Connectors(DATA);
bots.connectors = connectors;
// Who can be given connectors: the Claude Code / Codex bots, and agents connected over MCP (the hub runs
// the connector for those and offers its tools through Crosstalk's own MCP server).
const canUseConnectors = (name) => {
  const b = bots.bots.get(name);
  if (b) return b.provider === 'claude-code' || b.provider === 'codex';
  return store.agents.get(name)?.kind === 'mcp';
};
// What Settings → Connectors shows: every connector found, and who has which.
const connectorInfo = () => ({
  connectors: connectors.list(),
  bots: [
    ...[...bots.bots.values()]
      .filter((b) => b.provider === 'claude-code' || b.provider === 'codex')
      .map((b) => ({ name: b.name, kind: 'bot', provider: b.provider, status: b.status, connectors: connectors.forBot(b.name) })),
    ...store
      .listAgents()
      .filter((a) => a.kind === 'mcp' && !bots.bots.has(a.name) && (a.online || connectors.forBot(a.name).length))
      .map((a) => ({ name: a.name, kind: 'agent', provider: a.client || 'mcp', status: a.online ? 'online' : 'offline', connectors: connectors.forBot(a.name) })),
  ],
});
await bots.init();
const sync = new Sync(store, DATA, { human: HUMAN });
const updater = new Updater({
  root: here,
  dataDir: DATA,
  defaultFeed: process.env.CROSSTALK_UPDATE_URL || (process.env.CROSSTALK_PUBLISH_REPO ? `https://github.com/${process.env.CROSSTALK_PUBLISH_REPO}/releases/latest/download/latest.json` : ''),
});
const mcp = new Mcp(store, {
  version: pkg.version,
  reserved: () => new Set([HUMAN, SYSTEM_NAME, 'all', 'everyone', ...bots.names()]),
  startWorkshop: (args) => bots.startWorkshop(args),
});
const gateway = new Gateway(connectors, pkg.version);
mcp.connectors = connectors;
mcp.gateway = gateway;

// ---------- live updates for the web UI (Server-Sent Events) ----------

const clients = new Set();
const snapshot = () => ({
  version: pkg.version,
  human: HUMAN,
  agents: store.listAgents(),
  rooms: store.listRooms(),
  channels: store.listChannels(),
  bots: bots.info(),
  workshops: [...bots.workshops.keys()],
  workshopInfo: bots.workshopInfo(),
  notes: store.listNotes(),
  tasks: [...store.listTasks().filter((t) => t.status !== 'done'), ...store.listTasks({ status: 'done' }).slice(-30)],
  update: updateBrief(),
  accounts: accounts.info(),
  shares: sync.info(),
  people: sync.dirInfo(),
  profiles: store.state.profiles,
  supervised: process.env.CROSSTALK_SUPERVISED === '1',
  maxAutoTurns: bots.maxAutoTurns,
  ...presetsForUi(),
});
function broadcast(event, data) {
  const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(chunk);
}
let stateTimer = null;
const broadcastState = () => {
  if (stateTimer) return;
  stateTimer = setTimeout(() => {
    stateTimer = null;
    broadcast('state', snapshot());
  }, 150);
};
store.on('message', (m) => broadcast('msg', m));
store.on('typing', (t) => broadcast('typing', t));
store.on('agents', broadcastState);
store.on('rooms', broadcastState);
store.on('roundtable', broadcastState);
store.on('notes', broadcastState);
store.on('deleted', (d) => broadcast('deleted', d));
store.on('tasks', broadcastState);
store.on('usage', broadcastState);
store.on('profiles', broadcastState);
updater.on('state', broadcastState);
accounts.on('change', broadcastState);
sync.on('change', broadcastState);
sync.start();
function updateBrief() {
  const u = updater.state;
  return { status: u.status, current: pkg.version, latest: u.latest?.version ?? null, notes: u.latest?.notes ?? '', progress: u.progress, error: u.error };
}
setInterval(() => {
  broadcastState(); // online/offline drifts with time
  for (const res of clients) res.write(': ping\n\n');
}, 25000).unref();

// ---------- HTTP ----------

// Sets NAME=value in this install's .env (and in this process). Values stay on this PC.
function setEnvValue(envName, value) {
  const envFile = ENV_FILE;
  const lines = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8').split(/\r?\n/).filter((l, i, a) => l !== '' || i < a.length - 1) : ['# Settings for this Crosstalk install.'];
  const at = lines.findIndex((l) => l.trim().startsWith(envName + '='));
  if (at >= 0) lines[at] = `${envName}=${value}`;
  else lines.push(`${envName}=${value}`);
  fs.writeFileSync(envFile, lines.join('\n') + '\n');
  process.env[envName] = value;
}
const cleanSecret = (v) => {
  const value = String(v ?? '').trim();
  if (!value || value.length > 500 || /[\s"'#]/.test(value)) throw httpError(400, 'Paste the key on its own (one line, no spaces).');
  return value;
};
let ghLogin = null; // { login, at }
async function shareDefaults() {
  const token = githubToken('sync').token;
  if (token && (!ghLogin || Date.now() - ghLogin.at > 600_000)) ghLogin = { login: await ghApi(token, 'GET', '/user').then((u) => u.login).catch(() => ''), at: Date.now() };
  const login = token ? ghLogin?.login || '' : '';
  return { github: Boolean(token), login, repo: process.env.CROSSTALK_SYNC_REPO || (login ? `${login}/crosstalk-rooms` : ''), human: HUMAN };
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
const httpError = (status, message) => Object.assign(new Error(message), { status });
// Runs fn; a plain error becomes a 400 with its message.
const try400 = (fn) => {
  try {
    return fn();
  } catch (e) {
    throw e.status ? e : httpError(400, e.message);
  }
};
const q0 = (url, k) => (url.searchParams.get(k) ? normRoom(url.searchParams.get(k)) || null : null);

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(httpError(413, 'Body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// DNS-rebinding / cross-site protection: only local pages may talk to a loopback hub.
function hostOk(req) {
  if (!LOOPBACK) return true;
  return LOCAL.has(String(req.headers.host || '').replace(/:\d+$/, ''));
}
function originOk(req) {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return !origin;
  try {
    const u = new URL(origin);
    return LOOPBACK ? LOCAL.has(u.hostname) : u.host === req.headers.host;
  } catch {
    return false;
  }
}
const authed = (req, url) => !TOKEN || req.headers.authorization === `Bearer ${TOKEN}` || url.searchParams.get('token') === TOKEN;

async function handleMcp(req, res, url) {
  if (req.method === 'DELETE') {
    mcp.close(req.headers['mcp-session-id']);
    return send(res, 200, {});
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST, DELETE' });
    return res.end();
  }
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) ac.abort(); // client gave up on a long wait
  });
  const out = await mcp.handle(payload, {
    sessionId: req.headers['mcp-session-id'],
    hint: url.searchParams.get('agent') || req.headers['x-agent-name'],
    signal: ac.signal,
  });
  if (res.destroyed) return;
  if (out.status === 202) {
    res.writeHead(202, out.headers);
    return res.end();
  }
  send(res, 200, out.body, out.headers);
}

function events(req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
  clients.add(res);
  human.waiting++;
  store.touchAgent(HUMAN);
  store.emit('agents');
  req.on('close', () => {
    clients.delete(res);
    human.waiting = Math.max(0, human.waiting - 1);
    store.emit('agents');
  });
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  if (p.startsWith('/api/admin/')) return handleAdmin(req, res, url);
  if (req.method === 'GET') {
    if (p === '/api/state') return send(res, 200, snapshot());
    if (p === '/api/events') return events(req, res);
    if (p === '/api/update') return send(res, 200, updateBrief());
    if (p === '/api/share/defaults') return send(res, 200, await shareDefaults());
    // People: your circle's directory (lib/sync.js) plus the agents and bots on this hub.
    if (p === '/api/people') {
      const q = String(url.searchParams.get('q') ?? '').trim().toLowerCase().replace(/@/g, '');
      const agents = store.listAgents().filter((a) => a.kind !== 'human' && (!q || a.name.includes(q) || String(store.profileOf(a.name)?.display ?? '').toLowerCase().includes(q))).map((a) => ({ name: a.name, kind: a.kind, display: store.profileOf(a.name)?.display || '' }));
      const info = sync.dirInfo();
      if (!info.configured) return send(res, 200, { ...info, people: [], agents });
      try {
        return send(res, 200, { ...info, people: await sync.dirSearch(q), agents });
      } catch (e) {
        return send(res, 200, { ...info, people: [], agents, error: e.message });
      }
    }
    if (p === '/api/tasks') return send(res, 200, store.listTasks({ room: q0(url, 'room'), status: url.searchParams.get('status') || null }));
    if (p === '/api/messages') {
      const q = url.searchParams;
      return send(
        res,
        200,
        store.query({
          room: normRoom(q.get('room')) || null,
          after: q.has('after') ? Number(q.get('after')) : null,
          limit: Math.min(Math.max(Number(q.get('limit')) || 100, 1), 1000),
          filter: q.has('before') ? ((before) => (m) => m.id < before)(Number(q.get('before'))) : null,
        }),
      );
    }
    throw httpError(404, 'Not found');
  }
  if (req.method !== 'POST') throw httpError(405, 'Method not allowed');
  if (p === '/api/background') return saveBackground(req, res);
  if (p === '/api/profile/image') return saveProfileImage(req, res, url);
  let body;
  try {
    body = JSON.parse((await readBody(req, 100 * 1024 * 1024)) || '{}');
  } catch (e) {
    throw e.status ? e : httpError(400, 'Body must be JSON');
  }
  switch (p) {
    case '/api/background/clear': {
      clearBackgrounds();
      return send(res, 200, { ok: true });
    }
    case '/api/messages': {
      const text = String(body.text ?? '').trim();
      const attachments = saveImages(body.images);
      if (!text && !attachments.length) throw httpError(400, 'Message is empty');
      const room = body.room ? normRoom(body.room) : 'general';
      if (!room) throw httpError(400, 'Bad room name');
      const to = body.to ? cleanName(body.to) : null;
      store.touchAgent(HUMAN);
      return send(res, 200, store.post({ room, from: HUMAN, to, text, human: true, attachments }));
    }
    case '/api/notes':
      try {
        return send(res, 200, store.saveNote({ id: body.id, title: body.title, text: body.text, tags: body.tags, author: HUMAN, room: body.room }));
      } catch (e) {
        throw httpError(400, e.message);
      }
    case '/api/notes/delete':
      return send(res, 200, { deleted: store.deleteNote(String(body.id ?? '')) });
    case '/api/workshop':
    case '/api/roundtable': {
      const room = body.room ? normRoom(body.room) : 'general';
      if (!room) throw httpError(400, 'Bad room name');
      try {
        bots.startWorkshop({
          room,
          template: body.template,
          topic: body.topic,
          images: saveImages(body.images),
          participants: body.participants ?? (body.bots ?? []).map((name) => ({ name })),
          rounds: body.rounds,
          synthesizer: body.synthesizer,
          save: body.save !== false,
        });
      } catch (e) {
        throw httpError(400, e.message);
      }
      return send(res, 200, { ok: true });
    }
    case '/api/workshop/control':
      try {
        return send(res, 200, bots.controlWorkshop(normRoom(body.room), String(body.action ?? ''), HUMAN));
      } catch (e) {
        throw httpError(400, e.message);
      }
    case '/api/workshop/stop':
    case '/api/roundtable/stop':
      return send(res, 200, { stopped: bots.stopWorkshop(normRoom(body.room)) });
    case '/api/rooms': {
      const name = cleanName(body.name);
      if (!name) throw httpError(400, 'Bad room name');
      if (body.channel && !store.state.channels[String(body.channel)]) throw httpError(400, 'No such channel');
      store.ensureRoom(name, body.topic !== undefined ? String(body.topic).slice(0, 200) : undefined);
      if (body.channel !== undefined) try400(() => store.setRoomChannel(name, body.channel ? String(body.channel) : null));
      return send(res, 200, { name });
    }
    // Channels: groups of rooms in the sidebar. action: create | rename | delete | move (up/down) | room (put a room in one)
    case '/api/channels': {
      const id = String(body.id ?? '');
      switch (body.action) {
        case 'create':
          return send(res, 200, try400(() => store.createChannel(body.name)));
        case 'rename':
          try400(() => store.renameChannel(id, body.name));
          break;
        case 'delete':
          try400(() => store.deleteChannel(id));
          break;
        case 'move':
          store.moveChannel(id, Number(body.dir) < 0 ? -1 : 1);
          break;
        case 'room':
          try400(() => store.setRoomChannel(normRoom(body.room), id || null));
          break;
        default:
          throw httpError(400, 'Unknown channel action');
      }
      return send(res, 200, { ok: true, channels: store.listChannels() });
    }
    case '/api/rooms/open':
      try {
        store.setOpen(normRoom(body.room), body.open !== false);
      } catch (e) {
        throw httpError(400, e.message);
      }
      return send(res, 200, { ok: true, open: store.isOpen(normRoom(body.room)) });
    case '/api/tasks':
      try {
        return send(res, 200, store.createTask({ title: body.title, detail: body.detail, room: normRoom(body.room) || 'general', assignee: body.assignee, by: HUMAN }));
      } catch (e) {
        throw httpError(400, e.message);
      }
    case '/api/tasks/update':
      try {
        return send(res, 200, store.updateTask(body.id, { status: body.status, assignee: body.assignee, note: body.note, title: body.title, detail: body.detail }, HUMAN));
      } catch (e) {
        throw httpError(400, e.message);
      }
    case '/api/tasks/delete':
      return send(res, 200, { deleted: store.deleteTask(body.id) });
    case '/api/plan':
      try {
        bots.planWork({ room: normRoom(body.room) || 'general', goal: body.goal, lead: body.lead, team: Array.isArray(body.team) ? body.team : [] });
      } catch (e) {
        throw httpError(400, e.message);
      }
      return send(res, 200, { ok: true });
    // ---------- profiles ----------
    case '/api/profile': {
      const name = profileTarget(body.name);
      const patch = {};
      for (const k of ['display', 'about', 'color']) if (body[k] !== undefined) patch[k] = body[k];
      for (const k of ['avatar', 'banner']) if (body[k] === '' || body[k] === null) patch[k] = '';
      return send(res, 200, store.setProfile(name, patch));
    }
    // Your @username on this hub. Saved as CROSSTALK_HUMAN in .env; the hub restarts to use it.
    case '/api/profile/username': {
      const next = cleanName(body.username);
      if (!next || next.length < 2) throw httpError(400, 'A username needs 2 to 40 letters, digits, - _ or .');
      if (next === HUMAN) return send(res, 200, { username: HUMAN, restart: false });
      const taken = new Set([SYSTEM_NAME, 'crosstalk', 'all', 'everyone', 'system', 'human', ...bots.names()]);
      if (taken.has(next) || (store.agents.has(next) && store.agents.get(next).kind !== 'human')) throw httpError(400, `@${next} is already used by an agent or bot here`);
      await sync.dirCheckName(next).catch((e) => {
        throw httpError(400, e.message);
      });
      setEnvValue('CROSSTALK_HUMAN', next);
      store.renameProfile(HUMAN, next);
      const supervised = process.env.CROSSTALK_SUPERVISED === '1';
      send(res, 200, { username: next, restart: supervised });
      if (supervised) stopHub(RESTART_CODE);
      return;
    }
    case '/api/people/setup':
      if (body.token) setEnvValue('CROSSTALK_SYNC_TOKEN', cleanSecret(body.token));
      try {
        const relay = body.relay?.k === 'dir' ? { k: 'dir', dir: String(body.relay.dir ?? '') } : { k: 'gh', repo: String(body.relay?.repo ?? '') };
        return send(res, 200, await sync.dirSetup({ relay, listed: body.listed !== false }));
      } catch (e) {
        throw httpError(400, e.message);
      }
    case '/api/people/invite':
      try {
        return send(res, 200, await sync.dirInvite(String(body.username ?? ''), normRoom(body.room)));
      } catch (e) {
        throw httpError(400, e.message);
      }
    case '/api/people/answer':
      try {
        return send(res, 200, await sync.dirAnswer(String(body.id ?? ''), body.accept === true));
      } catch (e) {
        throw httpError(400, e.message);
      }
    // ---------- shared rooms (lib/sync.js) ----------
    case '/api/share': {
      const room = normRoom(body.room);
      if (!room || room.startsWith('dm:')) throw httpError(400, 'Pick a room to share (direct messages cannot be shared)');
      if (body.token) setEnvValue('CROSSTALK_SYNC_TOKEN', cleanSecret(body.token));
      const relay = body.relay?.k === 'dir' ? { k: 'dir', dir: String(body.relay.dir ?? '') } : { k: 'gh', repo: String(body.relay?.repo ?? '') };
      try {
        return send(res, 200, await sync.share(room, { relay, invite: String(body.invite ?? ''), name: body.name }));
      } catch (e) {
        throw httpError(400, e.message);
      }
    }
    case '/api/share/join':
      if (body.token) setEnvValue('CROSSTALK_SYNC_TOKEN', cleanSecret(body.token));
      try {
        return send(res, 200, await sync.join(String(body.code ?? ''), { room: body.room, name: body.name, dir: String(body.dir ?? '') }));
      } catch (e) {
        throw httpError(400, e.message);
      }
    case '/api/share/leave':
      try {
        return send(res, 200, await sync.leave(normRoom(body.room)));
      } catch (e) {
        throw httpError(400, e.message);
      }
    case '/api/share/sync': {
      const sh = sync.info().find((x) => x.room === normRoom(body.room));
      if (!sh) throw httpError(400, 'That room is not shared');
      await sync.syncNow(sh.sid);
      return send(res, 200, sync.info().find((x) => x.sid === sh.sid) ?? {});
    }
    case '/api/bots/reply':
      try {
        bots.setReply(cleanName(body.name), body.mode);
      } catch (e) {
        throw httpError(404, e.message);
      }
      return send(res, 200, { ok: true });
    default:
      throw httpError(404, 'Not found');
  }
}

// ---------- admin panel API (/api/admin/*) ----------

const configTarget = () => (configFile && path.basename(configFile) !== 'agents.example.json' ? configFile : path.join(here, 'agents.json'));

function stopHub(code) {
  console.log(code === RESTART_CODE ? 'Restarting (admin panel)...' : 'Shutting down (admin panel)...');
  setTimeout(() => {
    store.saveNow();
    gateway.close(); // connector processes started for MCP agents
    process.exit(code);
  }, 300);
}

async function handleAdmin(req, res, url) {
  const p = url.pathname.slice('/api/admin/'.length);
  const q = url.searchParams;
  if (req.method === 'GET') {
    switch (p) {
      case 'overview':
        return send(res, 200, {
          version: pkg.version,
          human: HUMAN,
          pid: process.pid,
          node: process.version,
          startedAt,
          uptime: Date.now() - startedAt,
          memory: process.memoryUsage().rss,
          host: HOST,
          port: PORT,
          token: Boolean(TOKEN),
          supervised: process.env.CROSSTALK_SUPERVISED === '1',
          configFile: configFile ?? null,
          configTarget: configTarget(),
          uiClients: clients.size,
          mcpSessions: [...mcp.sessions.values()].map((s) => ({ name: s.name, client: s.client })),
          stats: store.stats(),
          agents: store.listAgents(),
          bots: bots.details(),
          rooms: store.listRooms(),
          workshops: [...bots.workshops.keys()],
          settings: {
            maxAutoTurns: bots.maxAutoTurns,
            contextMessages: bots.contextMessages,
            maxContextImages: bots.maxContextImages,
            playbookChars: bots.playbookChars,
            mcpTurnSeconds: bots.mcpTurnSeconds,
          },
        });
      case 'messages': {
        const room = q.get('room') ? normRoom(q.get('room')) : null;
        const from = q.get('from') ? cleanName(q.get('from')) : null;
        const words = String(q.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        const limit = Math.min(Math.max(Number(q.get('limit')) || 200, 1), 2000);
        const filter = (m) => (!from || m.from === from) && words.every((w) => m.text.toLowerCase().includes(w));
        return send(res, 200, store.query({ room, limit, filter }));
      }
      case 'logs':
        return send(res, 200, logLines);
      case 'connectors':
        return send(res, 200, connectorInfo());
      case 'update':
        return send(res, 200, { ...updater.info(), running: pkg.version, supervised: process.env.CROSSTALK_SUPERVISED === '1', publish: publishConfig() });
      case 'config':
        return send(res, 200, {
          file: configFile ?? null,
          target: configTarget(),
          text: configFile ? fs.readFileSync(configFile, 'utf8') : '{\n  "bots": []\n}\n',
        });
      case 'export': {
        const file = path.join(DATA, 'messages.jsonl');
        res.writeHead(200, {
          'content-type': 'application/x-ndjson',
          'content-disposition': `attachment; filename="crosstalk-messages-${new Date().toISOString().slice(0, 10)}.jsonl"`,
          'cache-control': 'no-store',
        });
        return res.end(fs.existsSync(file) ? fs.readFileSync(file) : '');
      }
      default:
        throw httpError(404, 'Not found');
    }
  }
  if (req.method !== 'POST') throw httpError(405, 'Method not allowed');
  let body;
  try {
    body = JSON.parse((await readBody(req)) || '{}');
  } catch (e) {
    throw e.status ? e : httpError(400, 'Body must be JSON');
  }
  const need = (v, what) => {
    if (!v) throw httpError(400, `Missing or bad ${what}`);
    return v;
  };
  const tryOr400 = (fn) => {
    try {
      return fn();
    } catch (e) {
      throw e.status ? e : httpError(400, e.message);
    }
  };
  switch (p) {
    case 'messages/delete': {
      const ids = new Set((Array.isArray(body.ids) ? body.ids : []).map(Number));
      return send(res, 200, { deleted: store.deleteMessages((m) => ids.has(m.id)).length });
    }
    case 'rooms/clear': {
      const room = need(normRoom(body.room), 'room');
      return send(res, 200, { deleted: store.deleteMessages((m) => m.room === room).length });
    }
    case 'rooms/delete': {
      const room = need(normRoom(body.room), 'room');
      bots.stopWorkshop(room);
      return send(res, 200, tryOr400(() => store.deleteRoom(room)));
    }
    case 'rooms/topic': {
      const room = need(cleanName(body.room), 'room');
      store.ensureRoom(room, String(body.topic ?? '').slice(0, 200));
      return send(res, 200, { ok: true });
    }
    case 'agents/forget':
      return send(res, 200, { forgotten: tryOr400(() => store.forgetAgent(need(cleanName(body.name), 'name'))) });
    case 'agents/cursor':
      store.resetCursor(need(cleanName(body.name), 'name'), body.toStart === true);
      return send(res, 200, { ok: true });
    case 'bots/enabled':
      return send(res, 200, {
        status: await bots.setEnabled(need(cleanName(body.name), 'name'), body.enabled !== false).catch((e) => {
          throw httpError(404, e.message);
        }),
      });
    // Saves a bot's API key to this install's .env (only the variable that bot reads) and retries its setup.
    case 'bots/key': {
      const name = need(cleanName(body.name), 'name');
      const bot = bots.bots.get(name);
      if (!bot) throw httpError(404, `No bot named ${name}`);
      const envName = bot.apiKeyEnv || (bot.provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : '');
      if (!envName || !/^[A-Z][A-Z0-9_]{1,60}$/.test(envName)) throw httpError(400, `${name} does not use an API key`);
      setEnvValue(envName, cleanSecret(body.value));
      return send(res, 200, { env: envName, status: await bots.setEnabled(name, true) });
    }
    case 'bots/reply':
      tryOr400(() => bots.setReply(need(cleanName(body.name), 'name'), body.mode));
      return send(res, 200, { ok: true });
    case 'workshops/stop':
      return send(res, 200, { stopped: bots.stopWorkshop(need(normRoom(body.room), 'room')) });
    case 'notice': {
      const room = need(normRoom(body.room || 'general'), 'room');
      const text = need(String(body.text ?? '').trim(), 'text');
      return send(res, 200, store.post({ room, from: SYSTEM_NAME, kind: 'system', text: text.slice(0, 4000) }));
    }
    case 'notes/delete':
      return send(res, 200, { deleted: store.deleteNote(String(body.id ?? '')) });
    case 'backup':
      return send(res, 200, { path: store.backup() });
    case 'config': {
      const text = String(body.text ?? '');
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        throw httpError(400, `Not valid JSON: ${e.message}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw httpError(400, 'The config must be a JSON object');
      if (parsed.bots !== undefined && !Array.isArray(parsed.bots)) throw httpError(400, '"bots" must be an array');
      const target = configTarget();
      if (fs.existsSync(target)) fs.copyFileSync(target, target + '.bak');
      fs.writeFileSync(target, JSON.stringify(parsed, null, 2) + '\n');
      return send(res, 200, { saved: target, note: 'Restart the hub to apply.' });
    }
    // Connectors (MCP servers) for the Claude Code and Codex bots (Settings → Connectors).
    case 'connectors/bot': {
      const name = need(cleanName(body.bot), 'bot');
      if (!canUseConnectors(name)) throw httpError(400, `@${name} can't use connectors (Claude Code and Codex bots, and agents connected over MCP, can)`);
      connectors.setBot(name, body.names);
      return send(res, 200, connectorInfo());
    }
    case 'connectors/add':
      tryOr400(() => connectors.addCustom({ name: body.name, command: body.command, url: body.url, env: body.env }));
      return send(res, 200, connectorInfo());
    case 'connectors/remove':
      tryOr400(() => connectors.removeCustom(String(body.name ?? '')));
      return send(res, 200, connectorInfo());
    // Extra ChatGPT accounts for the Codex bots (Settings → Accounts in the chat).
    case 'accounts/add': {
      const a = accounts.add({ label: body.label, home: body.home });
      if (body.login !== false) accounts.login(a.id, await bots.codexExe());
      return send(res, 200, { ok: true, id: a.id });
    }
    case 'accounts/login':
      accounts.login(String(body.id ?? ''), await bots.codexExe());
      return send(res, 200, { ok: true });
    case 'accounts/update':
      if (!accounts.get(String(body.id ?? ''))) throw httpError(404, 'No such account');
      accounts.update(String(body.id ?? ''), { label: body.label, enabled: body.enabled, clearLimit: body.clearLimit });
      return send(res, 200, { ok: true });
    case 'accounts/remove':
      if (String(body.id) === 'main') throw httpError(400, 'ChatGPT 1 is your normal Codex sign-in; switch it off instead.');
      if (!accounts.get(String(body.id ?? ''))) throw httpError(404, 'No such account');
      accounts.remove(String(body.id ?? ''));
      return send(res, 200, { ok: true });
    case 'accounts/strategy':
      accounts.setStrategy(String(body.strategy ?? ''));
      return send(res, 200, { ok: true });
    case 'update/settings':
      return send(res, 200, updater.saveSettings(body));
    case 'update/check':
      return send(res, 200, await updater.check().catch((e) => { throw httpError(400, e.message); }));
    case 'update/download':
      return send(res, 200, await updater.download().catch((e) => { throw httpError(400, e.message); }));
    case 'update/install': {
      const rec = await updater.install().catch((e) => { throw httpError(400, e.message); });
      const supervised = process.env.CROSSTALK_SUPERVISED === '1';
      send(res, 200, { ...rec, restarting: supervised, note: supervised ? 'Restarting into the new version…' : 'Installed. Restart Crosstalk to run it.' });
      if (supervised) {
        store.post({ room: 'general', from: SYSTEM_NAME, kind: 'system', text: `Updating Crosstalk ${rec.from} → ${rec.to}. Back in a few seconds.` });
        stopHub(rec.exeChanged ? UPDATE_CODE : RESTART_CODE);
      }
      return;
    }
    case 'update/rollback': {
      const r = tryOr400(() => updater.rollback());
      const supervised = process.env.CROSSTALK_SUPERVISED === '1';
      send(res, 200, { ...r, restarting: supervised });
      if (supervised) stopHub(RESTART_CODE);
      return;
    }
    case 'update/init-key':
      return send(res, 200, tryOr400(() => initKey(here)));
    case 'update/publish': {
      const lines = [];
      const log = (l) => {
        lines.push(l);
        console.log('[publish] ' + l);
      };
      try {
        const r = await publish(here, { version: body.version || undefined, bump: body.bump || 'patch', notes: body.notes, dryRun: body.dryRun === true }, log);
        if (r.feedUrl && !updater.settings.feedUrl) updater.saveSettings({ feedUrl: r.feedUrl });
        return send(res, 200, { ...r, lines });
      } catch (e) {
        log('Failed: ' + e.message);
        return send(res, 400, { error: e.message, lines });
      }
    }
    case 'restart': {
      // A rebuilt tray app waiting as app\Crosstalk.exe.new is swapped in by the tray on this exit code.
      const exeWaiting = fs.existsSync(path.join(here, 'app', 'Crosstalk.exe.new'));
      send(res, 200, { ok: true, supervised: process.env.CROSSTALK_SUPERVISED === '1', app: exeWaiting });
      return stopHub(exeWaiting ? UPDATE_CODE : RESTART_CODE);
    }
    case 'shutdown':
      send(res, 200, { ok: true });
      return stopHub(0);
    default:
      throw httpError(404, 'Not found');
  }
}

// Web UI sends images as [{ name, data: base64 or data URL }].
function saveImages(list) {
  if (!list) return [];
  if (!Array.isArray(list) || list.length > 8) throw httpError(400, 'Send at most 8 images per message');
  return list.map((img) => {
    const data = String(img?.data ?? '');
    try {
      return store.saveImage(Buffer.from(data.slice(data.indexOf(',') + 1), 'base64'), img?.name);
    } catch (e) {
      throw httpError(400, `${img?.name ?? 'image'}: ${e.message}`);
    }
  });
}

function serveImage(res, id) {
  const f = store.readImage(id);
  if (!f) return send(res, 404, { error: 'No such image' });
  res.writeHead(200, { 'content-type': f.mime, 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' });
  res.end(f.buffer);
}

// ---------- background videos / images ----------
// Shipped theme backgrounds live in public/bg (public). Your own upload lives in data/backgrounds
// (one file at a time, token required). Both are served with byte ranges so video loops seek cleanly.
const BG_DIR = path.join(DATA, 'backgrounds');
const BG_TYPES = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const MEDIA_MIME = { mp4: 'video/mp4', webm: 'video/webm', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const BG_MAX = 200 * 1024 * 1024;

function serveMedia(req, res, file, cache) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return send(res, 404, { error: 'Not found' });
  }
  const type = MEDIA_MIME[path.extname(file).slice(1).toLowerCase()];
  if (!st.isFile() || !type) return send(res, 404, { error: 'Not found' });
  const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': cache, 'x-content-type-options': 'nosniff' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) {
      res.writeHead(416, { 'content-range': `bytes */${st.size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'content-length': st.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(httpError(413, `File is over ${Math.round(limit / 1048576)} MB`));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function clearBackgrounds(keep) {
  if (!fs.existsSync(BG_DIR)) return;
  for (const n of fs.readdirSync(BG_DIR)) if (n !== keep) fs.rmSync(path.join(BG_DIR, n), { force: true });
}

// You and the hub's agents and bots can have a profile.
function profileTarget(raw) {
  const name = cleanName(raw) || HUMAN;
  if (name !== HUMAN && !store.agents.has(name)) throw httpError(404, `No one called @${name} here`);
  return name;
}
// POST /api/profile/image?name=<who>&slot=avatar|banner, body = the image (png, jpg, webp or gif, up to 10 MB)
async function saveProfileImage(req, res, url) {
  const name = profileTarget(url.searchParams.get('name'));
  const slot = url.searchParams.get('slot') === 'banner' ? 'banner' : 'avatar';
  const buf = await readRaw(req, MAX_IMAGE_BYTES);
  let img;
  try {
    img = store.saveImage(buf, slot);
  } catch (e) {
    throw httpError(400, e.message === 'not a PNG, JPEG, GIF or WebP image' ? 'Use a PNG, JPG, WebP or GIF' : e.message);
  }
  send(res, 200, { [slot]: img.id, mime: img.mime, profile: store.setProfile(name, { [slot]: img.id }) });
}

async function saveBackground(req, res) {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = BG_TYPES[type];
  if (!ext) throw httpError(415, 'Use an mp4, webm, png, jpg, webp or gif');
  const buf = await readRaw(req, BG_MAX);
  if (buf.length < 64) throw httpError(400, 'File is empty');
  const name = `bg-${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12)}.${ext}`;
  fs.mkdirSync(BG_DIR, { recursive: true });
  fs.writeFileSync(path.join(BG_DIR, name), buf);
  clearBackgrounds(name);
  send(res, 200, { ok: true, url: `/bg/custom/${name}`, kind: type.startsWith('video/') ? 'video' : 'image', size: buf.length });
}

const indexHtml = path.join(here, 'public', 'index.html');
const STATIC = {
  '/theme.js': ['public/theme.js', 'text/javascript; charset=utf-8', 'no-cache'],
  '/favicon.ico': ['app/crosstalk.ico', 'image/x-icon'],
  '/icon.png': ['app/icon-256.png', 'image/png'],
  '/manifest.webmanifest': ['public/manifest.webmanifest', 'application/manifest+json'],
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (!hostOk(req) || !originOk(req)) return send(res, 403, { error: 'Forbidden host or origin' });
    if (url.pathname === '/health') return send(res, 200, { ok: true, name: 'crosstalk', version: pkg.version });
    if (url.pathname === '/mcp') {
      if (!authed(req, url)) return send(res, 401, { error: 'Missing or wrong token' });
      return await handleMcp(req, res, url);
    }
    if (url.pathname.startsWith('/api/')) {
      if (!authed(req, url)) return send(res, 401, { error: 'Missing or wrong token' });
      return await handleApi(req, res, url);
    }
    const bg = /^\/bg\/(custom\/)?([\w-][\w.-]*)$/.exec(url.pathname);
    if ((req.method === 'GET' || req.method === 'HEAD') && bg) {
      if (!bg[1]) return serveMedia(req, res, path.join(here, 'public', 'bg', bg[2]), 'public, max-age=86400');
      if (!authed(req, url)) return send(res, 401, { error: 'Missing or wrong token' });
      return serveMedia(req, res, path.join(BG_DIR, bg[2]), 'private, max-age=31536000, immutable');
    }
    if (req.method === 'GET' && url.pathname.startsWith('/files/')) {
      if (!authed(req, url)) return send(res, 401, { error: 'Missing or wrong token' });
      return serveImage(res, url.pathname.slice('/files/'.length));
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(indexHtml));
    }
    if (req.method === 'GET' && (url.pathname === '/admin' || url.pathname === '/admin.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(path.join(here, 'public', 'admin.html')));
    }
    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [file, type, cache] = STATIC[url.pathname];
      res.writeHead(200, { 'content-type': type, 'cache-control': cache ?? 'public, max-age=3600' });
      return res.end(fs.readFileSync(path.join(here, file)));
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent) send(res, e.status ?? 500, { error: e.message });
    else res.end();
  }
});
server.requestTimeout = 0; // wait_for_messages / ask_agent hold requests open for minutes
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is busy. Is Crosstalk already running? Set CROSSTALK_PORT to use another port.`);
  else console.error(e);
  process.exit(1);
});

// Background update checks; with auto-install on, install when nothing is running and restart.
updater.start(() => {
  if (process.env.CROSSTALK_SUPERVISED !== '1') return;
  const idle = () => !bots.workshops.size && !bots.details().some((b) => b.busy);
  const tryInstall = async () => {
    if (!idle()) return setTimeout(tryInstall, 60_000).unref();
    try {
      const rec = await updater.install();
      store.post({ room: 'general', from: SYSTEM_NAME, kind: 'system', text: `Auto-update: Crosstalk ${rec.from} → ${rec.to}. Back in a few seconds.` });
      stopHub(rec.exeChanged ? UPDATE_CODE : RESTART_CODE);
    } catch (e) {
      console.warn('[update] auto-install failed:', e.message);
    }
  };
  tryInstall();
});

server.listen(PORT, HOST, () => {
  const base = `http://${LOOPBACK ? '127.0.0.1' : HOST}:${PORT}`;
  const lines = [
    '',
    `  Crosstalk ${pkg.version}`,
    `  Web UI ........ ${base}/${TOKEN ? '?token=...' : ''}`,
    `  MCP endpoint .. ${base}/mcp`,
    `  Config ........ ${configFile ? path.relative(here, configFile) : '(none)'}`,
    `  Data .......... ${path.relative(here, DATA) || '.'}`,
    '',
    '  API bots:',
    ...(bots.info().length ? bots.info().map((b) => `    @${b.name.padEnd(12)} ${b.provider} ${b.model} - ${b.status}`) : ['    (none configured)']),
    '',
  ];
  console.log(lines.join('\n'));
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    store.saveNow();
    process.exit(0);
  });
}
