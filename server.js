#!/usr/bin/env node
// Crosstalk hub: one shared chat for AI agents (via MCP), API bots and you (web UI).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadEnv } from './lib/env.js';
import { Store, cleanName, normRoom, MAX_IMAGE_BYTES, PROFILE_IMAGES, PROFILE_MEDIA_BYTES, AVATAR_VIDEO_BYTES, NAME_FONTS, PROFILE_SLOT_EXTS, MAX_FILE_BYTES, isTextFile, sniffImage, cleanGif, CONTEXT_MAX, CONTEXT_FILES } from './lib/store.js';
import { Mcp } from './lib/mcp.js';
import { compactRoom, pending as compactPending, SUMMARY_SYSTEM, summaryPrompt, KEEP_DEFAULT } from './lib/compact.js';
import { Bots, SYSTEM_NAME } from './lib/bots.js';
import { Organizer } from './lib/organizer.js';
import { suggestTasks, pacing as suggestPacing } from './lib/suggester.js';
import { presetsForUi } from './lib/presets.js';
import { Updater } from './lib/updater.js';
import { Accounts } from './lib/accounts.js';
import { UsageProbe } from './lib/usageprobe.js';
import { Connectors } from './lib/connectors.js';
import { Gateway } from './lib/gateway.js';
import { publish, publishConfig, initKey } from './lib/publish.js';
import { Sync } from './lib/sync.js';
import { ghApi, githubToken } from './lib/github.js';
import { Users } from './lib/users.js';
import { UserBots, KINDS as BOT_KINDS } from './lib/userbots.js';
import { SignIns } from './lib/signin.js';
import { PcLink } from './lib/pclink.js';
import { Mailer, cleanEmail } from './lib/mailer.js';
import { Google } from './lib/google.js';
import { RateLimiter, parseLimit } from './lib/ratelimit.js';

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
// CROSSTALK_USERS=1: several people log in with their own accounts (a hub on a server).
// Every request then needs a login cookie, a personal agent key or CROSSTALK_TOKEN, even from localhost.
const USERS_MODE = process.env.CROSSTALK_USERS === '1';
// CROSSTALK_PUBLIC_URL: the address(es) people open (behind a reverse proxy such as Caddy), comma-separated,
// e.g. https://hub.example.com,https://other-name.example.net. The first one is used in links.
const PUBLIC_URLS = String(process.env.CROSSTALK_PUBLIC_URL || '')
  .split(/[\s,]+/)
  .map((u) => u.replace(/\/+$/, ''))
  .filter(Boolean);
const PUBLIC_URL = PUBLIC_URLS[0] ?? '';
const PUBLIC_HOSTS = new Set(
  PUBLIC_URLS.map((u) => {
      try {
        return new URL(u).host;
      } catch {
        return '';
      }
    })
    .filter(Boolean),
);
const SECURE_COOKIE = PUBLIC_URLS.length > 0 && PUBLIC_URLS.every((u) => u.startsWith("https://"));
const TRUST_PROXY = process.env.CROSSTALK_TRUST_PROXY === '1';
// Behind a proxy every request looks local, so a public address without logins would be an open hub.
if (PUBLIC_URL && !USERS_MODE && !TOKEN) {
  console.error('Refusing to start: CROSSTALK_PUBLIC_URL is set but neither CROSSTALK_USERS=1 nor CROSSTALK_TOKEN is. Anyone reaching that address would be the admin.');
  process.exit(1);
}

if (!LOOPBACK && !TOKEN && !USERS_MODE) {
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
const users = USERS_MODE ? new Users(DATA) : null;
// A retired name stays blocked only while it has history (messages, DMs, private rooms).
if (users) users.nameUsed = (n) => store.nameUsed(n);
// Email (password reset, confirming an address) and "Sign in with Google": both off until set in .env.
const mailer = new Mailer();
const google = new Google();
if (users) for (const n of users.names()) if (n !== HUMAN) store.touchAgent(n, { kind: 'human', description: 'A person on this hub' });
// People, including the names of removed or renamed accounts (their DMs stay private).
const isPerson = (n) => n === HUMAN || Boolean(users?.has(n) || users?.isRetired(n));
const bots = new Bots(store, config);
// On a server everything outside data/ is replaced on each deploy, so sign-in folders live in data/.
const accounts = new Accounts(
  DATA,
  USERS_MODE
    ? { baseDir: path.join(DATA, 'signins'), home: { codex: path.join(DATA, 'signins', 'codex-main'), claude: path.join(DATA, 'signins', 'claude-main') }, personDir: (owner) => path.join(DATA, 'userbots', owner, 'signins') }
    : {},
);
const signIns = new SignIns(accounts);
bots.accounts = accounts;
const connectors = new Connectors(DATA);
bots.connectors = connectors;
// Temporary public links to chat images: bots that have connectors this turn see one next to each picture,
// so they can hand it to a tool (Astralis add_media fetches a URL). Signed with a secret made at start,
// valid 30 minutes; GET /pub/img/<id>?e=&s= below. Only on a hub with a public address.
const LINK_SECRET = crypto.randomBytes(32);
const LINK_MS = 30 * 60_000;
const linkSig = (id, exp) => crypto.createHmac('sha256', LINK_SECRET).update(`${id}.${exp}`).digest('hex').slice(0, 40);
bots.imageLink = PUBLIC_URL
  ? (id) => {
      const exp = Date.now() + LINK_MS;
      return `${PUBLIC_URL.replace(/\/+$/, '')}/pub/file/${id}?e=${exp}&s=${linkSig(id, exp)}`;
    }
  : null;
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
      .filter((b) => !b.owner && (b.provider === 'claude-code' || b.provider === 'codex'))
      .map((b) => ({ name: b.name, kind: 'bot', provider: b.provider, status: b.status, connectors: connectors.forBot(b.name) })),
    ...store
      .listAgents()
      .filter((a) => a.kind === 'mcp' && !bots.bots.has(a.name) && (a.online || connectors.forBot(a.name).length))
      .map((a) => ({ name: a.name, kind: 'agent', provider: a.client || 'mcp', status: a.online ? 'online' : 'offline', connectors: connectors.forBot(a.name) })),
  ],
});
await bots.init();
// Hubs with accounts: each person's own AI agents (their API keys), and who owns which agent.
const userBots = USERS_MODE ? new UserBots(DATA, bots) : null;
// PC tools: a person's own Claude Code agents can use the connectors on that person's PC while Crosstalk
// Desktop is open there and sharing them (lib/pclink.js, desktop/pctools.js).
const pcLink = USERS_MODE ? new PcLink({ dataDir: DATA, version: pkg.version, onChange: () => broadcastState() }) : null;
bots.pclink = pcLink;
// An agent that belongs to one person: a bot they added, or an agent that joined with their agent key.
const agentOwner = (n) => userBots?.ownerOf(n) ?? users?.agentOwner(n) ?? null;
// The AI behind a person's agent: the kind of bot they added, or the app an agent with their key joined from.
const CLIENT_BRANDS = [[/claude/i, 'Claude Code'], [/codex/i, 'Codex'], [/mnemos/i, 'Mnemos'], [/gemini/i, 'Gemini'], [/cursor/i, 'Cursor']];
function agentBrand(a, owner) {
  const b = userBots?.brandOf(a.name);
  if (b) return b;
  const hit = CLIENT_BRANDS.find(([re]) => re.test(a.client || '') || re.test(a.name));
  if (hit) return hit[1];
  const base = a.name.endsWith('-' + owner) ? a.name.slice(0, -owner.length - 1) : a.name;
  return base.charAt(0).toUpperCase() + base.slice(1);
}
// The hub's own bots (@claude, @gpt) run on the hub owner's Claude Code / Codex sign-ins, so on a hub with
// accounts they count as the owner's: hidden from everyone else unless the owner shares them.
const isHubBot = (n) => USERS_MODE && Boolean(bots.bots.get(n)) && !bots.bots.get(n).owner;
const sharedTo = (n) => (isHubBot(n) ? userBots.hubShared(n) : userBots?.sharedWith(n) ?? []);
// Agents a person must not see: everyone else's own agents, and the hub bots unless shared with them.
const hiddenFrom = (viewerName) => {
  const out = new Set();
  if (!USERS_MODE) return out;
  const names = new Set([...store.listAgents().filter((a) => a.kind !== 'human').map((a) => a.name), ...bots.bots.keys()]);
  for (const n of names) {
    if (isPerson(n)) continue;
    const o = agentOwner(n) ?? (isHubBot(n) ? HUMAN : null);
    if (o && o !== viewerName && !sharedTo(n).includes(viewerName)) out.add(n);
  }
  return out;
};
// Who a hub bot answers: the owner, people it's shared with, and agents of theirs (or agents nobody owns).
bots.mayUse = (bot, from) => {
  if (!USERS_MODE) return true;
  const who = isPerson(from) ? from : agentOwner(from);
  return !who || who === HUMAN || userBots.hubShared(bot).includes(who);
};
bots.usersMode = USERS_MODE;
bots.hubSharedOf = (bot) => (USERS_MODE ? userBots.hubShared(bot) : []);
bots.canSee = (name, room) => canSeeRoom({ name }, room);
store.ownerOf = (n) => agentOwner(n);
bots.hiddenFrom = hiddenFrom;
if (userBots) await userBots.loadAll();
const sync = new Sync(store, DATA, { human: HUMAN });
const updater = new Updater({
  root: here,
  dataDir: DATA,
  defaultFeed: process.env.CROSSTALK_UPDATE_URL || (process.env.CROSSTALK_PUBLISH_REPO ? `https://github.com/${process.env.CROSSTALK_PUBLISH_REPO}/releases/latest/download/latest.json` : ''),
});
const mcp = new Mcp(store, {
  version: pkg.version,
  reserved: () => new Set([HUMAN, SYSTEM_NAME, 'all', 'everyone', ...bots.names(), ...(users?.names() ?? [])]),
  startWorkshop: (args) => bots.startWorkshop(args),
  owners: users ? { of: (n) => users.agentOwner(n), claim: (n, account) => users.claimAgent(n, account) } : null,
  localImages: !USERS_MODE,
  fileLink: (id) => bots.imageLink?.(id) ?? null, // signed 30-minute download link, on a hub with a public address
});
const gateway = new Gateway(connectors, pkg.version);
mcp.hiddenFor = hiddenFrom;

// ---------- compaction (lib/compact.js) ----------
// A room's older messages become one pinned summary. The summary is written by a hub bot (config "compactBot":
// a bot name, or false for the free digest only; default: the first ready Claude hub bot, at low effort) for
// shared rooms; DMs and private rooms get the digest, so nobody's private talk goes to a model for this.
// Rooms past config "compactAfter" unsummarised messages (default 200; 0 = off) are compacted automatically.
const COMPACT_AFTER = config.compactAfter === 0 ? 0 : Number(config.compactAfter) || 200;
function compactBot() {
  if (config.compactBot === false) return null;
  const all = bots.info().filter((b) => b.status === 'ready' && !b.owner);
  if (config.compactBot) return all.find((b) => b.name === cleanName(config.compactBot))?.name ?? null;
  return all.find((b) => b.provider === 'anthropic' || b.provider === 'claude-code')?.name ?? null;
}
const compacting = new Set();
async function compactNow(room, { by = '', text = '', keep = KEEP_DEFAULT, force = false } = {}) {
  if (compacting.has(room)) return { ok: false, why: `${room.startsWith('dm:') ? 'This DM' : '#' + room} is being compacted right now.` };
  compacting.add(room);
  try {
    const shared = !room.startsWith('dm:') && !store.state.rooms[room]?.private;
    const bot = shared ? compactBot() : null;
    const summarize = bot ? (r, msgs, prev) => bots.complete(bot, SUMMARY_SYSTEM, summaryPrompt(r, msgs, prev)) : null;
    return await compactRoom(store, room, { by, text, keep, force, summarize });
  } finally {
    compacting.delete(room);
  }
}
mcp.compact = (room, opts) => compactNow(room, opts);
if (COMPACT_AFTER) {
  const seen = new Map(); // room -> messages since the last check
  store.on('message', (m) => {
    if (m.kind !== 'chat' && m.kind !== 'notice') return;
    const n = (seen.get(m.room) ?? 0) + 1;
    seen.set(m.room, n % 20);
    if (n % 20) return; // check every 20 messages
    if (compactPending(store, m.room, KEEP_DEFAULT).msgs.length < COMPACT_AFTER) return;
    setTimeout(() => compactNow(m.room, { by: '' }).then((r) => r.ok && console.log(`[compact] #${m.room}: ${r.covered} messages summarised (${r.how})`)).catch((e) => console.warn(`[compact] #${m.room}: ${e.message}`)), 3000).unref?.();
  });
}
// ---------- next-task suggester (lib/suggester.js) ----------
// Reads a room's task board and recent chat and adds a short list of "suggested" tasks that people keep or
// drop. The list is written by the same hub bot as room summaries (compactBot) for shared rooms; DMs and
// private rooms get the board rules only, so private talk never goes to a model for this. The Suggest button
// and suggest_tasks run it at once; with Auto on (hub owner, Tasks panel) every public room with work on its
// board or recent chat is looked at about once a day. Pacing (open suggestions, daily gap) is in the module.
store.state.suggester ??= {};
store.state.suggester.rooms ??= {};
const suggesting = new Set();
async function suggestNow(room, { by = '', force = false } = {}) {
  if (suggesting.has(room)) return { ok: false, why: `Suggestions for ${room.startsWith('dm:') ? 'this DM' : '#' + room} are being written right now.` };
  suggesting.add(room);
  broadcastState();
  try {
    const shared = !room.startsWith('dm:') && !store.isPrivate?.(room) && !store.state.rooms[room]?.private;
    const bot = shared ? compactBot() : null;
    const complete = bot ? (system, text) => bots.complete(bot, system, text) : null;
    return await suggestTasks(store, room, { by, force, complete });
  } finally {
    suggesting.delete(room);
    broadcastState();
  }
}
mcp.suggest = (room, opts) => suggestNow(room, opts);
const suggesterView = (viewer = null) => ({ auto: Boolean(store.state.suggester.auto), running: [...suggesting].filter((r) => !viewer || canSeeRoom(viewer, r)) });
setInterval(async () => {
  if (!store.state.suggester.auto) return;
  const dayAgo = Date.now() - 24 * 60 * 60_000;
  for (const r of store.listRooms()) {
    if (r.dm || r.name === 'digest' || store.isPrivate?.(r.name)) continue;
    const busy = (r.lastTs ?? 0) >= dayAgo || store.state.tasks.some((t) => t.room === r.name && t.status !== 'done');
    if (!busy || !suggestPacing(store, r.name).want) continue;
    const out = await suggestNow(r.name, { by: '' }).catch((e) => ({ ok: false, why: e.message }));
    if (out.ok) console.log(`[suggester] #${r.name}: ${out.text}`);
  }
}, 30 * 60_000).unref?.();
mcp.connectors = connectors;
mcp.gateway = gateway;

// ---------- live updates for the web UI (Server-Sent Events) ----------

const clients = new Set();
// Direct messages with a person in them are private to the people in them when several people share
// the hub; agent-to-agent DMs stay visible to everyone, as before.
// Private rooms are visible only to their owner and the people (and agents) on their list, admins included.
function canSeeRoom(viewer, room) {
  if (!USERS_MODE || !viewer) return true;
  const p = String(room ?? '').startsWith('dm:') ? String(room).slice(3).split('+') : null;
  if (!p) return store.roomAccess(String(room ?? ''), viewer.name);
  if (!p.some(isPerson)) return true;
  return p.includes(viewer.name);
}
// Who may change a room's privacy, list, channel or delete it: its owner (or the person whose agent made
// it), or an admin. A room nobody owns (made before rooms had owners) is the admins'.
function canManageRoom(viewer, room) {
  if (!viewer || String(room).startsWith('dm:')) return false;
  if (!USERS_MODE || viewer.role === 'admin') return true;
  const o = store.state.rooms[room]?.owner;
  return Boolean(o) && (o === viewer.name || agentOwner(o) === viewer.name);
}
// Room context (Context tab): a room or DM the viewer can see, else an error.
function contextRoom(viewer, raw) {
  const room = normRoom(raw);
  if (!room || (!store.state.rooms[room] && !room.startsWith('dm:'))) throw httpError(400, 'No such room');
  if (!canSeeRoom(viewer, room)) throw httpError(403, "You can't see that room");
  return room;
}
// Who may change it: the hub owner, an admin, the room's owner, or a person in the DM.
function canEditContext(viewer, room) {
  if (!viewer) return false;
  if (viewer.name === HUMAN || viewer.role === 'admin' || canManageRoom(viewer, room)) return true;
  return room.startsWith('dm:') && room.slice(3).split('+').includes(viewer.name);
}
// A file to pin: an attachment from a message the viewer can see, or a fresh upload nobody posted yet
// (its random id is the proof). A file only posted where the viewer can't look is refused.
function contextFile(viewer, id, name) {
  let hidden = false;
  for (let i = store.messages.length - 1; i >= 0; i--) {
    const a = store.messages[i].attachments?.find((x) => x.id === id);
    if (!a) continue;
    if (canSeeRoom(viewer, store.messages[i].room)) return a;
    hidden = true;
  }
  return hidden ? null : store.attachment(id, name);
}
// A channel's owner (whoever made it) or an admin may rename, move, delete it and put rooms in it.
function canManageChannel(viewer, id) {
  if (!viewer) return false;
  if (!USERS_MODE || viewer.role === 'admin') return true;
  const o = store.state.channels[id]?.owner;
  return Boolean(o) && o === viewer.name;
}
// People a channel is shared with may add rooms to it too (but not rename, share or delete it).
function canAddToChannel(viewer, id) {
  if (canManageChannel(viewer, id)) return true;
  const c = store.state.channels[id];
  return Boolean(viewer && c?.private && store.channelAccess(id, viewer.name));
}
const snapshot = (viewer = null) => {
  const base = snapshotBase();
  const out = {
    ...base,
    human: viewer?.name ?? HUMAN,
    role: viewer?.role ?? 'admin',
    users: USERS_MODE,
    windowsDownload: fs.existsSync(WIN_SETUP),
    owner: USERS_MODE ? HUMAN : null,
    roles: USERS_MODE ? Object.fromEntries(users.list().map((u) => [u.username, u.role])) : null,
    rooms: base.rooms.filter((r) => canSeeRoom(viewer, r.name)).map((r) => (r.dm ? r : { ...r, manage: canManageRoom(viewer ?? { name: HUMAN, role: 'admin' }, r.name) })),
  };
  if (USERS_MODE && viewer) {
    // Channels: yours, and the ones holding a room you can see. Tasks, notes and workshops of private
    // rooms you aren't in stay hidden (admins included).
    const seen = new Set(out.rooms.map((r) => r.channel).filter(Boolean));
    out.channels = base.channels
      .filter((c) => store.channelAccess(c.id, viewer.name) && (c.owner === viewer.name || c.private || seen.has(c.id) || (viewer.role === 'admin' && !c.owner)))
      .map((c) => ({ ...c, manage: canManageChannel(viewer, c.id), add: canAddToChannel(viewer, c.id) }));
    const see = (room) => !room || canSeeRoom(viewer, room);
    out.tasks = base.tasks.filter((t) => see(t.room));
    out.notes = base.notes.filter((n) => see(n.room));
    out.workshops = base.workshops.filter(see);
    out.workshopInfo = base.workshopInfo.filter((w) => see(w.room));
  } else out.channels = base.channels.map((c) => ({ ...c, manage: true, add: true }));
  if (USERS_MODE && viewer) {
    // Everyone sees only their own AI agents (plus the hub's shared ones), admins and the owner included.
    const hide = hiddenFrom(viewer.name);
    out.agents = base.agents.filter((a) => !hide.has(a.name)).map((a) => {
      const o = a.kind === 'human' ? null : agentOwner(a.name);
      if (!o) return isHubBot(a.name) && viewer.name !== HUMAN ? { ...a, sharedBy: HUMAN } : a;
      // A person's agent is labelled by owner and AI ("@k's Claude") unless its profile has a display name.
      const tagged = { ...a, owner: o, brand: agentBrand(a, o) };
      return o === viewer.name ? { ...tagged, mine: true } : { ...tagged, sharedBy: o };
    });
    out.bots = base.bots.filter((b) => !hide.has(b.name));
    out.mybots = userBots.list(viewer.name);
    // The hub owner shares the hub bots from the same Share buttons.
    out.hubbots = viewer.name === HUMAN ? [...bots.bots.values()].filter((b) => !b.owner).map((b) => ({ name: b.name, kind: 'hub', label: `Hub bot (${b.provider})`, provider: b.provider, shared: userBots.hubShared(b.name), status: b.status })) : [];
    out.botKinds = Object.fromEntries(Object.entries(BOT_KINDS).map(([k, v]) => [k, { label: v.label, model: v.model, keyHint: v.keyHint, custom: Boolean(v.custom), cli: Boolean(v.cli), risky: Boolean(v.risky), pc: Boolean(v.pc) }]));
    out.botSettings = userBots.settings;
    out.mysignins = accounts.info(viewer.name);
    out.mypc = pcLink.status(viewer.name);
    out.agents = out.agents.map((a) => (a.rooms ? { ...a, rooms: a.rooms.filter((r) => canSeeRoom(viewer, r)) } : a));
  }
  if (!USERS_MODE || !viewer || viewer.name === HUMAN) out.organizer = organizer.view();
  out.suggester = suggesterView(viewer);
  if (!USERS_MODE || !viewer || viewer.role === 'admin') return out;
  // Members: only what's in conversations they can see, and none of the hub's admin details
  // (ChatGPT account folders, share invite codes, agents' folders on disk, the people directory).
  const see = (room) => !room || canSeeRoom(viewer, room);
  return {
    ...out,
    agents: out.agents.map((a) => ({ ...a, workspace: '', rooms: (a.rooms ?? []).filter(see) })),
    accounts: { ...base.accounts, codex: [], claude: [] },
    shares: [],
    people: { configured: false },
    update: { status: base.update.status, current: base.update.current },
  };
};
const snapshotBase = () => ({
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
  klipy: Boolean(klipyKey()),
  ...presetsForUi(),
});
function broadcast(event, data) {
  if (event === 'state') {
    for (const res of clients) res.write(`event: state\ndata: ${JSON.stringify(snapshot(res.viewer))}\n\n`);
    return;
  }
  const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    if (event === 'typing' && data.person && res.viewer?.name === data.agent) continue; // not your own typing
    if (!data?.room || canSeeRoom(res.viewer, data.room)) res.write(chunk);
  }
}
// People typing in the message box (POST /api/typing): "name\nroom" → { timer, sent }. The page pings at most
// every ~3 s while you type and stops on send, blur or an empty box; a ping missed for TYPING_TTL ends it here,
// so an indicator never sticks. Shown only to people who can see the room (broadcast filters per viewer).
const TYPING_TTL = 6000;
const typingNow = new Map();
function setTyping(name, room, on) {
  const key = name + '\n' + room, t = typingNow.get(key);
  if (t) clearTimeout(t.timer);
  if (!on) {
    if (!t) return;
    typingNow.delete(key);
    return store.emit('typing', { agent: name, room, on: false, person: true });
  }
  const now = Date.now(), fresh = !t || now - t.sent >= 2000; // repeat pings refresh the timer, re-announce at most every 2 s
  const timer = setTimeout(() => setTyping(name, room, false), TYPING_TTL);
  timer.unref?.();
  typingNow.set(key, { timer, sent: fresh ? now : t.sent });
  if (fresh) store.emit('typing', { agent: name, room, on: true, person: true });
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
// The accounts' 5h/week usage bars stay current between bot calls (lib/usageprobe.js; CROSSTALK_USAGE_REFRESH_MIN,
// 0 = off). Only when the hub has a Claude Code bot of its own, so it never runs a CLI the hub doesn't use.
const usageProbe = new UsageProbe(accounts, { claudeExe: async () => [...bots.bots.values()].find((b) => b.provider === 'claude-code' && !b.owner && b.exe)?.exe ?? null });
usageProbe.start();
sync.on('change', broadcastState);
sync.start();
// Auto organizer (lib/organizer.js): files rooms into channels, turns chats into tasks and notes, posts a
// daily digest, with one of the hub bots. Only the hub owner turns it on (it runs on their sign-ins).
const organizer = new Organizer({ store, complete: (bot, system, text) => bots.complete(bot, system, text), bots: () => bots.info() });
organizer.on('change', broadcastState);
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
// KLIPY (GIFs, stickers, clips, memes). The key comes from KLIPY_API_KEY (.env, or Admin → Overview).
// KLIPY's rules say search calls and media loads come from the user's browser, so the browser gets the key
// and calls api.klipy.com itself; customer_id is a stable per-person hash, not the name.
const klipyKey = () => String(process.env.KLIPY_API_KEY ?? '').trim();
const klipyCustomer = (name) => crypto.createHash('sha256').update('crosstalk-klipy:' + (PUBLIC_URL || '') + ':' + name).digest('hex').slice(0, 32);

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
  const h = String(req.headers.host || '');
  return LOCAL.has(h.replace(/:\d+$/, '')) || PUBLIC_HOSTS.has(h);
}
function originOk(req) {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return !origin;
  try {
    const u = new URL(origin);
    if (PUBLIC_HOSTS.has(u.host)) return true;
    return LOOPBACK ? LOCAL.has(u.hostname) : u.host === req.headers.host;
  } catch {
    return false;
  }
}
const bearer = (req) => /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''))?.[1]?.trim() || '';
const cookieOf = (req, name) => {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
};
const SESSION_COOKIE = SECURE_COOKIE ? '__Host-ct_session' : 'ct_session';
// Who is asking: { name, role, via: 'session' | 'key' | 'token' | 'local' } or null.
function whoIs(req, url) {
  const given = bearer(req) || url.searchParams.get('token') || '';
  if (TOKEN && given === TOKEN) return { name: HUMAN, role: 'admin', via: 'token' };
  if (!USERS_MODE) return TOKEN ? null : { name: HUMAN, role: 'admin', via: 'local' };
  const fromCookie = users.fromSession(cookieOf(req, SESSION_COOKIE));
  if (fromCookie) {
    users.touch(fromCookie, false, clientIp(req));
    return { name: fromCookie, role: users.get(fromCookie)?.role === 'admin' ? 'admin' : 'member', via: 'session' };
  }
  // Personal agent keys: only for /mcp, only in the Authorization header (never in URLs or logs),
  // and with member rights whatever the person's role.
  if (url.pathname !== '/mcp') return null;
  const name = users.fromKey(bearer(req));
  return name ? { name, role: 'member', via: 'key' } : null;
}
const authed = (req, url) => Boolean(whoIs(req, url));
const unauthorized = (res) => send(res, 401, { error: USERS_MODE ? 'Please log in' : 'Missing or wrong token', login: USERS_MODE });
function clientIp(req) {
  if (TRUST_PROXY) {
    // The proxy appends the address it saw: the last entry is the one a client can't fake.
    const f = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (f) return f;
  }
  return req.socket.remoteAddress || '';
}
// ---------- rate limits (lib/ratelimit.js; README → Safety → Rate limits) ----------
// Token buckets, in memory: "10/5m" allows a burst of 10, then one more every 30 seconds.
// CROSSTALK_RATELIMIT=0 turns them all off; each tier also takes "0" or "off" on its own.
const RATE_ON = !['0', 'off', 'false'].includes(String(process.env.CROSSTALK_RATELIMIT ?? '').trim().toLowerCase());
const tier = (env, def) => {
  const l = RATE_ON ? parseLimit(process.env[env], def) : null;
  return l ? new RateLimiter(l) : null;
};
const limits = {
  login: tier('CROSSTALK_RATELIMIT_LOGIN', '10/5m'), // per address: log in, sign up, setup code, access code, invites, resets
  messages: tier('CROSSTALK_RATELIMIT_MESSAGES', '30/10s'), // per person or agent: posting (web and MCP send_message / ask_agent)
  uploads: tier('CROSSTALK_RATELIMIT_UPLOADS', '20/1m'), // per person: files, profile pictures, backgrounds
  bots: tier('CROSSTALK_RATELIMIT_BOTS', '5/1m'), // per person or agent: workshops and plans (they make the bots work)
  api: tier('CROSSTALK_RATELIMIT_API', '1200/1m'), // per address: every /api/* and /mcp request (not /api/events)
};
// Behind a proxy every request comes from 127.0.0.1, so only a hub that isn't behind one trusts loopback.
const BEHIND_PROXY = TRUST_PROXY || PUBLIC_URLS.length > 0;
const isLoopbackIp = (ip) => ip === '::1' || /^(::ffff:)?127\./.test(ip);
// Your own PC on a local hub: no limits except the login ones.
const unthrottled = (req) => !BEHIND_PROXY && isLoopbackIp(req.socket.remoteAddress || '');
const waitText = (sec) => (sec < 90 ? `${sec} s` : `${Math.ceil(sec / 60)} min`);
const tooMany = (sec, msg) => Object.assign(httpError(429, msg || `Slow down, try again in ${waitText(sec)}.`), { retryAfter: sec });
// Throws a 429 (with Retry-After) when key has used up its tier.
function rateLimit(name, key, req) {
  const l = limits[name];
  if (!l || (name !== 'login' && unthrottled(req))) return;
  const wait = l.take(key);
  if (wait) throw tooMany(wait, name === 'login' ? `Too many attempts from your address. Try again in ${waitText(wait)}.` : '');
}
if (RATE_ON && PUBLIC_URLS.length && !TRUST_PROXY) console.warn('[ratelimit] CROSSTALK_PUBLIC_URL is set without CROSSTALK_TRUST_PROXY=1: behind a proxy every visitor has the same address, so the per-address limits (and IP bans) hit everyone at once.');

// Slow down password guessing: 10 failed logins per address (IPv6: per /64) and 30 per account, per 15 minutes.
const loginFails = new Map();
const ipKey = (ip) => 'ip:' + (ip.includes(':') && !ip.startsWith('::ffff:') ? ip.split(':').slice(0, 4).join(':') : ip);
const failKeys = (ip, user) => [[ipKey(ip), 10], ...(user ? [['u:' + String(user).toLowerCase().slice(0, 40), 30]] : [])];
function loginAllowed(ip, user) {
  const now = Date.now();
  if (loginFails.size > 20_000) for (const [k, f] of loginFails) if (now - f.t > 15 * 60_000) loginFails.delete(k);
  return failKeys(ip, user).every(([k, max]) => {
    const f = loginFails.get(k);
    if (f && now - f.t > 15 * 60_000) loginFails.delete(k);
    return (loginFails.get(k)?.n ?? 0) < max;
  });
}
function loginFailed(ip, user) {
  for (const [k] of failKeys(ip, user)) {
    const f = loginFails.get(k) ?? { n: 0, t: Date.now() };
    f.n += 1;
    loginFails.set(k, f);
  }
}
function sessionCookie(token, maxAge) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${SECURE_COOKIE ? '; Secure' : ''}`;
}
const GATE_COOKIE = SECURE_COOKIE ? '__Host-ct_gate' : 'ct_gate';
function gateCookie(token, maxAge) {
  return `${GATE_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${SECURE_COOKIE ? '; Secure' : ''}`;
}
// Ties a Google sign-in to the browser that started it (no one can finish theirs in your browser).
const GSTATE_COOKIE = SECURE_COOKIE ? '__Host-ct_gstate' : 'ct_gstate';
function gstateCookie(state, maxAge) {
  return `${GSTATE_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${SECURE_COOKIE ? '; Secure' : ''}`;
}
// Links in emails and Google's redirect use CROSSTALK_PUBLIC_URL (never the request's Host header, which a
// client can fake), or this PC's own address for a hub that listens only on localhost.
const linkBase = () => PUBLIC_URL || (LOOPBACK ? `http://localhost:${PORT}` : '');
const mailOn = () => Boolean(USERS_MODE && mailer.ready && linkBase());
const googleOn = () => Boolean(USERS_MODE && google.ready && linkBase());
const hubHost = () => {
  try {
    return new URL(linkBase()).host;
  } catch {
    return 'Crosstalk';
  }
};
// Email sending limits: [key, max, window ms]; counts only when every key still has room.
const sendTries = new Map();
function sendAllowed(...keys) {
  const now = Date.now();
  if (sendTries.size > 20_000) for (const [k, f] of sendTries) if (now - f.t > 3_600_000) sendTries.delete(k);
  for (const [k, max, ms] of keys) {
    const f = sendTries.get(k);
    if (f && now - f.t > ms) sendTries.delete(k);
    if ((sendTries.get(k)?.n ?? 0) >= max) return false;
  }
  for (const [k] of keys) {
    const f = sendTries.get(k) ?? { n: 0, t: now };
    f.n += 1;
    sendTries.set(k, f);
  }
  return true;
}
// Only a path on this hub, never the login page itself or another site.
const safeNext = (raw) => {
  const s = String(raw ?? '/');
  return /^\/(?![/\\])\S*$/.test(s) && !/^\/(login|join)\b/.test(s) && s.length < 500 ? s : '/';
};
// A free username for a new Google account, from the email or the name on it.
function nameForGoogle(g) {
  const base = (cleanName(g.email.split('@')[0] || g.name) || 'user').slice(0, 24).replace(/[-.]+$/, '');
  const stem = base.length >= 3 ? base : (base + '-user').replace(/^-/, '');
  for (let i = 1; i < 200; i++) {
    const n = i === 1 ? stem : `${stem}${i}`;
    if (!nameFree(n)) return n;
  }
  throw new Error('Could not find a free username');
}
// Names people cannot take: bots, the hub, agents already here.
// A name exactly as typed (capitals, dots, commas, spaces kept), for the profile's display name: one line, no leading @.
function shownName(raw) {
  return String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim().replace(/^@+/, '').trim().slice(0, 40);
}
// The @handle for such a name: lowercase, with spaces, commas and other symbols dropped ("Mr. K," → mr.k).
const handleOf = (typed) => cleanName(String(typed ?? '').replace(/[^A-Za-z0-9_.-]+/g, ''));

// owner: the hub owner skips every rule here except "another account already has it" (two accounts can't share one @handle).
function nameFree(n, { owner = false } = {}) {
  if (!n) return 'Pick a username';
  if (owner) return n === HUMAN || users?.has(n) ? `@${n} is another person's account. Rename them first.` : '';
  if (new Set([SYSTEM_NAME, 'crosstalk', 'all', 'everyone', 'system', 'human', 'admin', ...bots.names()]).has(n)) return `@${n} is reserved`;
  if (n === HUMAN || users.has(n) || users.blocksName(n) || users.agentOwner(n)) return `@${n} is already taken`;
  if (store.agents.has(n) && store.agents.get(n).kind !== 'human') return `@${n} is already used by an agent here`;
  return '';
}

// /api/auth/* POSTs that count against the login rate limit (logout, me and signed-in changes don't).
const AUTH_TRIES = new Set(['login', 'signup', 'setup', 'gate', 'register', 'reset', 'email/confirm', 'forgot']);
// /api/auth/*: log in and out, create the owner account, join with an invite. No login needed for these.
async function handleAuth(req, res, url) {
  const p = url.pathname.slice('/api/auth/'.length);
  if (!USERS_MODE) {
    if (p === 'me') return authed(req, url) ? send(res, 200, { users: false, name: HUMAN, role: 'admin' }) : unauthorized(res);
    throw httpError(404, 'Accounts are off on this hub');
  }
  if (req.method === 'GET' && p === 'me') {
    const me = whoIs(req, url);
    if (!me) {
      const acc = users.accessInfo();
      const gate = users.count() > 0 && acc.on && !users.gateOk(cookieOf(req, GATE_COOKIE));
      return send(res, 401, { error: 'Please log in', login: true, ...(users.count() === 0 ? { setup: true, owner: HUMAN } : {}), gate, signup: Boolean(acc.signup && !gate), mail: mailOn(), google: googleOn() });
    }
    return send(res, 200, { users: true, name: me.name, role: me.role, via: me.via, hasKey: Boolean(users.get(me.name)?.keyHash), ...users.emailInfo(me.name), mail: mailOn(), googleReady: googleOn() });
  }
  const ip = clientIp(req);
  // Strict per-address limit on everything that checks a password, code, invite or token.
  if ((req.method === 'GET' && p === 'invite') || (req.method === 'POST' && AUTH_TRIES.has(p))) rateLimit('login', ipKey(ip), req);
  if (req.method === 'GET' && p === 'invite') {
    const i = users.checkInvite(url.searchParams.get('code'));
    return send(res, 200, { ok: Boolean(i), by: i?.by ?? null });
  }
  const gatePassed = () => users.count() === 0 || users.gateOk(cookieOf(req, GATE_COOKIE));
  const redirect = (location, cookies = []) => {
    res.writeHead(302, { location, 'cache-control': 'no-store', 'set-cookie': [gstateCookie('', 0), ...cookies] });
    return res.end();
  };
  // Sign in with Google: ?next=/path, ?invite=code (join with an invite), ?link=1 (link it to the account you're logged in to).
  if (req.method === 'GET' && p === 'google') {
    if (!googleOn()) return redirect('/login#error=' + encodeURIComponent('Google sign-in is not set up on this hub'));
    const link = url.searchParams.get('link') === '1';
    const me = link ? whoIs(req, url) : null;
    if (link && me?.via !== 'session') return redirect('/login');
    if (!loginAllowed(ip)) return redirect('/login#error=' + encodeURIComponent('Too many tries. Wait 15 minutes.'));
    try {
      rateLimit('login', ipKey(ip), req);
    } catch (e) {
      return redirect('/login#error=' + encodeURIComponent(e.message));
    }
    let go;
    try {
      go = google.start(linkBase() + '/api/auth/google/callback', { link: me?.name ?? '', invite: String(url.searchParams.get('invite') ?? '').slice(0, 100), next: safeNext(url.searchParams.get('next')) });
    } catch (e) {
      return redirect('/login#error=' + encodeURIComponent(e.message));
    }
    res.writeHead(302, { location: go.url, 'cache-control': 'no-store', 'set-cookie': gstateCookie(go.state, 600) });
    return res.end();
  }
  if (req.method === 'GET' && p === 'google/callback') {
    const state = String(url.searchParams.get('state') ?? '');
    const fail = (msg, linking = false) => redirect((linking ? '/#account-error=' : '/login#error=') + encodeURIComponent(msg));
    if (!state || state !== cookieOf(req, GSTATE_COOKIE)) {
      google.flows.delete(state);
      return fail('That Google sign-in was not started in this browser. Try again.');
    }
    if (url.searchParams.get('error')) {
      google.flows.delete(state);
      return fail('Google sign-in was cancelled');
    }
    let g;
    try {
      g = await google.finish(state, url.searchParams.get('code'));
    } catch (e) {
      return fail(e.message);
    }
    const f = g.flow;
    const startAt = (name, where) => {
      const { token, maxAge } = users.newSession(name);
      users.touch(name, false, ip);
      return redirect(where, [sessionCookie(token, maxAge)]);
    };
    if (f.link) {
      const me = whoIs(req, url);
      if (me?.name !== f.link) return fail('Log in again, then link Google from Settings → Profile → Account', true);
      try {
        users.linkGoogle(me.name, g);
      } catch (e) {
        return fail(e.message, true);
      }
      return redirect('/#account-google-linked');
    }
    // A linked Google account, or an account whose confirmed email is this verified Google email.
    let name = users.byGoogle(g.sub);
    if (!name && g.emailVerified && g.email && users.byEmail(g.email)) {
      name = users.byEmail(g.email);
      try {
        users.linkGoogle(name, g);
      } catch (e) {
        return fail(e.message);
      }
    }
    if (name) {
      if (!gatePassed() && !f.invite) return fail('Enter the access code first');
      return startAt(name, f.next || '/');
    }
    // Someone new: only with an invite, or when sign-up with the access code is on and they passed it.
    let inv = null;
    if (f.invite) {
      try {
        inv = users.takeInvite(f.invite);
      } catch (e) {
        return fail(e.message);
      }
    } else if (!users.accessInfo().signup || !gatePassed()) {
      return fail('No account here uses that Google account. Join with an invite link, or log in and link Google in Settings → Profile → Account.');
    }
    let n;
    try {
      n = await users.createGoogle({ username: nameForGoogle(g), role: inv?.role ?? 'member', sub: g.sub, email: g.email, emailVerified: g.emailVerified });
    } catch (e) {
      if (inv) users.returnInvite(inv);
      return fail(e.message);
    }
    store.touchAgent(n, { kind: 'human', description: 'A person on this hub' });
    return startAt(n, '/#account-welcome');
  }
  if (req.method !== 'POST') throw httpError(405, 'Method not allowed');
  let body;
  try {
    body = JSON.parse((await readBody(req, 64 * 1024)) || '{}');
  } catch {
    throw httpError(400, 'Body must be JSON');
  }
  const start = (name) => {
    const { token, maxAge } = users.newSession(name);
    users.touch(name, false, ip);
    return send(res, 200, { ok: true, name, role: users.get(name).role }, { 'set-cookie': sessionCookie(token, maxAge) });
  };
  // An exclusive hub (access code set): the login page needs the code first (gatePassed, above). A valid
  // invite link, the first-start setup or a reset link from your email counts as passing.
  switch (p) {
    case 'forgot': {
      // A reset link by email. The answer is the same whether or not the account exists or has an email.
      if (!gatePassed()) throw httpError(403, 'Enter the access code first');
      if (!mailOn()) throw httpError(400, "This hub can't send email, so ask an admin to set a new password for you (Admin → Users).");
      if (!sendAllowed(['f:' + ipKey(ip), 5, 15 * 60_000])) throw httpError(429, 'Too many tries. Wait 15 minutes.');
      const who = String(body.who ?? '').trim().toLowerCase().slice(0, 200);
      const name = who.includes('@') ? users.byEmail(who) : users.has(cleanName(who)) ? cleanName(who) : null;
      if (name && users.get(name).email && sendAllowed(['fu:' + name, 3, 3_600_000])) {
        const token = users.newReset(name);
        const text = `Hi @${name},\n\nSomeone (hopefully you) asked to reset the password of @${name} on ${hubHost()}.\nOpen this link within 30 minutes to pick a new one:\n\n${linkBase()}/login#reset=${token}\n\nThis logs you out on every device. If it wasn't you, ignore this email: your password stays the same.\n`;
        // Not awaited: a slow mail server must not tell anyone which accounts exist.
        mailer.send({ to: users.get(name).email, subject: 'Reset your Crosstalk password', text }).catch((e) => console.warn(`[mail] reset email for @${name} failed: ${e.message}`));
      }
      return send(res, 200, { ok: true, message: 'If that account has a confirmed email, a reset link is on its way. It works for 30 minutes.' });
    }
    case 'reset': {
      // { token, check: true } → which account; { token, password } → set it, log out everywhere, log in here.
      if (!loginAllowed(ip)) throw httpError(429, 'Too many tries. Wait 15 minutes.');
      const name = users.checkReset(String(body.token ?? ''));
      if (!name) {
        loginFailed(ip);
        throw httpError(400, 'That reset link is not valid any more. Ask for a new one.');
      }
      if (body.check) return send(res, 200, { ok: true, name });
      try {
        await users.useReset(String(body.token), body.password);
      } catch (e) {
        throw httpError(400, e.message);
      }
      for (const [k] of failKeys(ip, name)) loginFails.delete(k);
      return start(name);
    }
    case 'email/confirm': {
      // The link from "confirm your email" (works on any device, logged in or not).
      if (!loginAllowed(ip)) throw httpError(429, 'Too many tries. Wait 15 minutes.');
      try {
        return send(res, 200, { ok: true, name: users.confirmEmail(String(body.token ?? '')) });
      } catch (e) {
        loginFailed(ip);
        throw httpError(400, e.message);
      }
    }
    case 'gate': {
      if (!loginAllowed(ip)) throw httpError(429, 'Too many tries. Wait 15 minutes.');
      if (!users.checkAccess(body.code)) {
        loginFailed(ip);
        throw httpError(401, 'Wrong access code');
      }
      return send(res, 200, { ok: true, signup: users.accessInfo().signup }, { 'set-cookie': gateCookie(users.gateToken(), 365 * 86400) });
    }
    case 'signup': {
      // Sign up with the access code (when the admin allows it).
      if (!loginAllowed(ip)) throw httpError(429, 'Too many tries. Wait 15 minutes.');
      if (!users.accessInfo().signup || !gatePassed()) throw httpError(403, 'Sign-up is closed. Ask for an invite link.');
      let n;
      try {
        n = Users.checkName(body.username);
        const why = nameFree(n);
        if (why) throw new Error(why);
        n = await users.create({ username: n, password: body.password, role: 'member' });
      } catch (e) {
        throw httpError(400, e.message);
      }
      store.touchAgent(n, { kind: 'human', description: 'A person on this hub' });
      return start(n);
    }
    case 'login': {
      if (!gatePassed()) throw httpError(403, 'Enter the access code first');
      if (!loginAllowed(ip, body.username)) throw httpError(429, 'Too many tries. Wait 15 minutes.');
      const name = await users.verify(body.username, body.password);
      if (!name) {
        loginFailed(ip, body.username);
        throw httpError(401, 'Wrong username or password');
      }
      for (const [k] of failKeys(ip, body.username)) loginFails.delete(k);
      return start(name);
    }
    case 'logout': {
      users.endSession(cookieOf(req, SESSION_COOKIE));
      return send(res, 200, { ok: true }, { 'set-cookie': sessionCookie('', 0) });
    }
    case 'setup': {
      // First start only: the owner account, with the one-time code from the hub's log. It must be the hub's own @name.
      if (!loginAllowed(ip)) throw httpError(429, 'Too many tries. Wait 15 minutes.');
      try {
        const n = Users.checkName(body.username, { owner: true });
        if (n !== HUMAN) throw new Error(`The owner account is @${HUMAN} (CROSSTALK_HUMAN)`);
        await users.claimSetup({ code: String(body.code ?? '').trim(), username: n, password: body.password });
        return start(n);
      } catch (e) {
        loginFailed(ip);
        throw httpError(400, e.message);
      }
    }
    case 'register': {
      if (!loginAllowed(ip)) throw httpError(429, 'Too many tries. Wait 15 minutes.');
      if (!users.checkInvite(String(body.invite ?? ''))) {
        loginFailed(ip);
        throw httpError(400, 'That invite link is not valid any more. Ask for a new one.');
      }
      let n;
      try {
        n = Users.checkName(body.username);
        const why = nameFree(n);
        if (why) throw new Error(why);
        n = await users.register({ invite: String(body.invite), username: n, password: body.password });
      } catch (e) {
        throw httpError(400, e.message);
      }
      store.touchAgent(n, { kind: 'human', description: 'A person on this hub' });
      return start(n);
    }
  }
  // Below: signed in only.
  const me = whoIs(req, url);
  if (!me) return unauthorized(res);
  switch (p) {
    case 'password': {
      if (!loginAllowed(clientIp(req), me.name)) throw httpError(429, 'Too many tries. Wait 15 minutes.');
      // An account made with Google has no password yet: it can set its first one without.
      if (users.hasPassword(me.name) && !(await users.verify(me.name, body.current))) {
        loginFailed(clientIp(req), me.name);
        throw httpError(400, 'Your current password is wrong');
      }
      try {
        await users.setPassword(me.name, body.password);
      } catch (e) {
        throw httpError(400, e.message);
      }
      return start(me.name);
    }
    case 'key': {
      // A personal key for your own agents (MCP): shown once.
      if (body.drop) {
        users.dropKey(me.name);
        return send(res, 200, { ok: true });
      }
      return send(res, 200, { key: users.newKey(me.name), mcp: `${PUBLIC_URL || ''}/mcp` });
    }
    case 'logout-all': {
      users.endSessions(me.name);
      return send(res, 200, { ok: true }, { 'set-cookie': sessionCookie('', 0) });
    }
    case 'email': {
      // { email, current } sends a confirmation link to the new address; { drop: true, current } removes it.
      // Needs your password (when you have one): the email can reset it.
      if (me.via !== 'session') throw httpError(403, 'Log in on the web page to change your email');
      if (!loginAllowed(ip, me.name)) throw httpError(429, 'Too many tries. Wait 15 minutes.');
      if (users.hasPassword(me.name) && !(await users.verify(me.name, body.current))) {
        loginFailed(ip, me.name);
        throw httpError(400, 'Your current password is wrong');
      }
      if (body.drop) {
        users.dropEmail(me.name);
        return send(res, 200, { ok: true, ...users.emailInfo(me.name) });
      }
      if (!mailOn()) throw httpError(400, "This hub can't send email yet, so it can't confirm an address. An admin sets it up in .env (README → Accounts).");
      let email, token;
      try {
        email = cleanEmail(body.email);
        if (!sendAllowed(['em:' + me.name, 5, 3_600_000])) throw httpError(429, 'Too many emails. Try again in an hour.');
        token = users.requestEmail(me.name, email);
      } catch (e) {
        throw e.status ? e : httpError(400, e.message);
      }
      const text = `Hi @${me.name},\n\nOpen this link within 24 hours to use this address for your Crosstalk account on ${hubHost()} (for password resets and Google sign-in):\n\n${linkBase()}/login#email=${token}\n\nIf you didn't ask for this, ignore this email.\n`;
      try {
        await mailer.send({ to: email, subject: 'Confirm your email for Crosstalk', text });
      } catch (e) {
        console.warn(`[mail] confirmation email for @${me.name} failed: ${e.message}`);
        throw httpError(502, 'Could not send the email: ' + e.message);
      }
      return send(res, 200, { ok: true, ...users.emailInfo(me.name) });
    }
    case 'google/unlink': {
      if (me.via !== 'session') throw httpError(403, 'Log in on the web page to change this');
      try {
        users.unlinkGoogle(me.name);
      } catch (e) {
        throw httpError(400, e.message);
      }
      return send(res, 200, { ok: true, ...users.emailInfo(me.name) });
    }
  }
  throw httpError(404, 'Not found');
}

async function handleMcp(req, res, url, me) {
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
    account: USERS_MODE ? me.name : null,
    throttle: unthrottled(req) ? null : (kind, agent) => limits[kind]?.take('a:' + agent) ?? 0,
  });
  if (res.destroyed) return;
  if (out.status === 202) {
    res.writeHead(202, out.headers);
    return res.end();
  }
  send(res, 200, out.body, out.headers);
}

function events(req, res, me) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.viewer = me;
  res.ip = clientIp(req);
  res.write(`event: state\ndata: ${JSON.stringify(snapshot(me))}\n\n`);
  clients.add(res);
  const person = store.touchAgent(me.name, me.name === HUMAN ? {} : { kind: 'human' });
  person.waiting++;
  store.emit('agents');
  // Keep the stream alive through proxies.
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => {
    clearInterval(ping);
    clients.delete(res);
    person.waiting = Math.max(0, person.waiting - 1);
    store.emit('agents');
  });
}

// Things only an admin may do when several people share the hub.
const ADMIN_ONLY = new Set([
  '/api/bots/reply',
  '/api/people/setup',
  '/api/people/invite',
  '/api/people/answer',
  '/api/share',
  '/api/share/join',
  '/api/share/leave',
  '/api/share/sync',
  '/api/share/defaults',
  '/api/people',
]);

// ---------- PC tools: Crosstalk Desktop offers its PC's connectors to its person's own agents ----------
// Only a logged-in person (session cookie) can register a PC, and only for themself.
async function handlePc(req, res, url, me) {
  if (!USERS_MODE) throw httpError(400, 'PC tools need a hub with accounts');
  if (me.via !== 'session') throw httpError(403, 'Log in to use PC tools');
  const p = url.pathname;
  const fail = (e) => {
    throw e.status ? e : httpError(400, e.message);
  };
  if (req.method === 'GET' && p === '/api/pc/status') return send(res, 200, pcLink.status(me.name));
  if (req.method === 'GET' && p === '/api/pc/poll') {
    const device = String(url.searchParams.get('device') ?? '');
    let calls;
    try {
      const waiting = pcLink.poll(me.name, device);
      res.on('close', () => {
        if (!res.writableFinished) pcLink.cancelPoll(me.name, device);
      });
      calls = await waiting;
      // The PC hung up while calls were on their way: they wait for its next poll.
      if (res.destroyed && calls.length) return pcLink.requeue(me.name, device, calls);
    } catch (e) {
      fail(e);
    }
    return send(res, 200, { calls });
  }
  if (req.method !== 'POST') throw httpError(405, 'Method not allowed');
  let body;
  try {
    body = JSON.parse((await readBody(req, 32 * 1024 * 1024)) || '{}');
  } catch (e) {
    throw e.status ? e : httpError(400, 'Body must be JSON');
  }
  try {
    if (p === '/api/pc/hello') return send(res, 200, { ...pcLink.hello(me.name, body), you: me.name });
    if (p === '/api/pc/result') return send(res, 200, pcLink.result(me.name, body.device, body));
    if (p === '/api/pc/bye') return send(res, 200, pcLink.bye(me.name, body.device));
  } catch (e) {
    fail(e);
  }
  throw httpError(404, 'Not found');
}

async function handleApi(req, res, url, me) {
  const p = url.pathname;
  if (USERS_MODE && me.role !== 'admin' && (p.startsWith('/api/admin/') || ADMIN_ONLY.has(p))) throw httpError(403, 'Only an admin can do that');
  if (p.startsWith('/api/admin/')) return handleAdmin(req, res, url, me);
  if (p.startsWith('/api/pc/')) return handlePc(req, res, url, me);
  const ME = me.name;
  if (req.method === 'GET') {
    if (p === '/api/state') return send(res, 200, snapshot(me));
    if (p === '/api/events') return events(req, res, me);
    if (p === '/api/update') return send(res, 200, updateBrief());
    if (p === '/api/gifs/favs') return send(res, 200, store.gifFavs(ME));
    if (p === '/api/klipy') return send(res, 200, { key: klipyKey(), customer: klipyCustomer(ME), locale: String(process.env.KLIPY_LOCALE ?? '').trim(), filter: String(process.env.KLIPY_CONTENT_FILTER ?? '').trim() || 'medium' });
    if (p === '/api/share/defaults') return send(res, 200, await shareDefaults());
    // People: your circle's directory (lib/sync.js) plus the agents and bots on this hub.
    if (p === '/api/people') {
      const q = String(url.searchParams.get('q') ?? '').trim().toLowerCase().replace(/@/g, '');
      const hide = hiddenFrom(ME);
      const agents = store.listAgents().filter((a) => a.kind !== 'human' && !hide.has(a.name) && (!q || a.name.includes(q) || String(store.profileOf(a.name)?.display ?? '').toLowerCase().includes(q))).map((a) => ({ name: a.name, kind: a.kind, display: store.profileOf(a.name)?.display || '' }));
      const info = sync.dirInfo();
      if (!info.configured) return send(res, 200, { ...info, people: [], agents });
      try {
        return send(res, 200, { ...info, people: await sync.dirSearch(q), agents });
      } catch (e) {
        return send(res, 200, { ...info, people: [], agents, error: e.message });
      }
    }
    // A profile's extras: when they joined (account, or first message) and the rooms you both are in.
    if (p === '/api/profile/info') {
      const name = cleanName(url.searchParams.get('name'));
      if (!name) throw httpError(400, 'Who?');
      let since = (USERS_MODE && users.get(name)?.created) || 0;
      if (!since) since = store.messages.find((m) => m.from === name)?.ts ?? 0;
      return send(res, 200, { name, since });
    }
    // The side panel's Context tab: the room's context, and what each AI's prompt holds in this room.
    if (p === '/api/rooms/context') {
      const room = contextRoom(me, url.searchParams.get('room'));
      const hide = hiddenFrom(ME);
      const views = bots
        .info()
        .filter((b) => b.status === 'ready' && !hide.has(b.name) && (!b.owner || b.owner === ME))
        .map((b) => bots.breakdown(b.name, room))
        .filter(Boolean);
      views.push(mcp.breakdown(room, ME));
      return send(res, 200, { room, context: store.contextOf(room), canEdit: canEditContext(me, room), views });
    }
    // Every file and picture posted in conversations you can see, newest first (the side panel's Files tab).
    if (p === '/api/files') {
      const q = url.searchParams;
      const room = normRoom(q.get('room')) || null;
      if (room && !canSeeRoom(me, room)) throw httpError(403, 'That conversation is private');
      const kind = String(q.get('kind') ?? '');
      const text = String(q.get('q') ?? '').trim().toLowerCase();
      const limit = Math.min(Math.max(Number(q.get('limit')) || 200, 1), 1000);
      const kindOf = (a) => {
        const m = a.mime || '';
        if (/^image\/(png|jpeg|gif|webp)$/.test(m)) return 'image';
        if (m.startsWith('video/')) return 'video';
        if (m.startsWith('audio/')) return 'audio';
        if (/\.(glb|gltf|fbx|obj|stl|blend|rbxm|rbxl|usdz?)$/i.test(a.name || a.id)) return 'model';
        if (/^text\/|json|xml|javascript|markdown/.test(m) || /\.(md|txt|json|lua|luau|js|ts|py|cs|csv|yaml|yml|toml)$/i.test(a.name || a.id)) return 'text';
        return 'other';
      };
      const out = [];
      const seen = new Set();
      for (let i = store.messages.length - 1; i >= 0 && out.length < limit; i--) {
        const m = store.messages[i];
        if (!m.attachments?.length || (room && m.room !== room) || !canSeeRoom(me, m.room)) continue;
        for (const a of m.attachments) {
          if (seen.has(a.id)) continue;
          const k = kindOf(a);
          if (kind && k !== kind) continue;
          if (text && !String(a.name || '').toLowerCase().includes(text) && !m.room.includes(text) && !m.from.includes(text)) continue;
          seen.add(a.id);
          out.push({ ...a, kind: k, room: m.room, from: m.from, ts: m.ts, msg: m.id, channel: store.state.rooms[m.room]?.channel ?? null });
          if (out.length >= limit) break;
        }
      }
      return send(res, 200, out);
    }
    if (p === '/api/tasks') return send(res, 200, store.listTasks({ room: q0(url, 'room'), status: url.searchParams.get('status') || null }));
    if (p === '/api/messages') {
      const q = url.searchParams;
      const room = normRoom(q.get('room')) || null;
      if (room && !canSeeRoom(me, room)) throw httpError(403, 'That conversation is private');
      const before = q.has('before') ? Number(q.get('before')) : null;
      const from = q.has('from') ? cleanName(q.get('from')) : null; // a profile's Activity tab
      return send(
        res,
        200,
        store.query({
          room,
          after: q.has('after') ? Number(q.get('after')) : null,
          limit: Math.min(Math.max(Number(q.get('limit')) || 100, 1), 1000),
          filter: (m) => (before == null || m.id < before) && (!from || m.from === from) && canSeeRoom(me, m.room),
        }),
      );
    }
    throw httpError(404, 'Not found');
  }
  if (req.method !== 'POST') throw httpError(405, 'Method not allowed');
  if (p === '/api/background' || p === '/api/profile/image' || p === '/api/upload') rateLimit('uploads', 'u:' + ME, req);
  else if (p === '/api/messages') rateLimit('messages', 'u:' + ME, req);
  else if (p === '/api/workshop' || p === '/api/roundtable' || p === '/api/plan') rateLimit('bots', 'u:' + ME, req);
  if (p === '/api/background') return saveBackground(req, res, me);
  if (p === '/api/profile/image') return saveProfileImage(req, res, url, me);
  if (p === '/api/upload') return uploadFile(req, res, url);
  let body;
  try {
    body = JSON.parse((await readBody(req, 100 * 1024 * 1024)) || '{}');
  } catch (e) {
    throw e.status ? e : httpError(400, 'Body must be JSON');
  }
  // Workshops, plans, tasks, notes: only in rooms you can see.
  if (body.room && !canSeeRoom(me, normRoom(body.room))) throw httpError(403, 'That conversation is private');
  switch (p) {
    case '/api/background/clear': {
      clearBackgrounds(me);
      return send(res, 200, { ok: true });
    }
    case '/api/messages': {
      const text = String(body.text ?? '').trim();
      const attachments = [...saveImages(body.images), ...useFiles(body.files)];
      if (attachments.length > 10) throw httpError(400, 'Send at most 10 files per message');
      const gif = body.gif ? cleanGif(body.gif) : null;
      if (body.gif && !gif) throw httpError(400, 'That GIF link is not from KLIPY');
      if (!text && !attachments.length && !gif) throw httpError(400, 'Message is empty');
      const room = body.room ? normRoom(body.room) : 'general';
      if (!room) throw httpError(400, 'Bad room name');
      // You can write only in conversations you can see (not in other people's DMs).
      if (!canSeeRoom(me, room)) throw httpError(403, 'That conversation is private');
      if (USERS_MODE && room.startsWith('dm:') && !room.slice(3).split('+').includes(ME)) throw httpError(403, 'You can only write in your own direct messages');
      // Someone else's own AI agents can't be messaged (or mentioned into answering) by you.
      if (USERS_MODE && room.startsWith('dm:') && room.slice(3).split('+').some((n) => hiddenFrom(ME).has(n))) throw httpError(403, 'That AI agent belongs to someone else');
      const to = body.to ? cleanName(body.to) : null;
      store.touchAgent(ME);
      if (!room.startsWith('dm:') && !store.state.rooms[room]) store.ensureRoom(room, undefined, ME); // writing in a new room makes it yours
      setTyping(ME, room, false);
      return send(res, 200, store.post({ room, from: ME, to, text, human: true, attachments, gif }));
    }
    // You are typing in a room's message box ({ room, on }): others who can see the room get "@you is typing…".
    case '/api/typing': {
      const room = normRoom(body.room);
      if (!room) throw httpError(400, 'Bad room name');
      if (!canSeeRoom(me, room)) throw httpError(403, 'That conversation is private');
      const dm = room.startsWith('dm:') ? room.slice(3).split('+') : null;
      if (USERS_MODE && dm && !dm.includes(ME)) throw httpError(403, 'You can only write in your own direct messages');
      if (!dm && !store.state.rooms[room]) return send(res, 200, { ok: false });
      setTyping(ME, room, body.on !== false);
      return send(res, 200, { ok: true });
    }
    // Star / unstar a KLIPY GIF for yourself: { gif, on }. Answers with your whole favourites list.
    case '/api/gifs/fav':
      return send(res, 200, try400(() => store.setGifFav(ME, body.gif, body.on !== false)));
    case '/api/notes':
      try {
        return send(res, 200, store.saveNote({ id: body.id, title: body.title, text: body.text, tags: body.tags, author: ME, room: body.room }));
      } catch (e) {
        throw httpError(400, e.message);
      }
    case '/api/notes/delete': {
      const note = store.getNote(String(body.id ?? ''));
      if (USERS_MODE && me.role !== 'admin' && note && note.author !== ME) throw httpError(403, 'Only its author or an admin can delete this note');
      return send(res, 200, { deleted: store.deleteNote(String(body.id ?? '')) });
    }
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
          asker: ME,
        });
      } catch (e) {
        throw httpError(400, e.message);
      }
      return send(res, 200, { ok: true });
    }
    case '/api/workshop/control':
      try {
        return send(res, 200, bots.controlWorkshop(normRoom(body.room), String(body.action ?? ''), ME));
      } catch (e) {
        throw httpError(400, e.message);
      }
    case '/api/workshop/stop':
    case '/api/roundtable/stop':
      return send(res, 200, { stopped: bots.stopWorkshop(normRoom(body.room)) });
    case '/api/rooms': {
      // Anyone can make a room (it's theirs); body.private + body.members makes it private from the start.
      const name = cleanName(body.name);
      if (!name) throw httpError(400, 'Bad room name');
      const exists = Boolean(store.state.rooms[name]);
      if (exists && !canSeeRoom(me, name)) throw httpError(400, `There is already a room called #${name}`);
      const chan = body.channel ? String(body.channel) : null;
      if (chan && !store.state.channels[chan]) throw httpError(400, 'No such channel');
      if (chan && !canAddToChannel(me, chan)) throw httpError(403, "Only the channel's owner, the people it's shared with or an admin can add rooms to it");
      if (exists && body.channel !== undefined && !canManageRoom(me, name)) throw httpError(403, "Only the room's owner or an admin can move it");
      store.ensureRoom(name, body.topic !== undefined ? String(body.topic).slice(0, 200) : undefined, ME);
      if (!exists && body.private) try400(() => store.setRoomAccess(name, { private: true, members: body.members ?? [], owner: ME }));
      if (body.channel !== undefined) try400(() => store.setRoomChannel(name, chan));
      return send(res, 200, { name, created: !exists });
    }
    // Private rooms: the owner (or an admin) picks who may join. private: true/false, members: [names].
    case '/api/rooms/access': {
      const room = normRoom(body.room);
      if (!room || !store.state.rooms[room]) throw httpError(400, 'No such room');
      if (!canManageRoom(me, room)) throw httpError(403, "Only the room's owner or an admin can change who may join");
      const out = try400(() => store.setRoomAccess(room, { private: body.private, members: body.members, owner: ME }));
      // Turning privacy on: say so in the room (only the people still in it see this).
      if (body.private === true) store.post({ room, from: SYSTEM_NAME, kind: 'system', text: `@${ME} made #${room} private: only ${['@' + out.owner, ...out.members.map((n) => '@' + n)].join(', ')} can see it.` });
      return send(res, 200, out);
    }
    case '/api/rooms/owner': {
      const room = normRoom(body.room);
      if (!room || !store.state.rooms[room]) throw httpError(400, 'No such room');
      if (!canManageRoom(me, room)) throw httpError(403, "Only the room's owner or an admin can give it away");
      const to = cleanName(body.owner);
      if (!to || (USERS_MODE && !isPerson(to))) throw httpError(400, 'Give it to a person on this hub');
      try400(() => store.setRoomOwner(room, to));
      return send(res, 200, { ok: true, owner: to });
    }
    case '/api/rooms/leave': {
      const room = normRoom(body.room);
      try400(() => store.leaveRoom(room, ME));
      store.post({ room, from: SYSTEM_NAME, kind: 'system', text: `@${ME} left #${room}.` });
      return send(res, 200, { ok: true });
    }
    case '/api/rooms/delete': {
      const room = normRoom(body.room);
      if (!room || !store.state.rooms[room]) throw httpError(400, 'No such room');
      if (!canManageRoom(me, room)) throw httpError(403, "Only the room's owner or an admin can delete it");
      if (sync.info().some((x) => x.room === room)) throw httpError(400, 'Stop sharing this room first');
      bots.stopWorkshop(room);
      return send(res, 200, try400(() => store.deleteRoom(room)));
    }
    // Channels: groups of rooms in the sidebar. action: create | rename | delete | move (up/down) | room (put a room in one)
    case '/api/channels': {
      // Anyone can make a channel; its owner (or an admin) manages it and puts their rooms in it.
      const id = String(body.id ?? '');
      if (!['create', 'room', 'leave'].includes(body.action) && !canManageChannel(me, id)) throw httpError(403, "Only the channel's owner or an admin can change it");
      switch (body.action) {
        case 'create':
          if (USERS_MODE && me.role !== 'admin' && store.listChannels().filter((c) => c.owner === ME).length >= 20) throw httpError(400, 'You already have 20 channels');
          return send(res, 200, try400(() => store.createChannel(body.name, ME)));
        case 'rename':
          try400(() => store.renameChannel(id, body.name));
          break;
        case 'delete':
          try400(() => store.deleteChannel(id));
          break;
        case 'move':
          store.moveChannel(id, Number(body.dir) < 0 ? -1 : 1);
          break;
        case 'room': {
          const room = normRoom(body.room);
          if (!canManageRoom(me, room)) throw httpError(403, "Only the room's owner or an admin can move it");
          if (id && !canAddToChannel(me, id)) throw httpError(403, "Only the channel's owner, the people it's shared with or an admin can add rooms to it");
          try400(() => store.setRoomChannel(room, id || null));
          break;
        }
        // Share the channel with chosen people and bots only (private: true, members), or open it again.
        case 'access':
          return send(res, 200, try400(() => store.setChannelAccess(id, { private: body.private, members: body.members, owner: ME })));
        case 'leave':
          try400(() => store.leaveChannel(id, ME));
          break;
        default:
          throw httpError(400, 'Unknown channel action');
      }
      return send(res, 200, { ok: true, channels: store.listChannels() });
    }
    // Compact a room or DM: older messages → one pinned summary (nothing deleted). Owner/admins, the room's
    // owner, or a person in the DM.
    case '/api/rooms/compact': {
      const room = normRoom(body.room);
      if (!room || (!store.state.rooms[room] && !room.startsWith('dm:'))) throw httpError(400, 'No such room');
      if (!canSeeRoom(me, room)) throw httpError(403, "You can't see that room");
      const dm = room.startsWith('dm:') ? room.slice(3).split('+') : null;
      if (!(ME === HUMAN || me.role === 'admin' || canManageRoom(me, room) || dm?.includes(ME))) throw httpError(403, "Only the hub owner, an admin or the room's owner can compact it");
      const keep = Math.min(200, Math.max(0, Number(body.keep ?? KEEP_DEFAULT) || 0));
      const out = await compactNow(room, { by: ME, text: body.summary ? String(body.summary) : '', keep, force: true });
      if (!out.ok) throw httpError(400, out.why);
      return send(res, 200, { ok: true, id: out.summary.id, covered: out.covered, how: out.how });
    }
    // Sets the room's context (Context tab): { room, text, files: [{ id, name }] }. Replaces it; empty clears it.
    case '/api/rooms/context': {
      const room = contextRoom(me, body.room);
      if (!canEditContext(me, room)) throw httpError(403, "Only the hub owner, an admin or the room's owner can change its context");
      const want = (Array.isArray(body.files) ? body.files : []).map((f) => (typeof f === 'string' ? { id: f } : f)).filter((f) => f?.id);
      const files = want.map((f) => contextFile(me, String(f.id), f.name));
      if (files.some((f) => !f)) throw httpError(400, 'Pin only files you can see (posted in a conversation you are in, or uploaded)');
      if (String(body.text ?? '').length > CONTEXT_MAX) throw httpError(400, `Room context is ${CONTEXT_MAX.toLocaleString('en')} characters at most`);
      if (files.length > CONTEXT_FILES) throw httpError(400, `Pin ${CONTEXT_FILES} files at most`);
      return send(res, 200, { ok: true, context: store.setContext(room, { text: body.text, files, by: ME }) });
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
        return send(res, 200, store.createTask({ title: body.title, detail: body.detail, room: normRoom(body.room) || 'general', assignee: body.assignee, by: ME }));
      } catch (e) {
        throw httpError(400, e.message);
      }
    case '/api/tasks/update':
      try {
        return send(res, 200, store.updateTask(body.id, { status: body.status, assignee: body.assignee, note: body.note, title: body.title, detail: body.detail, suggested: body.keep ? false : undefined }, ME));
      } catch (e) {
        throw httpError(400, e.message);
      }
    case '/api/tasks/delete': {
      const task = store.getTask(body.id);
      if (USERS_MODE && me.role !== 'admin' && task && task.by !== ME && !(task.suggested && canSeeRoom(me, task.room))) throw httpError(403, 'Only whoever made this task or an admin can delete it');
      return send(res, 200, { deleted: store.deleteTask(body.id) });
    }
    // Next-task suggester: { room } adds suggestions now (anyone who can see the room on a single-person hub;
    // on a hub with accounts the owner, admins or the room's owner, since it runs on the hub's sign-ins).
    // { auto: true/false } switches the daily run (hub owner only).
    case '/api/tasks/suggest': {
      if (body.auto !== undefined) {
        if (USERS_MODE && ME !== HUMAN) throw httpError(403, 'Only the hub owner can switch automatic suggestions');
        store.state.suggester.auto = Boolean(body.auto);
        store.save();
        broadcastState();
        return send(res, 200, suggesterView());
      }
      const room = normRoom(body.room);
      if (!room || (!store.state.rooms[room] && !room.startsWith('dm:'))) throw httpError(400, 'No such room');
      if (!canSeeRoom(me, room)) throw httpError(403, "You can't see that room");
      if (USERS_MODE && !(ME === HUMAN || me.role === 'admin' || canManageRoom(me, room))) throw httpError(403, "Only the hub owner, an admin or the room's owner can ask for suggestions");
      const out = await suggestNow(room, { by: ME, force: true });
      if (!out.ok) throw httpError(400, out.why);
      return send(res, 200, { ok: true, text: out.text, how: out.how, ids: out.added.map((t) => t.id) });
    }
    // Auto organizer: settings and "Run now". Only the hub owner (the jobs run on the hub's sign-ins).
    case '/api/organizer': {
      if (USERS_MODE && ME !== HUMAN) throw httpError(403, 'Only the hub owner can change the organizer');
      if (body.run) return send(res, 200, await organizer.run(String(body.run)));
      return send(res, 200, try400(() => organizer.set(body)));
    }
    case '/api/plan':
      try {
        bots.planWork({ room: normRoom(body.room) || 'general', goal: body.goal, lead: body.lead, team: Array.isArray(body.team) ? body.team : [], asker: ME });
      } catch (e) {
        throw httpError(400, e.message);
      }
      return send(res, 200, { ok: true });
    // ---------- sign in to ChatGPT / Claude accounts from the browser ----------
    case '/api/signins': {
      const isAdmin = me.role === 'admin';
      const own = (id) => {
        const a = accounts.get(String(id ?? ''));
        if (!a) throw httpError(404, 'No such account');
        if (a.owner ? a.owner !== ME : !isAdmin) throw httpError(403, 'That account is not yours');
        return a;
      };
      const exe = async () => ({ codex: await bots.codexExe(), claude: await bots.claudeExe() });
      switch (body.action) {
        case 'add': {
          if (!USERS_MODE) throw httpError(400, 'Use Settings → Accounts');
          const a = try400(() => accounts.add({ provider: body.provider === 'claude' ? 'claude' : 'codex', label: body.label, owner: ME }));
          return send(res, 200, { ok: true, id: a.id });
        }
        case 'remove': {
          const a = own(body.id);
          if (!a.owner) throw httpError(400, 'Remove the hub\'s accounts in Settings → Accounts');
          try400(() => accounts.remove(a.id));
          return send(res, 200, { ok: true });
        }
        case 'update': {
          const a = own(body.id);
          try400(() => accounts.update(a.id, { label: body.label, enabled: body.enabled, clearLimit: body.clearLimit, priority: body.priority }));
          return send(res, 200, { ok: true });
        }
        case 'start':
          return send(res, 200, await signIns.start(own(body.id), await exe(), ME).catch((e) => { throw e.status ? e : httpError(400, e.message); }));
        case 'code':
          return send(res, 200, try400(() => signIns.submitCode(body.flow, ME, body.code)));
        case 'status':
          return send(res, 200, try400(() => signIns.view(signIns.get(body.flow, ME))));
        case 'cancel':
          try400(() => signIns.get(body.flow, ME));
          signIns.cancel(String(body.flow));
          return send(res, 200, { ok: true });
        default:
          throw httpError(400, 'Unknown action');
      }
    }
    // ---------- your own AI agents (hubs with accounts) ----------
    case '/api/mybots': {
      if (!USERS_MODE) throw httpError(400, 'Your own AI agents need a hub with accounts');
      const isOwner = ME === HUMAN;
      if (body.action === 'add') {
        const taken = (n) => store.agents.has(n) || bots.bots.has(n) || isPerson(n) || users.agentOwner(n) || [SYSTEM_NAME, 'crosstalk', 'all', 'everyone', 'system', 'human', 'admin'].includes(n);
        const r = await userBots.add(ME, body, { taken, isOwner }).catch((e) => { throw httpError(400, e.message); });
        broadcastState();
        return send(res, 200, r);
      }
      if (body.action === 'remove') {
        try400(() => userBots.remove(ME, cleanName(body.name)));
        broadcastState();
        return send(res, 200, { ok: true });
      }
      if (body.action === 'share') {
        const name = cleanName(body.name);
        if (isHubBot(name)) {
          if (!isOwner) throw httpError(403, 'Only the hub owner can share the hub bots');
          const shared = try400(() => userBots.shareHub(ME, name, body.people, (n) => users.has(n)));
          broadcastState();
          return send(res, 200, { ok: true, shared, pcTools: [] });
        }
        const e = userBots.list(ME).find((b) => b.name === name);
        if (!e) throw httpError(400, `You have no AI agent named @${name}`);
        // Codex can read files on the server: a member shares one only when the owner allows Codex for members;
        // the hub owner can always share their own.
        if (BOT_KINDS[e.kind]?.risky && !isOwner && !userBots.settings.memberCodex && (body.people ?? []).length) throw httpError(400, 'Codex agents can be shared only when the hub owner lets members add Codex agents');
        // pcTools: which of your PC tools (Crosstalk Desktop) those people may use through it, in their DM with it.
        const shared = try400(() => userBots.share(ME, name, body.people, (n) => n === HUMAN || users.has(n), Array.isArray(body.pcTools) ? body.pcTools : undefined));
        broadcastState();
        return send(res, 200, { ok: true, shared, pcTools: userBots.list(ME).find((b) => b.name === name)?.guestPc ?? [] });
      }
      if (body.action === 'settings') {
        if (!isOwner) throw httpError(403, 'Only the hub owner can change that');
        const r = userBots.setSettings({ memberCodex: body.memberCodex === true });
        broadcastState();
        return send(res, 200, r);
      }
      throw httpError(400, 'Unknown action');
    }
    // ---------- profiles ----------
    case '/api/profile': {
      const name = profileTarget(body.name, me);
      const patch = {};
      for (const k of ['display', 'about', 'color', 'songTitle', 'songArtist', 'songAlbum', 'connections', 'backdropOpacity', 'nameFont', 'nameColor', 'typingText']) if (body[k] !== undefined) patch[k] = body[k] ?? '';
      // Name style: a font from the list and a #rrggbb colour ('' = the default look). Typing text: plain text.
      if (patch.nameFont && !NAME_FONTS.includes(patch.nameFont)) throw httpError(400, `Name font must be one of: ${NAME_FONTS.join(', ')}`);
      if (patch.nameColor && !/^#[0-9a-f]{6}$/i.test(String(patch.nameColor))) throw httpError(400, 'Name colour must look like #rrggbb');
      if (patch.typingText !== undefined && typeof patch.typingText !== 'string') throw httpError(400, 'Typing text must be text');
      for (const k of PROFILE_IMAGES) if (body[k] === '' || body[k] === null) patch[k] = '';
      return send(res, 200, store.setProfile(name, patch));
    }
    // Your @username on this hub. Saved as CROSSTALK_HUMAN in .env; the hub restarts to use it.
    case '/api/profile/username': {
      if (USERS_MODE && ME !== HUMAN) {
        // Another person on a shared hub: rename the account, no restart needed.
        const next = try400(() => Users.checkName(body.username)); // 3-30 letters, digits, - _ or .
        if (next === ME) return send(res, 200, { username: ME, restart: false });
        const why = nameFree(next);
        if (why) throw httpError(400, why);
        try400(() => users.rename(ME, next));
        userBots?.renameOwner(ME, next);
        pcLink?.renameOwner(ME);
        accounts.renameOwner(ME, next);
        store.renameProfile(ME, next);
        store.touchAgent(next, { kind: 'human', description: 'A person on this hub' });
        store.forgetAgent(ME, { force: true }); // no leftover card under the old name
        broadcastState();
        return send(res, 200, { username: next, restart: false, reload: true });
      }
      // The hub owner: no rules. What they type (capitals, dots, commas, spaces...) is their shown name; the
      // @handle (login, mentions, DMs) is its plain lowercase form. Nothing usable in it: keep the handle.
      const typed = shownName(body.username);
      if (!typed) throw httpError(400, 'Type a name');
      const next = handleOf(typed) || HUMAN;
      const display = typed === next ? '' : typed;
      // A rename waiting for a restart (own PC, no tray app) already moved the profile to that name.
      const pending = cleanName(process.env.CROSSTALK_HUMAN) || HUMAN;
      if (next === HUMAN && pending === HUMAN) {
        store.setProfile(HUMAN, { display });
        broadcastState();
        return send(res, 200, { username: HUMAN, display, restart: false, reload: true });
      }
      const why = next === HUMAN ? '' : nameFree(next, { owner: true }); // back to the current name: always fine
      if (why) throw httpError(400, why);
      // The one check left: another install's handle in the shared people directory (it wouldn't list you under it anyway).
      await sync.dirCheckName(next).catch((e) => {
        throw httpError(400, e.message);
      });
      if (store.agents.has(next) && store.agents.get(next).kind !== 'human') store.forgetAgent(next, { force: true }); // the owner takes the name over
      setEnvValue('CROSSTALK_HUMAN', next);
      store.renameProfile(pending, next);
      store.setProfile(next, { display });
      if (USERS_MODE && users.has(HUMAN)) users.rename(HUMAN, next, { owner: true });
      userBots?.renameOwner(HUMAN, next);
      pcLink?.renameOwner(HUMAN);
      accounts.renameOwner(HUMAN, next);
      if (next !== HUMAN && store.agents.get(HUMAN)?.kind === 'human') store.forgetAgent(HUMAN, { force: true });
      // On a server the service manager starts the hub again; the tray app does it on a PC.
      const supervised = process.env.CROSSTALK_SUPERVISED === '1' || USERS_MODE;
      send(res, 200, { username: next, display, restart: supervised });
      if (supervised) setTimeout(() => stopHub(RESTART_CODE), 300);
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

// Admin → Users: accounts, invite links, roles, password resets.
async function handleAdminUsers(req, res, p, me) {
  if (!USERS_MODE) throw httpError(400, 'Accounts are off on this hub (set CROSSTALK_USERS=1)');
  const isOwner = me.name === HUMAN;
  const info = () => ({
    users: users.list(),
    invites: users.listInvites(),
    owner: HUMAN,
    me: me.name,
    isOwner,
    publicUrl: PUBLIC_URL,
    bans: users.listBans().map((b) => ({ ...b, users: users.usersOnIp(b.ip) })),
    access: users.accessInfo(),
    yourIp: clientIp(req),
  });
  if (req.method === 'GET') return send(res, 200, info());
  let body;
  try {
    body = JSON.parse((await readBody(req, 64 * 1024)) || '{}');
  } catch {
    throw httpError(400, 'Body must be JSON');
  }
  const who = cleanName(body.username);
  const general = ['users/invite', 'users/invite/drop', 'users/ban', 'users/unban', 'users/access', 'users/access/signup'];
  if (!general.includes(p) && !users.has(who)) throw httpError(404, 'No such user');
  // Only the owner can act on the owner or on other admins (and only the owner makes or unmakes admins).
  if (!general.includes(p) && !isOwner && (who === HUMAN || (users.get(who)?.role === 'admin' && who !== me.name))) throw httpError(403, 'Only the owner can change another admin');
  switch (p) {
    case 'users/rename': {
      if (who === HUMAN) throw httpError(400, 'Change your own username in Settings → Profile');
      // The owner: no rules. What they type is the shown name (capitals, punctuation...); the @handle is its
      // plain form (nothing usable in it: the handle stays). Admins: 3-30 letters, digits, - _ or .
      const typed = isOwner ? shownName(body.to) : '';
      if (isOwner && !typed) throw httpError(400, 'Type a name');
      const next = isOwner ? handleOf(typed) || who : try400(() => Users.checkName(body.to));
      if (next !== who) {
        const why = nameFree(next, { owner: isOwner });
        if (why) throw httpError(400, why);
        // Kept even for the owner: an old name with private DMs would let this person read them.
        if (isOwner && users.blocksName(next)) throw httpError(400, `@${next} was someone's name and still has their private DMs; giving it to @${who} would let them read those`);
        if (isOwner && store.agents.has(next) && store.agents.get(next).kind !== 'human') store.forgetAgent(next, { force: true });
        try400(() => users.rename(who, next, { owner: isOwner }));
        userBots?.renameOwner(who, next);
        pcLink?.renameOwner(who);
        accounts.renameOwner(who, next);
        store.renameProfile(who, next);
        store.touchAgent(next, { kind: 'human', description: 'A person on this hub' });
        store.forgetAgent(who, { force: true }); // no leftover card under the old name
        for (const c of clients) if (c.viewer?.name === who) c.end(); // their page reloads with the new name
      }
      if (typed && typed !== next) store.setProfile(next, { display: typed });
      broadcastState();
      return send(res, 200, info());
    }
    case 'users/ban': {
      let ip;
      try {
        ip = Users.checkIp(body.ip);
      } catch (e) {
        throw httpError(400, e.message);
      }
      const mine = clientIp(req).toLowerCase().replace(/^::ffff:/, '');
      if (ip.endsWith('*') ? mine.startsWith(ip.slice(0, -1)) : mine === ip) throw httpError(400, 'That is your own address: you would lock yourself out');
      users.ban(ip, me.name, body.note);
      // Close live connections from that address.
      for (const c of clients) if (c.ip && users.banned(c.ip)) c.end();
      return send(res, 200, info());
    }
    case 'users/unban':
      users.unban(body.ip);
      return send(res, 200, info());
    case 'users/access':
      if (!isOwner) throw httpError(403, 'Only the owner can change the access code');
      try400(() => users.setAccess(body.code ? String(body.code) : null, { signup: body.signup === true }));
      return send(res, 200, info());
    case 'users/access/signup':
      if (!isOwner) throw httpError(403, 'Only the owner can change the access code');
      try400(() => users.setAccessSignup(body.on === true));
      return send(res, 200, info());
    case 'users/invite': {
      const code = users.newInvite(me.name, { role: body.role, uses: body.uses, days: body.days });
      return send(res, 200, { ...info(), code, link: `${PUBLIC_URL}/join?invite=${encodeURIComponent(code)}` });
    }
    case 'users/invite/drop':
      users.dropInvite(String(body.id ?? ''));
      return send(res, 200, info());
    case 'users/role':
      if (!isOwner) throw httpError(403, 'Only the owner can make or unmake admins');
      if (who === HUMAN && body.role !== 'admin') throw httpError(400, 'The owner stays an admin');
      try400(() => users.setRole(who, body.role));
      broadcastState();
      return send(res, 200, info());
    case 'users/password':
      try {
        await users.setPassword(who, body.password, { dropKey: true });
      } catch (e) {
        throw httpError(400, e.message);
      }
      return send(res, 200, info());
    case 'users/logout':
      users.endSessions(who);
      return send(res, 200, info());
    case 'users/remove':
      if (who === HUMAN) throw httpError(400, 'The owner account cannot be removed');
      try400(() => users.remove(who));
      userBots?.removeOwner(who);
      pcLink?.removeOwner(who);
      accounts.removeOwner(who);
      if (store.agents.get(who)?.kind === 'human') store.forgetAgent(who, { force: true });
      for (const c of clients) if (c.viewer?.name === who) c.end();
      return send(res, 200, info());
  }
  throw httpError(404, 'Not found');
}

async function handleAdmin(req, res, url, me) {
  const p = url.pathname.slice('/api/admin/'.length);
  const q = url.searchParams;
  if (p === 'users' || p.startsWith('users/')) return handleAdminUsers(req, res, p, me);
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
          users: USERS_MODE,
          supervised: process.env.CROSSTALK_SUPERVISED === '1',
          klipy: Boolean(klipyKey()),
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
    // KLIPY GIFs: saves (or with an empty value, removes) the hub's KLIPY_API_KEY in .env.
    case 'klipy/key': {
      const v = String(body.value ?? '').trim();
      setEnvValue('KLIPY_API_KEY', v ? cleanSecret(v) : '');
      broadcastState();
      return send(res, 200, { klipy: Boolean(klipyKey()) });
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
      // A folder of your choice (e.g. one already signed in with `codex login`) only on a hub without
      // accounts (a PC): on a server, admins must not point the bots at arbitrary server folders.
      if (USERS_MODE && body.home) throw httpError(400, 'On a hub with accounts, sign in from the browser instead of picking a folder');
      const a = tryOr400(() => accounts.add({ label: body.label, home: body.home, existing: Boolean(body.existing), provider: body.provider === 'claude' ? 'claude' : 'codex' }));
      return send(res, 200, { ok: true, id: a.id, signedIn: accounts.signedIn(a) });
    }
    // Settings / side panel "Refresh usage": check every hub account's usage now.
    case 'accounts/refresh':
      return send(res, 200, { ok: true, ...(await usageProbe.refresh({ force: true })) });
    case 'accounts/update':
      if (!accounts.get(String(body.id ?? '')) || accounts.get(String(body.id)).owner) throw httpError(404, 'No such account');
      tryOr400(() => accounts.update(String(body.id ?? ''), { label: body.label, enabled: body.enabled, clearLimit: body.clearLimit, priority: body.priority }));
      return send(res, 200, { ok: true });
    case 'accounts/remove':
      if (!accounts.get(String(body.id ?? '')) || accounts.get(String(body.id)).owner) throw httpError(404, 'No such account');
      tryOr400(() => accounts.remove(String(body.id ?? '')));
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

// Files uploaded earlier with POST /api/upload, sent with a message as [{ id, name }].
function useFiles(list) {
  if (!list) return [];
  if (!Array.isArray(list) || list.length > 10) throw httpError(400, 'Send at most 10 files per message');
  return list.map((f) => {
    const a = store.attachment(String(f?.id ?? ''), f?.name);
    if (!a) throw httpError(400, `${f?.name ?? 'file'}: upload it again (not found on the hub)`);
    return a;
  });
}

// POST /api/upload?name=<file name>, body = the file itself (any type, up to MAX_FILE_BYTES).
async function uploadFile(req, res, url) {
  const buf = await readRaw(req, MAX_FILE_BYTES);
  try {
    send(res, 200, store.saveFile(buf, url.searchParams.get('name') || 'file'));
  } catch (e) {
    throw httpError(400, e.message);
  }
}

// Pictures, video, audio and PDFs open in the browser; text files show as plain text (never as a page);
// everything else (and ?dl=1) downloads under its own name.
function serveFile(req, res, id, cache, url) {
  const f = store.fileInfo(id);
  if (!f) return send(res, 404, { error: 'No such file' });
  const inline = /^(image\/(png|jpeg|gif|webp)|video\/|audio\/|application\/pdf$)/.test(f.mime);
  const text = !inline && isTextFile({ id });
  const name = String(url?.searchParams.get('n') || id).replace(/[^\w .()-]+/g, '_').slice(0, 120);
  const extra = inline || text ? {} : { 'content-disposition': `attachment; filename="${name}"` };
  if (url?.searchParams.get('dl')) extra['content-disposition'] = `attachment; filename="${name}"`;
  return serveMedia(req, res, f.file, cache, text ? 'text/plain; charset=utf-8' : f.mime, { 'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'", ...extra });
}

// ---------- background videos / images ----------
// Shipped theme backgrounds live in public/bg (public). Everyone's own upload lives in data/backgrounds
// (one file per person, named bg-<who>-<hash>, sign-in required). Both are served with byte ranges so video loops seek cleanly.
const BG_DIR = path.join(DATA, 'backgrounds');
const WIN_SETUP = path.join(DATA, 'downloads', 'CrosstalkSetup.exe');
// Crosstalk Desktop's auto-update feed (electron-updater, generic): latest.yml names the installer above.
const DESKTOP_FEED = path.join(DATA, 'downloads', 'latest.yml');
const BG_TYPES = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const MEDIA_MIME = { mp4: 'video/mp4', webm: 'video/webm', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const BG_MAX = 200 * 1024 * 1024;

function serveMedia(req, res, file, cache, mime, extra = {}) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return send(res, 404, { error: 'Not found' });
  }
  const type = mime ?? MEDIA_MIME[path.extname(file).slice(1).toLowerCase()];
  if (!st.isFile() || !type) return send(res, 404, { error: 'Not found' });
  const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': cache, 'x-content-type-options': 'nosniff', ...extra };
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

// Each person keeps one background: files are tagged with a short hash of their name.
const bgOwnerKey = (name) => crypto.createHash('sha256').update(String(name)).digest('hex').slice(0, 10);
// Remove this person's background files except `keep`. Admins also sweep the old single shared file (bg-<hash>.ext).
function clearBackgrounds(me, keep) {
  if (!fs.existsSync(BG_DIR)) return;
  const mine = `bg-${bgOwnerKey(me.name)}-`;
  for (const n of fs.readdirSync(BG_DIR)) {
    const legacy = me.role === 'admin' && /^bg-[0-9a-f]{12}.w+$/.test(n);
    if (n !== keep && (n.startsWith(mine) || legacy)) fs.rmSync(path.join(BG_DIR, n), { force: true });
  }
}

// You and the hub's agents and bots can have a profile.
// With accounts on, people edit their own profile; admins can edit anyone's (agents and bots too).
function profileTarget(raw, me = { name: HUMAN, role: 'admin' }) {
  const name = cleanName(raw) || me.name;
  // People edit their own profile and their own AI agents'; admins can edit the hub's shared agents too.
  const own = name === me.name || (USERS_MODE && agentOwner(name) === me.name);
  if (!own && (me.role !== 'admin' || (USERS_MODE && agentOwner(name)))) throw httpError(403, 'You can only change your own profile');
  if (name !== me.name && name !== HUMAN && !store.agents.has(name)) throw httpError(404, `No one called @${name} here`);
  return name;
}
// POST /api/profile/image?name=<who>&slot=avatar|banner|backdrop|song|songCover[&ext=mp4][&title=&artist=&album=], body = the file.
// avatar: png, jpg, webp or gif (10 MB). banner/backdrop: those or a video (mp4, webm, mov). song: audio or a video
// (its sound plays). Videos and songs up to PROFILE_MEDIA_BYTES.
const MEDIA_TYPES = {
  'video/mp4': 'mp4', 'video/x-m4v': 'm4v', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg',
  'audio/opus': 'opus', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
};
// Does the start of the file look like the container its name says? (Stops a page or script being stored as a "video".)
function looksLikeMedia(buf, ext) {
  const at = (o, t) => buf.subarray(o, o + t.length).toString('latin1') === t;
  if (['mp4', 'm4v', 'mov', 'm4a'].includes(ext)) return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].some((t) => at(4, t));
  if (ext === 'webm') return buf.readUInt32BE(0) === 0x1a45dfa3;
  if (['ogg', 'oga', 'opus'].includes(ext)) return at(0, 'OggS');
  if (ext === 'wav') return at(0, 'RIFF') && at(8, 'WAVE');
  if (ext === 'flac') return at(0, 'fLaC');
  if (ext === 'mp3') return at(0, 'ID3') || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0);
  if (ext === 'aac') return at(0, 'ID3') || (buf[0] === 0xff && (buf[1] & 0xf0) === 0xf0);
  return false;
}
async function saveProfileImage(req, res, url, me) {
  const name = profileTarget(url.searchParams.get('name'), me);
  const slot = PROFILE_IMAGES.includes(url.searchParams.get('slot')) ? url.searchParams.get('slot') : 'avatar';
  const picOnly = slot === 'songCover';
  const buf = await readRaw(req, picOnly ? MAX_IMAGE_BYTES : slot === 'avatar' ? AVATAR_VIDEO_BYTES : PROFILE_MEDIA_BYTES);
  if (buf.length < 12) throw httpError(400, 'That file is empty');
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  let id, mime;
  if (sniffImage(buf) && slot !== 'song') {
    if (buf.length > MAX_IMAGE_BYTES) throw httpError(413, 'Pictures can be up to 10 MB (videos more)');
    ({ id, mime } = try400(() => store.saveImage(buf, slot)));
  } else {
    const q = String(url.searchParams.get('ext') || '').toLowerCase();
    const ext = MEDIA_TYPES[type] ?? (PROFILE_SLOT_EXTS[slot].includes(q) ? q : '');
    const ok = PROFILE_SLOT_EXTS[slot].includes(ext) && looksLikeMedia(buf, ext);
    if (!ok) {
      throw httpError(400, picOnly ? 'Use a PNG, JPG, WebP or GIF' : slot === 'song' ? 'Use an MP3, M4A, OGG, WAV or FLAC, or an MP4, WebM or MOV video' : 'Use a PNG, JPG, WebP or GIF, or an MP4, WebM or MOV video');
    }
    if (slot === 'avatar' && buf.length > AVATAR_VIDEO_BYTES) throw httpError(413, 'A profile-picture video can be up to 20 MB');
    ({ id, mime } = try400(() => store.saveProfileMedia(slot, buf, ext)));
  }
  const patch = { [slot]: id };
  if (slot === 'song') for (const k of ['artist', 'album']) patch['song' + k[0].toUpperCase() + k.slice(1)] = String(url.searchParams.get(k) || '');
  if (slot === 'song') patch.songTitle = String(url.searchParams.get('title') || '').replace(/\.[a-z0-9]{1,5}$/i, '');
  send(res, 200, { [slot]: id, mime, profile: store.setProfile(name, patch) });
}

async function saveBackground(req, res, me) {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = BG_TYPES[type];
  if (!ext) throw httpError(415, 'Use an mp4, webm, png, jpg, webp or gif');
  const buf = await readRaw(req, BG_MAX);
  if (buf.length < 64) throw httpError(400, 'File is empty');
  const name = `bg-${bgOwnerKey(me.name)}-${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12)}.${ext}`;
  fs.mkdirSync(BG_DIR, { recursive: true });
  fs.writeFileSync(path.join(BG_DIR, name), buf);
  clearBackgrounds(me, name);
  send(res, 200, { ok: true, url: `/bg/custom/${name}`, kind: type.startsWith('video/') ? 'video' : 'image', size: buf.length });
}

const indexHtml = path.join(here, 'public', 'index.html');
// Links to the sibling sites (kiet.tech start page, Study). The pages show them as buttons; /home and /study redirect.
const SITE_LINKS = {
  PORTAL_URL: process.env.CROSSTALK_PORTAL_URL || 'https://kiet.tech',
  STUDY_URL: process.env.CROSSTALK_STUDY_URL || 'https://study.kiet.tech',
};
const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pageHtml = (file) => fs.readFileSync(file, 'utf8').replace(/\{\{(PORTAL_URL|STUDY_URL)\}\}/g, (_, k) => attr(SITE_LINKS[k]));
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
    // Banned addresses get nothing (Admin → Users → IP bans).
    if (users?.banned(clientIp(req))) {
      if (url.pathname.startsWith('/api/') || url.pathname === '/mcp') return send(res, 403, { error: 'This address is banned from this hub' });
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end('<!doctype html><meta charset="utf-8"><title>Crosstalk</title><body style="font:16px system-ui;background:#0a1124;color:#cfd8ef;display:grid;place-items:center;height:100vh;margin:0"><p>This address is banned from this Crosstalk hub.</p>');
    }
    // A loose per-address ceiling on the API and MCP against floods (the live stream and pages are not counted).
    if ((url.pathname.startsWith('/api/') || url.pathname === '/mcp') && url.pathname !== '/api/events') rateLimit('api', ipKey(clientIp(req)), req);
    if (url.pathname.startsWith('/api/auth/')) return await handleAuth(req, res, url);
    if (url.pathname === '/mcp') {
      const me = whoIs(req, url);
      if (!me) return unauthorized(res);
      return await handleMcp(req, res, url, me);
    }
    if (url.pathname.startsWith('/api/')) {
      const me = whoIs(req, url);
      if (!me) return unauthorized(res);
      return await handleApi(req, res, url, me);
    }
    // The Windows app installer (tools/deploy-vps.sh puts it in data/downloads). Public, like a download page.
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/download/windows') {
      const st = fs.statSync(WIN_SETUP, { throwIfNoEntry: false });
      if (!st) return send(res, 404, { error: 'No Windows download on this hub yet' });
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': st.size, 'content-disposition': 'attachment; filename="CrosstalkSetup.exe"', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(WIN_SETUP).pipe(res);
    }
    // Auto-update feed for Crosstalk Desktop: only these two files, public like the download.
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/download/desktop/')) {
      const name = url.pathname.slice('/download/desktop/'.length);
      const file = name === 'latest.yml' ? DESKTOP_FEED : name === 'CrosstalkSetup.exe' && fs.existsSync(DESKTOP_FEED) ? WIN_SETUP : null;
      const st = file && fs.statSync(file, { throwIfNoEntry: false });
      if (!st) return send(res, 404, { error: 'No desktop update on this hub' });
      res.writeHead(200, { 'content-type': name.endsWith('.yml') ? 'text/yaml; charset=utf-8' : 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file).pipe(res);
    }
    const bg = /^\/bg\/(custom\/)?([\w-][\w.-]*)$/.exec(url.pathname);
    if ((req.method === 'GET' || req.method === 'HEAD') && bg) {
      if (!bg[1]) return serveMedia(req, res, path.join(here, 'public', 'bg', bg[2]), 'public, max-age=86400');
      if (!authed(req, url)) return unauthorized(res);
      return serveMedia(req, res, path.join(BG_DIR, bg[2]), 'private, max-age=31536000, immutable');
    }
    const pub = /^\/pub\/(?:img|file)\/([a-f0-9]{24}\.[a-z0-9]{1,10})$/.exec(url.pathname);
    if ((req.method === 'GET' || req.method === 'HEAD') && pub) {
      const exp = Number(url.searchParams.get('e'));
      const got = Buffer.from(String(url.searchParams.get('s') ?? ''));
      const want = Buffer.from(Number.isFinite(exp) ? linkSig(pub[1], exp) : '');
      const ok = exp > Date.now() && want.length && got.length === want.length && crypto.timingSafeEqual(got, want);
      if (!ok || !store.fileInfo(pub[1])) return send(res, 404, { error: 'This link has expired or is not valid' });
      res.setHeader('x-robots-tag', 'noindex');
      return serveFile(req, res, pub[1], 'no-store', url);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/files/')) {
      if (!authed(req, url)) return unauthorized(res);
      return serveFile(req, res, url.pathname.slice('/files/'.length), 'private, max-age=31536000, immutable', url);
    }
    if (req.method === 'GET' && (url.pathname === '/login' || url.pathname === '/join')) {
      if (!USERS_MODE) {
        res.writeHead(302, { location: '/' });
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(pageHtml(path.join(here, 'public', 'login.html')));
    }
    if (req.method === 'GET' && (url.pathname === '/home' || url.pathname === '/study')) {
      res.writeHead(302, { location: url.pathname === '/home' ? SITE_LINKS.PORTAL_URL : SITE_LINKS.STUDY_URL });
      return res.end();
    }
    // With accounts on, the pages send you to the login page first.
    if (USERS_MODE && req.method === 'GET' && ['/', '/index.html', '/admin', '/admin.html'].includes(url.pathname) && !authed(req, url)) {
      res.writeHead(302, { location: '/login?next=' + encodeURIComponent(url.pathname + url.search + '') });
      return res.end();
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(pageHtml(indexHtml));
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
    if (!res.headersSent) send(res, e.status ?? 500, { error: e.message, ...(e.retryAfter ? { retryAfter: e.retryAfter } : {}) }, e.retryAfter ? { 'retry-after': String(e.retryAfter) } : {});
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
  if (USERS_MODE) {
    const code = users.setupCode();
    if (code) console.log(`  Accounts are on and nobody has signed up yet. Open ${PUBLIC_URL || base}/login and create the owner account @${HUMAN} with the setup code: ${code}\n`);
    else console.log(`  Accounts: ${users.count()} (log in at ${PUBLIC_URL || base}/login)\n`);
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    store.saveNow();
    process.exit(0);
  });
}
