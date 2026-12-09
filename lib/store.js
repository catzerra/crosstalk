import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

// ---------- images ----------

export const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const EXT_MIME = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// Profile media slots: avatar (square picture), banner (the strip on top), backdrop (fills the whole card),
// song (plays while someone has the profile open), songCover (its album cover, the label on the spinning CD).
// Banner and background can be videos (they loop, muted).
export const PROFILE_IMAGES = ['avatar', 'banner', 'backdrop', 'song', 'songCover'];
export const PROFILE_MEDIA_BYTES = 60 * 1024 * 1024;
// A profile-picture video shows next to every message, so it is kept smaller.
export const AVATAR_VIDEO_BYTES = 20 * 1024 * 1024;
const PIC_EXTS = ['png', 'jpg', 'gif', 'webp'];
export const VIDEO_EXTS = ['mp4', 'm4v', 'webm', 'mov'];
export const AUDIO_EXTS = ['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac'];
export const PROFILE_SLOT_EXTS = { avatar: [...PIC_EXTS, ...VIDEO_EXTS], banner: [...PIC_EXTS, ...VIDEO_EXTS], backdrop: [...PIC_EXTS, ...VIDEO_EXTS], song: [...AUDIO_EXTS, ...VIDEO_EXTS], songCover: PIC_EXTS };
// Name style: the font your name shows in above your messages (a key; the page maps it to a web-safe font stack,
// nothing is loaded from elsewhere) and its colour (#rrggbb). Empty = the default look.
export const NAME_FONTS = ['serif', 'mono', 'rounded', 'hand', 'script', 'slab', 'impact', 'narrow'];
// What others see under the chat while you type: "@you <typingText>…" (plain text, replaces "is typing").
export const TYPING_TEXT_MAX = 40;
export function cleanTypingText(v) {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, TYPING_TEXT_MAX).trim();
}
// Linked accounts shown on a profile (Connections). value = a handle or an http(s) link.
export const CONNECTION_KINDS = ['website', 'youtube', 'twitch', 'spotify', 'soundcloud', 'github', 'x', 'bluesky', 'instagram', 'tiktok', 'reddit', 'steam', 'roblox', 'discord'];
export function cleanConnections(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const c of list) {
    const kind = CONNECTION_KINDS.includes(c?.kind) ? c.kind : null;
    let value = String(c?.value ?? '').replace(/[\r\n\t<>"]+/g, '').trim().slice(0, 200);
    if (!kind || !value) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^https?:\/\//i.test(value)) continue; // links must be http(s)
    if (!/^https?:\/\//i.test(value)) value = value.replace(/^@+/, '').slice(0, 80);
    if (value && !out.some((x) => x.kind === kind && x.value === value)) out.push({ kind, value });
    if (out.length >= 12) break;
  }
  return out;
}

// ---------- files (any type: notes, video, 3D models, ...) ----------

// What a stored file is served as. Anything not listed is application/octet-stream (always a download).
export const FILE_MIME = {
  png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
  pdf: 'application/pdf', zip: 'application/zip', '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar',
  glb: 'model/gltf-binary', gltf: 'model/gltf+json', obj: 'model/obj', fbx: 'application/octet-stream', blend: 'application/x-blender',
  md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', json: 'application/json', csv: 'text/csv',
};
// Files a bot can read as text (shown to it inline). Served to browsers as text/plain, never as a page.
export const TEXT_EXT = new Set(('md markdown txt text log csv tsv json jsonc json5 yaml yml toml ini cfg conf env xml html htm css scss svg ' +
  'js mjs cjs ts tsx jsx lua luau py rb go rs java kt cs c h cpp hpp cc sh bash ps1 bat cmd sql graphql gql ' +
  'gltf obj mtl rbxmx rbxlx glsl hlsl shader vert frag tex rst org srt vtt diff patch').split(' '));
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
// Room context (the side panel's Context tab): text every AI in the room gets, plus a few pinned files.
export const CONTEXT_MAX = 12000;
export const CONTEXT_FILES = 12;
const FILE_ID = /^[a-f0-9]{24}\.[a-z0-9]{1,10}$/;
export const fileExt = (name) => /\.([a-z0-9]{1,10})$/i.exec(String(name ?? ''))?.[1].toLowerCase() ?? '';
export const fileMime = (ext) => FILE_MIME[ext] ?? (TEXT_EXT.has(ext) ? 'text/plain' : 'application/octet-stream');
export const isTextFile = (a) => TEXT_EXT.has(fileExt(a?.id)) || TEXT_EXT.has(fileExt(a?.name)) || /^text\//.test(a?.mime ?? '');
export const isImage = (a) => /^image\/(png|jpeg|gif|webp)$/.test(a?.mime ?? '') && /\.(png|jpg|gif|webp)$/.test(a?.id ?? '');
const cleanFileName = (name) => String(name ?? '').replace(/[\\/:*?"<>|\r\n\t]+/g, '_').trim().slice(0, 120);

// A GIF / sticker / clip / meme picked from KLIPY. Only KLIPY's own https links are kept: KLIPY's rules
// say media loads straight from their CDN (never copied to our server), so a message holds links, not files.
const KLIPY_URL = /^https:\/\/([a-z0-9-]+\.)*klipy\.com\/[^\s"'<>\\]*$/i;
export const GIF_KINDS = ['gif', 'sticker', 'clip', 'meme'];
export function cleanGif(g) {
  if (!g || typeof g !== 'object') return null;
  const url = (u) => (typeof u === 'string' && u.length <= 800 && KLIPY_URL.test(u) ? u : '');
  const dim = (n) => Math.min(Math.max(Math.round(Number(n) || 0), 0), 4096);
  const out = {
    provider: 'klipy',
    kind: GIF_KINDS.includes(g.kind) ? g.kind : 'gif',
    id: String(g.id ?? '').slice(0, 80),
    title: String(g.title ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200),
    url: url(g.url), // picture (gif / webp / jpg)
    mp4: url(g.mp4), // video (clips; also a lighter copy of gifs)
    still: url(g.still), // first frame, for poster / reduced motion
    w: dim(g.w),
    h: dim(g.h),
  };
  return out.url || out.mp4 ? out : null;
}
// How a GIF reads to agents and bots (they only see text).
export const gifText = (m) => (m?.gif ? ` [${m.gif.kind}${m.gif.title ? ': ' + m.gif.title : ''} (KLIPY)]` : '');

export function sniffImage(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 6 && buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// ---------- names, rooms, mentions ----------

export function cleanName(value) {
  const n = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^[@#]+/, '')
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 40);
  return /^[a-z0-9][a-z0-9_.-]*$/.test(n) ? n : '';
}

export const dmRoom = (a, b) => 'dm:' + [a, b].sort().join('+');
export const dmParties = (room) => (room.startsWith('dm:') ? room.slice(3).split('+') : null);

export function normRoom(value) {
  if (!value) return '';
  const s = String(value).trim();
  if (s.startsWith('dm:')) {
    const p = s.slice(3).split('+').map(cleanName);
    return p.length === 2 && p.every(Boolean) && p[0] !== p[1] ? dmRoom(p[0], p[1]) : '';
  }
  return cleanName(s);
}

const MENTION = /(^|[^\w@])@([a-z0-9][\w.-]{0,39})/gi;
export function parseMentions(text) {
  const out = new Set();
  for (const m of String(text).matchAll(MENTION)) {
    const n = cleanName(m[2]);
    if (n) out.add(n);
  }
  return [...out];
}

const ONLINE_MS = 2 * 60 * 1000;

// ---------- store ----------
// Messages live in data/messages.jsonl (append-only); rooms, read cursors,
// MCP sessions and known agents live in data/state.json.

const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export class Store extends EventEmitter {
  constructor(dir) {
    super();
    this.setMaxListeners(0);
    fs.mkdirSync(dir, { recursive: true });
    this.logFile = path.join(dir, 'messages.jsonl');
    this.stateFile = path.join(dir, 'state.json');
    this.filesDir = path.join(dir, 'files');
    fs.mkdirSync(this.filesDir, { recursive: true });
    this.messages = [];
    this.roomStats = new Map();
    this.agentRooms = new Map(); // agent -> rooms it has spoken in
    this.agents = new Map();
    this.state = { rooms: {}, cursors: {}, sessions: {}, agents: {}, notes: [], tasks: [], taskSeq: 0, usage: {}, profiles: {}, channels: {} };
    this.#load();
    this.ensureRoom('general', 'Everyone: humans and AI agents');
  }

  #load() {
    if (fs.existsSync(this.stateFile)) {
      try {
        Object.assign(this.state, JSON.parse(fs.readFileSync(this.stateFile, 'utf8')));
        this.state.notes ??= [];
        this.state.tasks ??= [];
        this.state.usage ??= {};
        this.state.profiles ??= {};
        this.state.channels ??= {};
        this.state.summaries ??= {};
        this.state.contexts ??= {};
        this.state.taskSeq ??= this.state.tasks.reduce((n, t) => Math.max(n, Number(String(t.id).slice(1)) || 0), 0);
      } catch (e) {
        console.error('[store] state.json is unreadable, starting with empty state:', e.message);
      }
    }
    if (fs.existsSync(this.logFile)) {
      for (const line of fs.readFileSync(this.logFile, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const m = JSON.parse(line);
          this.messages.push(m);
          this.#stat(m);
        } catch {
          /* torn line from a crash: skip it */
        }
      }
    }
    this.nextId = (this.messages.at(-1)?.id ?? 0) + 1;
    for (const [name, a] of Object.entries(this.state.agents)) {
      if (a.kind === 'bot') continue; // bots re-register from the config on start
      this.agents.set(name, {
        name,
        kind: a.kind ?? 'mcp',
        description: a.description ?? '',
        client: a.client ?? '',
        chat: a.chat ?? '',
        workspace: a.workspace ?? '',
        status: '',
        lastSeen: a.lastSeen ?? 0,
        waiting: 0,
      });
    }
  }

  #stat(m) {
    if (m.kind === 'chat' || m.kind === 'notice') {
      let rooms = this.agentRooms.get(m.from);
      if (!rooms) this.agentRooms.set(m.from, (rooms = new Set()));
      rooms.add(m.room);
    }
    const s = this.roomStats.get(m.room) ?? { count: 0, lastId: 0, lastTs: 0 };
    s.count++;
    s.lastId = m.id;
    s.lastTs = m.ts;
    this.roomStats.set(m.room, s);
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), 250);
  }

  saveNow() {
    clearTimeout(this.saveTimer);
    const json = JSON.stringify(this.state, null, 1);
    const tmp = this.stateFile + '.tmp';
    try {
      fs.writeFileSync(tmp, json);
      fs.renameSync(tmp, this.stateFile);
    } catch {
      fs.writeFileSync(this.stateFile, json); // e.g. Windows file lock on rename
    }
  }

  // ---------- agents ----------

  touchAgent(name, info = {}) {
    let a = this.agents.get(name);
    const isNew = !a;
    if (!a) {
      a = { name, kind: 'mcp', description: '', client: '', chat: '', workspace: '', status: '', lastSeen: 0, waiting: 0 };
      this.agents.set(name, a);
    }
    const wasOnline = this.isOnline(a);
    let changed = false;
    for (const [k, v] of Object.entries(info)) {
      if (v !== undefined && a[k] !== v) {
        a[k] = v;
        changed = true;
      }
    }
    a.lastSeen = Date.now();
    if (a.kind !== 'bot') {
      this.state.agents[name] = { kind: a.kind, description: a.description, client: a.client, chat: a.chat, workspace: a.workspace, lastSeen: a.lastSeen };
      this.save();
    }
    if (isNew || changed || !wasOnline) this.emit('agents');
    return a;
  }

  // ---------- usage ----------
  // Per agent, per local day and all-time: messages posted, model calls, tokens in/out, cost (USD, when the
  // provider reports it), errors. API bots are counted by the hub; MCP agents can add theirs with report_usage.
  addUsage(name, u = {}) {
    if (!name || name === 'system') return;
    // ioIn/ioOut: estimated tokens an MCP agent read from / wrote to Crosstalk (lib/mcp.js), for agents that don't
    // report their own usage; kept apart from the exact input/output numbers.
    const blank = () => ({ msgs: 0, calls: 0, input: 0, output: 0, cost: 0, errors: 0, ioIn: 0, ioOut: 0 });
    const day = localDay();
    const rec = (this.state.usage[name] ??= { day, today: blank(), total: blank() });
    if (rec.day !== day) {
      rec.day = day;
      rec.today = blank();
    }
    for (const k of ['msgs', 'calls', 'input', 'output', 'cost', 'errors', 'ioIn', 'ioOut']) {
      const v = Number(u[k]) || 0;
      if (v > 0) {
        rec.today[k] = (rec.today[k] || 0) + v;
        rec.total[k] = (rec.total[k] || 0) + v;
      }
    }
    if (u.calls) rec.last = { at: Date.now(), input: Number(u.input) || 0, output: Number(u.output) || 0, ms: Number(u.ms) || 0, model: u.model || '', est: Boolean(u.est) };
    if (u.limitPct !== undefined && u.limitPct !== null && u.limitPct !== '') {
      rec.limit = { pct: Math.max(0, Math.min(100, Number(u.limitPct) || 0)), note: String(u.note ?? '').slice(0, 120), at: Date.now() };
    }
    if (u.est) rec.est = true;
    rec.at = Date.now();
    this.save();
    clearTimeout(this.usageTimer);
    this.usageTimer = setTimeout(() => this.emit('usage'), 800);
  }

  usageOf(name) {
    const rec = this.state.usage[name];
    if (!rec) return null;
    const today = rec.day === localDay() ? rec.today : { msgs: 0, calls: 0, input: 0, output: 0, cost: 0, errors: 0, ioIn: 0, ioOut: 0 };
    // No exact token numbers today but Crosstalk traffic was counted: the shown tokens are that estimate.
    const ioOnly = !(today.input || today.output) && Boolean(today.ioIn || today.ioOut);
    return { today, total: rec.total, last: rec.last ?? null, limit: rec.limit ?? null, est: Boolean(rec.est) || ioOnly, ioOnly };
  }

  isOnline(a) {
    if (a.kind === 'bot') return a.status === 'ready';
    return a.waiting > 0 || Date.now() - a.lastSeen < ONLINE_MS;
  }

  listAgents() {
    return [...this.agents.values()]
      .map((a) => ({
        name: a.name,
        kind: a.kind,
        description: a.description,
        client: a.client,
        chat: a.chat,
        workspace: a.workspace,
        rooms: [...(this.agentRooms.get(a.name) ?? [])],
        status: a.status,
        lastSeen: a.lastSeen,
        listening: a.waiting > 0,
        online: this.isOnline(a),
        usage: this.usageOf(a.name),
      }))
      .sort((x, y) => Number(y.online) - Number(x.online) || x.name.localeCompare(y.name));
  }

  // ---------- rooms ----------

  // owner: who made the room (they manage who may join it when it's private).
  ensureRoom(name, topic, owner) {
    if (name.startsWith('dm:')) return;
    const r = this.state.rooms[name];
    if (!r) {
      this.state.rooms[name] = { topic: topic ?? '', created: Date.now(), ...(owner ? { owner } : {}) };
      this.save();
      this.emit('rooms');
    } else if (topic !== undefined && topic !== r.topic) {
      r.topic = topic;
      this.save();
      this.emit('rooms');
    }
  }

  #statOf(name) {
    const s = this.roomStats.get(name);
    return { count: s?.count ?? 0, lastId: s?.lastId ?? 0, lastTs: s?.lastTs ?? 0 };
  }

  // The pinned room summary, if the room was compacted (lib/compact.js).
  #summaryInfo(name) {
    const s = this.state.summaries?.[name];
    const c = this.state.contexts?.[name];
    return {
      ...(s ? { summary: { id: s.id, upTo: s.upTo, from: s.from, count: s.count, ts: s.ts } } : {}),
      ...(c ? { context: { chars: c.text.length, files: c.files.length, by: c.by, ts: c.ts } } : {}),
    };
  }

  // Open floor: every agent reads the room and joins in without being @mentioned.
  isOpen(name) {
    return Boolean(this.state.rooms[name]?.open);
  }

  setOpen(name, open) {
    if (name.startsWith('dm:')) throw new Error('Direct messages are always open between their two parties');
    this.ensureRoom(name);
    this.state.rooms[name].open = Boolean(open);
    this.save();
    this.emit('rooms');
  }

  // ---------- private rooms: only the owner and the people (or agents) they allow ----------

  // Set by the hub: (agent name) => the person who owns that agent, or null. A person's own agents may
  // go where that person may go.
  ownerOf = null;

  // A room is private when it is, or when its channel is (a shared channel's rooms are only for its list).
  isPrivate(name) {
    const r = this.state.rooms[name];
    return Boolean(r?.private || (r?.channel && this.state.channels[r.channel]?.private));
  }

  #onList(x, name) {
    const ok = (n) => Boolean(n) && (n === x.owner || (x.members ?? []).includes(n));
    return ok(name) || ok(this.ownerOf?.(name));
  }

  // May `name` see channel `id`? Only private (shared) channels have a list.
  channelAccess(id, name) {
    const c = this.state.channels[id];
    return !c?.private || !name || this.#onList(c, name);
  }

  // May `name` see room `room`? DMs are handled by canSee; this is about private rooms and channels.
  roomAccess(room, name) {
    const r = this.state.rooms[room];
    if (!r || !name) return true;
    if (r.channel && !this.channelAccess(r.channel, name)) return false;
    return !r.private || this.#onList(r, name);
  }

  // Shares a channel with chosen people and agents only (private: true), or opens it to everyone again.
  setChannelAccess(id, { private: priv, members, owner } = {}) {
    const c = this.state.channels[id];
    if (!c) throw new Error('No such channel');
    if (!c.owner && owner) c.owner = owner;
    if (priv !== undefined) c.private = Boolean(priv);
    if (members !== undefined) {
      const list = (Array.isArray(members) ? members : String(members).split(/[\s,]+/)).map(cleanName).filter((n) => n && n !== c.owner);
      c.members = [...new Set(list)].slice(0, 200);
    }
    if (!c.private) delete c.private;
    this.save();
    this.emit('rooms');
    return { private: Boolean(c.private), owner: c.owner ?? null, members: c.members ?? [] };
  }

  leaveChannel(id, who) {
    const c = this.state.channels[id];
    if (!c?.private) throw new Error('Only shared channels have a member list');
    if (c.owner === who) throw new Error('You own this channel: delete it instead');
    if (!(c.members ?? []).includes(who)) throw new Error("You are not on this channel's list");
    c.members = c.members.filter((n) => n !== who);
    this.save();
    this.emit('rooms');
  }

  // private: true/false; members: who besides the owner may join (people and agents). owner: given when the
  // room has none yet (whoever makes it private takes it over).
  setRoomAccess(name, { private: priv, members, owner } = {}) {
    if (name.startsWith('dm:')) throw new Error('Direct messages are already private');
    if (name === 'general') throw new Error('#general is for everyone and cannot be private');
    this.ensureRoom(name);
    const r = this.state.rooms[name];
    if (!r.owner && owner) r.owner = owner;
    if (priv !== undefined) r.private = Boolean(priv);
    if (members !== undefined) {
      const list = (Array.isArray(members) ? members : String(members).split(/[\s,]+/)).map(cleanName).filter((n) => n && n !== r.owner);
      r.members = [...new Set(list)].slice(0, 200);
    }
    if (!r.private) delete r.private;
    this.save();
    this.emit('rooms');
    return { private: Boolean(r.private), owner: r.owner ?? null, members: r.members ?? [] };
  }

  // Someone allowed into a private room takes themself off its list.
  leaveRoom(name, who) {
    const r = this.state.rooms[name];
    if (!r?.private) throw new Error('Only private rooms have a member list');
    if (r.owner === who) throw new Error('You own this room: delete it, or give it to someone else first');
    if (!(r.members ?? []).includes(who)) throw new Error("You are not on this room's list");
    r.members = r.members.filter((n) => n !== who);
    this.save();
    this.emit('rooms');
  }

  // Hands a room to someone else (they then manage its list).
  setRoomOwner(name, owner) {
    const r = this.state.rooms[name];
    if (!r) throw new Error('No such room');
    const n = cleanName(owner);
    if (!n) throw new Error('Bad name');
    const prev = r.owner;
    r.owner = n;
    if (r.members) r.members = [...new Set([...r.members.filter((x) => x !== n), ...(prev ? [prev] : [])])];
    this.save();
    this.emit('rooms');
  }

  // ---------- channels: named groups of rooms (subrooms) in the sidebar ----------

  listChannels() {
    return Object.entries(this.state.channels)
      .map(([id, c]) => ({ id, name: c.name, order: c.order ?? 0, owner: c.owner ?? null, private: Boolean(c.private), members: c.private ? [...(c.members ?? [])] : [] }))
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  }

  createChannel(name, owner = null) {
    const label = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!label) throw new Error('Give the channel a name');
    if (this.listChannels().some((c) => c.name.toLowerCase() === label.toLowerCase())) throw new Error(`There is already a channel called ${label}`);
    let id = cleanName(label.toLowerCase().replace(/\s+/g, '-')) || 'channel';
    for (let i = 2; this.state.channels[id]; i++) id = `${id.replace(/-\d+$/, '')}-${i}`;
    const order = Math.max(0, ...this.listChannels().map((c) => c.order + 1));
    this.state.channels[id] = { name: label, order, created: Date.now(), ...(owner ? { owner } : {}) };
    this.save();
    this.emit('rooms');
    return { id, name: label };
  }

  renameChannel(id, name) {
    const c = this.state.channels[id];
    if (!c) throw new Error('No such channel');
    const label = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!label) throw new Error('Give the channel a name');
    c.name = label;
    this.save();
    this.emit('rooms');
  }

  // Moves a channel up (-1) or down (+1) in the sidebar.
  moveChannel(id, dir) {
    const list = this.listChannels();
    const i = list.findIndex((c) => c.id === id);
    const j = i + (dir < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    list.forEach((c, k) => (this.state.channels[c.id].order = k));
    this.save();
    this.emit('rooms');
  }

  // Deleting a channel keeps its rooms; they move out of it.
  deleteChannel(id) {
    if (!this.state.channels[id]) throw new Error('No such channel');
    delete this.state.channels[id];
    for (const r of Object.values(this.state.rooms)) if (r.channel === id) delete r.channel;
    this.save();
    this.emit('rooms');
  }

  setRoomChannel(name, id) {
    if (name.startsWith('dm:')) throw new Error('Direct messages are not in channels');
    if (id && !this.state.channels[id]) throw new Error('No such channel');
    this.ensureRoom(name);
    if (id) this.state.rooms[name].channel = id;
    else delete this.state.rooms[name].channel;
    this.save();
    this.emit('rooms');
  }

  listRooms() {
    const out = Object.entries(this.state.rooms).map(([name, r]) => ({ name, topic: r.topic, open: Boolean(r.open), dm: false, channel: r.channel && this.state.channels[r.channel] ? r.channel : null, owner: r.owner ?? null, private: Boolean(r.private), members: r.private ? [...(r.members ?? [])] : [], ...this.#statOf(name), ...this.#summaryInfo(name) }));
    for (const name of this.roomStats.keys()) {
      if (name.startsWith('dm:')) out.push({ name, topic: '', dm: true, parties: dmParties(name), ...this.#statOf(name), ...this.#summaryInfo(name) });
    }
    return out;
  }

  // ---------- images ----------

  saveImage(buffer, name = 'image') {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('empty image');
    if (buffer.length > MAX_IMAGE_BYTES) throw new Error('image is larger than 10 MB');
    const mime = sniffImage(buffer);
    if (!mime) throw new Error('not a PNG, JPEG, GIF or WebP image');
    const id = `${crypto.randomBytes(12).toString('hex')}.${IMAGE_EXT[mime]}`;
    fs.writeFileSync(path.join(this.filesDir, id), buffer);
    const clean = String(name ?? '').replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().slice(0, 120);
    return { id, name: clean || id, mime, size: buffer.length };
  }

  // Stores an image under a known id (a shared room copies the other PC's images with their ids).
  saveImageAs(id, buffer) {
    if (!/^[a-f0-9]{24}\.(png|jpg|gif|webp)$/.test(String(id))) throw new Error('bad image id');
    if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_IMAGE_BYTES) throw new Error('bad image');
    const mime = sniffImage(buffer);
    if (!mime || IMAGE_EXT[mime] !== id.split('.').pop()) throw new Error('not the image type its name says');
    fs.writeFileSync(path.join(this.filesDir, id), buffer);
  }

  // Any file (a note, a video, a .glb ...). A real picture under 10 MB is stored as an image, so bots see it.
  saveFile(buffer, name = 'file') {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('empty file');
    if (buffer.length > MAX_FILE_BYTES) throw new Error(`file is larger than ${MAX_FILE_BYTES / 1048576} MB`);
    const mime = sniffImage(buffer);
    if (mime && buffer.length <= MAX_IMAGE_BYTES) return this.saveImage(buffer, name);
    let ext = fileExt(name) || 'bin';
    if (['png', 'jpg', 'gif', 'webp'].includes(ext) && !mime) ext = 'bin'; // only real pictures get a picture's name
    const id = `${crypto.randomBytes(12).toString('hex')}.${ext}`;
    fs.writeFileSync(path.join(this.filesDir, id), buffer);
    return { id, name: cleanFileName(name) || id, mime: mime ?? fileMime(ext), size: buffer.length };
  }

  // Stores a file under a known id (a shared room copies the other PC's files with their ids).
  saveFileAs(id, buffer) {
    if (/\.(png|jpg|gif|webp)$/.test(String(id)) && buffer?.length <= MAX_IMAGE_BYTES) return this.saveImageAs(id, buffer);
    if (!FILE_ID.test(String(id))) throw new Error('bad file id');
    if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_FILE_BYTES) throw new Error('bad file');
    fs.writeFileSync(path.join(this.filesDir, id), buffer);
  }

  filePath(id) {
    if (!FILE_ID.test(String(id))) return null;
    const file = path.join(this.filesDir, id);
    return fs.existsSync(file) ? file : null;
  }

  // { file, size, mime } of a stored file, or null.
  fileInfo(id) {
    const file = this.filePath(id);
    if (!file) return null;
    const st = fs.statSync(file);
    return st.isFile() ? { file, size: st.size, mime: fileMime(fileExt(id)) } : null;
  }

  // An attachment record for a file someone uploaded earlier (POST /api/upload), or null.
  attachment(id, name) {
    const f = this.fileInfo(id);
    return f ? { id, name: cleanFileName(name) || id, mime: f.mime, size: f.size } : null;
  }

  readFile(id) {
    const f = this.fileInfo(id);
    return f ? { ...f, buffer: fs.readFileSync(f.file) } : null;
  }

  imagePath(id) {
    if (!/^[a-f0-9]{24}\.(png|jpg|gif|webp)$/.test(String(id))) return null;
    const file = path.join(this.filesDir, id);
    return fs.existsSync(file) ? file : null;
  }

  readImage(id) {
    const file = this.imagePath(id);
    return file ? { file, buffer: fs.readFileSync(file), mime: EXT_MIME[id.split('.').pop()] } : null;
  }

  // ---------- profiles ----------
  // Per name (you, and any agent or bot): display name, about, banner colour, picture and banner
  // (image ids in data/files; GIFs stay animated).

  profileOf(name) {
    return this.state.profiles[name] ?? null;
  }

  // A stored file that may sit in a profile slot (a picture; a video for banner/background; audio or video for the song).
  profileMediaOk(slot, id) {
    return Boolean(PROFILE_SLOT_EXTS[slot]?.includes(fileExt(id)) && this.filePath(id));
  }

  // A profile song, banner or background video (any size up to PROFILE_MEDIA_BYTES). Pictures go through saveImage.
  saveProfileMedia(slot, buffer, ext) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('empty file');
    if (buffer.length > PROFILE_MEDIA_BYTES) throw new Error(`that file is over ${PROFILE_MEDIA_BYTES / 1048576} MB`);
    if (!PROFILE_SLOT_EXTS[slot]?.includes(ext) || PIC_EXTS.includes(ext)) throw new Error('not a file that slot takes');
    const id = `${crypto.randomBytes(12).toString('hex')}.${ext}`;
    fs.writeFileSync(path.join(this.filesDir, id), buffer);
    return { id, mime: fileMime(ext), size: buffer.length };
  }

  setProfile(name, patch = {}) {
    const p = { ...(this.state.profiles[name] ?? {}) };
    if (patch.display !== undefined) p.display = String(patch.display ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40);
    if (patch.about !== undefined) p.about = String(patch.about ?? '').trim().slice(0, 300);
    if (patch.color !== undefined) p.color = /^#[0-9a-f]{6}$/i.test(String(patch.color)) ? String(patch.color).toLowerCase() : '';
    if (patch.songTitle !== undefined) p.songTitle = String(patch.songTitle ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
    for (const k of ['songArtist', 'songAlbum']) if (patch[k] !== undefined) p[k] = String(patch[k] ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
    if (patch.connections !== undefined) p.connections = cleanConnections(patch.connections);
    if (patch.nameFont !== undefined) p.nameFont = NAME_FONTS.includes(patch.nameFont) ? patch.nameFont : '';
    if (patch.nameColor !== undefined) p.nameColor = /^#[0-9a-f]{6}$/i.test(String(patch.nameColor)) ? String(patch.nameColor).toLowerCase() : '';
    if (patch.typingText !== undefined) p.typingText = cleanTypingText(patch.typingText);
    // How strongly the background picture shows (5-100 %); 100 is the default, so it isn't stored.
    if (patch.backdropOpacity !== undefined) { const n = Math.round(Number(patch.backdropOpacity)); p.backdropOpacity = n >= 5 && n < 100 ? n : ''; }
    if (patch.song === '' || (patch.song && patch.song !== p.song && patch.songCover === undefined)) patch = { ...patch, songCover: '' }; // a new song drops the old album cover
    // backdrop = the picture or video that fills the whole profile card, behind the name and about
    for (const slot of PROFILE_IMAGES) {
      if (patch[slot] === undefined) continue;
      const old = p[slot];
      p[slot] = patch[slot] && this.profileMediaOk(slot, patch[slot]) ? patch[slot] : '';
      const inUse = (x) => PROFILE_IMAGES.some((s) => x[s] === old);
      if (old && old !== p[slot] && !inUse(p) && !Object.values(this.state.profiles).some((x) => x !== this.state.profiles[name] && inUse(x))) {
        const f = this.filePath(old);
        if (f) fs.rmSync(f, { force: true });
      }
    }
    if (!p.song) for (const k of ['songTitle', 'songArtist', 'songAlbum']) delete p[k];
    if (!p.backdrop) delete p.backdropOpacity;
    for (const k of Object.keys(p)) if (!p[k] || (Array.isArray(p[k]) && !p[k].length)) delete p[k];
    if (Object.keys(p).length) {
      p.updated = Date.now();
      this.state.profiles[name] = p;
    } else delete this.state.profiles[name];
    this.save();
    this.emit('profiles');
    return this.state.profiles[name] ?? {};
  }

  renameProfile(from, to) {
    if (!this.state.profiles[from] || from === to) return;
    this.state.profiles[to] = { ...this.state.profiles[from], ...(this.state.profiles[to] ?? {}) };
    delete this.state.profiles[from];
    this.saveNow();
  }

  // ---------- playbook notes ----------

  listNotes() {
    return [...this.state.notes].sort((a, b) => b.updated - a.updated);
  }

  getNote(id) {
    return this.state.notes.find((n) => n.id === id) ?? null;
  }

  saveNote({ id, title, text, tags, author, room }) {
    const now = Date.now();
    const fix = {
      title: title !== undefined ? String(title).trim().slice(0, 140) : undefined,
      text: text !== undefined ? String(text).trim().slice(0, 20000) : undefined,
      tags: tags !== undefined ? [...new Set((Array.isArray(tags) ? tags : String(tags).split(/[,\s]+/)).map(cleanName).filter(Boolean))].slice(0, 8) : undefined,
    };
    let note;
    if (id) {
      note = this.getNote(id);
      if (!note) throw new Error(`No note with id ${id}`);
      for (const [k, v] of Object.entries(fix)) if (v !== undefined) note[k] = v;
      note.updated = now;
    } else {
      if (!fix.title || !fix.text) throw new Error('A note needs a title and text');
      note = { id: crypto.randomBytes(4).toString('hex'), ...fix, tags: fix.tags ?? [], author, room: room ?? null, created: now, updated: now };
      this.state.notes.push(note);
    }
    this.save();
    this.emit('notes');
    return note;
  }

  // Puts a note exactly as given (a shared room's copy from another PC keeps its id and times).
  putNote(n) {
    const note = { id: n.id, title: String(n.title ?? '').slice(0, 140), text: String(n.text ?? '').slice(0, 20000), tags: Array.isArray(n.tags) ? n.tags.map(cleanName).filter(Boolean).slice(0, 8) : [], author: cleanName(n.author) || 'someone', room: n.room ?? null, created: Number(n.created) || Date.now(), updated: Number(n.updated) || Date.now() };
    if (n.via) note.via = String(n.via).slice(0, 60);
    const i = this.state.notes.findIndex((x) => x.id === note.id);
    if (i >= 0) this.state.notes[i] = note;
    else this.state.notes.push(note);
    this.save();
    this.emit('notes');
    return note;
  }

  deleteNote(id) {
    const i = this.state.notes.findIndex((n) => n.id === id);
    if (i < 0) return false;
    this.state.notes.splice(i, 1);
    this.save();
    this.emit('notes');
    return true;
  }

  searchNotes(query = '') {
    const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return this.listNotes();
    return this.listNotes()
      .map((n) => {
        const title = n.title.toLowerCase();
        const tags = n.tags.join(' ');
        const text = n.text.toLowerCase();
        const score = words.reduce((s, w) => s + (title.includes(w) ? 3 : 0) + (tags.includes(w) ? 2 : 0) + (text.includes(w) ? 1 : 0), 0);
        return { n, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.n);
  }

  // ---------- shared task board ----------
  // Tasks let a group split work: anyone creates them, agents claim one, work on it and mark it done.

  listTasks({ room = null, status = null, assignee = null } = {}) {
    const order = { doing: 0, open: 1, blocked: 2, done: 3 };
    return this.state.tasks
      .filter((t) => (!room || t.room === room) && (!status || t.status === status) && (!assignee || t.assignee === assignee))
      .sort((a, b) => order[a.status] - order[b.status] || a.created - b.created);
  }

  getTask(id) {
    const key = String(id ?? '').trim().toUpperCase().replace(/^#/, '');
    return this.state.tasks.find((t) => t.id === key) ?? null;
  }

  createTask({ title, detail = '', room = 'general', assignee = null, by, suggested = false }) {
    const t = String(title ?? '').trim().slice(0, 200);
    if (!t) throw new Error('A task needs a title');
    const now = Date.now();
    const task = {
      id: 'T' + ++this.state.taskSeq,
      title: t,
      detail: String(detail ?? '').trim().slice(0, 4000),
      room: room || 'general',
      status: assignee ? 'doing' : 'open',
      assignee: assignee ? cleanName(assignee) || null : null,
      by,
      created: now,
      updated: now,
      notes: [],
    };
    if (suggested) task.suggested = true; // from the next-task suggester (lib/suggester.js): nobody kept it yet
    this.state.tasks.push(task);
    if (this.state.tasks.length > 500) {
      const i = this.state.tasks.findIndex((x) => x.status === 'done');
      if (i >= 0) this.state.tasks.splice(i, 1);
    }
    this.save();
    this.emit('tasks', { task, action: 'created', by });
    return task;
  }

  // patch: { status, assignee, note, title, detail, suggested: false (keep a suggestion) }. claim=true refuses to take a task someone else is doing.
  updateTask(id, patch, by, { claim = false } = {}) {
    const task = this.getTask(id);
    if (!task) throw new Error(`No task ${id}`);
    if (claim && task.assignee && task.assignee !== by && task.status !== 'done' && task.status !== 'open') {
      throw new Error(`${task.id} is already taken by @${task.assignee}`);
    }
    if (patch.status !== undefined && !['open', 'doing', 'blocked', 'done'].includes(patch.status)) throw new Error('status must be open, doing, blocked or done');
    if (patch.title !== undefined) task.title = String(patch.title).trim().slice(0, 200) || task.title;
    if (patch.detail !== undefined) task.detail = String(patch.detail).trim().slice(0, 4000);
    if (patch.assignee !== undefined) task.assignee = patch.assignee ? cleanName(patch.assignee) || null : null;
    if (patch.status !== undefined) task.status = patch.status;
    if (patch.suggested === false || (task.suggested && (patch.assignee || (patch.status && patch.status !== 'open')))) delete task.suggested; // kept, started or closed: no longer a suggestion
    if (patch.note) task.notes = [...(task.notes ?? []), { by, ts: Date.now(), text: String(patch.note).slice(0, 2000) }].slice(-20);
    task.updated = Date.now();
    this.save();
    this.emit('tasks', { task, action: claim ? 'claimed' : patch.status ?? 'updated', by });
    return task;
  }

  // Puts a task from another PC (matched by its global id, gid); it gets a local T-number of its own.
  putTask(t) {
    let task = this.state.tasks.find((x) => x.gid === t.gid);
    const fields = {
      gid: t.gid,
      title: String(t.title ?? '').slice(0, 200) || 'Task',
      detail: String(t.detail ?? '').slice(0, 4000),
      room: t.room,
      status: ['open', 'doing', 'blocked', 'done'].includes(t.status) ? t.status : 'open',
      assignee: t.assignee ? cleanName(t.assignee) || null : null,
      by: cleanName(t.by) || 'someone',
      created: Number(t.created) || Date.now(),
      updated: Number(t.updated) || Date.now(),
      notes: Array.isArray(t.notes) ? t.notes.slice(-20) : [],
      via: t.via ? String(t.via).slice(0, 60) : undefined,
      suggested: t.suggested ? true : undefined,
    };
    if (task) Object.assign(task, fields);
    else this.state.tasks.push((task = { id: 'T' + ++this.state.taskSeq, ...fields }));
    this.save();
    this.emit('tasks', { task, action: 'synced', by: task.by });
    return task;
  }

  deleteTask(id) {
    const task = this.getTask(id);
    if (!task) return false;
    this.state.tasks.splice(this.state.tasks.indexOf(task), 1);
    this.save();
    this.emit('tasks', { task, action: 'deleted' });
    return true;
  }

  // ---------- GIF favourites: each person's starred KLIPY GIFs (newest first, links only) ----------

  // Uploaded GIFs can be favourites too ({ provider: 'file', id }): they point at the file on the hub,
  // and drop out of the list once that file is gone (its message deleted).
  gifFavs(name) {
    return (this.state.gifFavs?.[name] ?? []).filter((x) => x.provider !== 'file' || this.fileInfo(x.id));
  }

  setGifFav(name, gif, on) {
    const key = (x) => `${x.provider === 'file' ? 'file' : x.kind}:${x.id || x.url || x.mp4}`;
    let g;
    if (gif?.provider === 'file') {
      const id = String(gif.id ?? '');
      if (!/^[a-f0-9]{24}\.gif$/.test(id)) throw new Error('Only GIF files can be favourites');
      if (on && !this.fileInfo(id)) throw new Error('That GIF is no longer on the hub');
      const dim = (n) => Math.min(Math.max(Math.round(Number(n) || 0), 0), 4096);
      g = { provider: 'file', kind: 'gif', id, title: cleanFileName(gif.title).slice(0, 200), w: dim(gif.w), h: dim(gif.h) };
    } else g = cleanGif(gif);
    if (!g) throw new Error('That is not a KLIPY GIF');
    this.state.gifFavs ??= {};
    const list = (this.state.gifFavs[name] ?? []).filter((x) => key(x) !== key(g));
    if (on) list.unshift(g);
    this.state.gifFavs[name] = list.slice(0, 300);
    this.save();
    return this.state.gifFavs[name];
  }

  // ---------- messages ----------

  // via/gid/ts: a message copied from another PC in a shared room (via = whose hub it came from).
  post({ room, from, to = null, text, kind = 'chat', human = false, attachments = [], gif = null, via = null, gid = null, ts = null }) {
    const msg = {
      id: this.nextId++,
      ts: Number(ts) || Date.now(),
      room,
      from,
      to: to || null,
      text: String(text ?? '').slice(0, 50000),
      kind,
      human: Boolean(human),
      mentions: [],
    };
    if (attachments.length) msg.attachments = attachments;
    const g = cleanGif(gif);
    if (g) msg.gif = g;
    if (via) {
      msg.via = String(via).slice(0, 60);
      msg.gid = String(gid ?? '');
    }
    // A room summary names people without paging them.
    msg.mentions = kind === 'summary' ? [] : parseMentions(msg.text);
    this.ensureRoom(room);
    const newRoomForAgent = !this.agentRooms.get(from)?.has(room);
    this.messages.push(msg);
    this.#stat(msg);
    if ((kind === 'chat' || kind === 'notice') && !via) this.addUsage(from, { msgs: 1 });
    if (newRoomForAgent && (kind === 'chat' || kind === 'notice')) this.emit('agents');
    fs.appendFileSync(this.logFile, JSON.stringify(msg) + '\n');
    if (room.startsWith('dm:') && this.roomStats.get(room).count === 1) this.emit('rooms');
    this.emit('message', msg);
    return msg;
  }

  // Has `name` left anything behind: messages from or to it, a DM, or a place on a private room or channel?
  nameUsed(name) {
    if (!name) return false;
    const listed = (x) => Boolean(x) && (x.owner === name || (x.members ?? []).includes(name));
    if (Object.values(this.state.rooms).some(listed) || Object.values(this.state.channels).some(listed)) return true;
    return this.messages.some((m) => m.from === name || m.to === name || Boolean(dmParties(m.room)?.includes(name)));
  }

  canSee(m, viewer) {
    if (!viewer) return true;
    const p = dmParties(m.room);
    return p ? p.includes(viewer) : this.roomAccess(m.room, viewer);
  }

  // after=null: newest `limit` messages. after=id: oldest `limit` messages with id > after.
  query({ room = null, after = null, limit = 50, viewer = null, filter = null } = {}) {
    const ok = (m) => (!room || m.room === room) && this.canSee(m, viewer) && (!filter || filter(m));
    const out = [];
    if (after != null) {
      for (let i = this.#indexAfter(after); i < this.messages.length && out.length < limit; i++) {
        if (ok(this.messages[i])) out.push(this.messages[i]);
      }
      return out;
    }
    for (let i = this.messages.length - 1; i >= 0 && out.length < limit; i--) {
      if (ok(this.messages[i])) out.push(this.messages[i]);
    }
    return out.reverse();
  }

  // One message by id (null if gone or not visible to viewer).
  getMessage(id, viewer = null) {
    const i = this.#indexAfter(Number(id) - 1);
    const m = this.messages[i];
    return m && m.id === Number(id) && this.canSee(m, viewer) ? m : null;
  }

  // ---------- room summaries (lib/compact.js) ----------

  summaryOf(room) {
    return this.state.summaries?.[room] ?? null;
  }

  // Posts the pinned summary message for a room and records which messages it covers. Nothing is deleted.
  setSummary(room, { text, head, upTo, from, count, by = '', how = '' }) {
    const m = this.post({ room, from: 'crosstalk', kind: 'summary', text: `${head}\n\n${text}` });
    this.state.summaries ??= {};
    const s = (this.state.summaries[room] = { id: m.id, upTo: Number(upTo), from: Number(from), count: Number(count) || 0, by, how, ts: m.ts, text: String(text) });
    this.save();
    this.emit('rooms');
    return s;
  }

  // ---------- room context (the side panel's Context tab) ----------

  // { text, files: [{ id, name, mime, size }], by, ts } or null.
  contextOf(room) {
    return this.state.contexts?.[room] ?? null;
  }

  // Replaces a room's context. Empty text and no files clears it. Files are attachment records
  // (the server checks they were posted where the person can see them); missing ones are dropped.
  setContext(room, { text = '', files = [], by = '' } = {}) {
    this.state.contexts ??= {};
    const t = String(text ?? '').replace(/\r\n?/g, '\n').trim().slice(0, CONTEXT_MAX);
    const seen = new Set();
    const list = (Array.isArray(files) ? files : [])
      .filter((a) => a?.id && !seen.has(a.id) && seen.add(a.id) && this.filePath(a.id))
      .slice(0, CONTEXT_FILES)
      .map((a) => ({ id: String(a.id), name: String(a.name || a.id).slice(0, 120), mime: String(a.mime || ''), size: Number(a.size) || 0 }));
    if (!t && !list.length) delete this.state.contexts[room];
    else this.state.contexts[room] = { text: t, files: list, by: String(by), ts: Date.now() };
    this.save();
    this.emit('rooms');
    return this.state.contexts[room] ?? null;
  }

  #indexAfter(id) {
    let lo = 0;
    let hi = this.messages.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.messages[mid].id <= id) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  // ---------- admin ----------

  // Removes messages for which `drop(m)` is true and rewrites the log.
  // The old log is kept once as messages.backup.jsonl. Returns the removed ids.
  deleteMessages(drop) {
    const removed = this.messages.filter(drop);
    if (!removed.length) return [];
    const keep = this.messages.filter((m) => !drop(m));
    try {
      fs.copyFileSync(this.logFile, path.join(path.dirname(this.logFile), 'messages.backup.jsonl'));
    } catch {
      /* no log yet */
    }
    const tmp = this.logFile + '.tmp';
    fs.writeFileSync(tmp, keep.map((m) => JSON.stringify(m) + '\n').join(''));
    try {
      fs.renameSync(tmp, this.logFile);
    } catch {
      fs.copyFileSync(tmp, this.logFile);
      fs.rmSync(tmp, { force: true });
    }
    this.messages = keep;
    this.roomStats.clear();
    this.agentRooms.clear();
    for (const m of keep) this.#stat(m);
    const ids = removed.map((m) => m.id);
    this.emit('deleted', { ids, rooms: [...new Set(removed.map((m) => m.room))] });
    this.emit('rooms');
    this.emit('agents');
    return ids;
  }

  deleteRoom(name) {
    if (name === 'general') throw new Error('#general cannot be deleted (you can clear it)');
    const ids = this.deleteMessages((m) => m.room === name);
    const existed = Boolean(this.state.rooms[name]);
    delete this.state.rooms[name];
    if (this.state.contexts) delete this.state.contexts[name];
    for (const c of Object.values(this.state.cursors)) delete c.rooms[name];
    this.save();
    this.emit('rooms');
    return { existed, messages: ids.length };
  }

  // force: a person's own bot (hubs with accounts) that they removed.
  forgetAgent(name, { force = false } = {}) {
    const a = this.agents.get(name);
    if (!a) return false;
    if ((a.kind === 'bot' || a.kind === 'human') && !force) throw new Error(`@${name} is a ${a.kind}; change agents.json / .env instead`);
    this.agents.delete(name);
    delete this.state.agents[name];
    delete this.state.cursors[name];
    for (const [sid, n] of Object.entries(this.state.sessions)) if (n === name) delete this.state.sessions[sid];
    this.save();
    this.emit('agents');
    return true;
  }

  // Marks everything as read (or everything as unread with `toStart`).
  resetCursor(name, toStart = false) {
    this.state.cursors[name] = { base: toStart ? 0 : this.nextId - 1, rooms: {} };
    this.save();
  }

  stats() {
    const dir = path.dirname(this.logFile);
    const size = (f) => {
      try {
        return fs.statSync(f).size;
      } catch {
        return 0;
      }
    };
    let images = 0;
    let imageBytes = 0;
    for (const f of fs.readdirSync(this.filesDir)) {
      images++;
      imageBytes += size(path.join(this.filesDir, f));
    }
    return {
      dataDir: dir,
      messages: this.messages.length,
      logBytes: size(this.logFile),
      stateBytes: size(this.stateFile),
      images,
      imageBytes,
      rooms: Object.keys(this.state.rooms).length,
      dms: [...this.roomStats.keys()].filter((r) => r.startsWith('dm:')).length,
      notes: this.state.notes.length,
      agents: this.agents.size,
      firstTs: this.messages[0]?.ts ?? null,
      lastTs: this.messages.at(-1)?.ts ?? null,
    };
  }

  // Copies messages, state and images into data/backups/<stamp>/.
  backup() {
    const dir = path.dirname(this.logFile);
    this.saveNow();
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').replace(/\..+$/, '');
    const dest = path.join(dir, 'backups', stamp);
    fs.mkdirSync(dest, { recursive: true });
    for (const f of [this.logFile, this.stateFile]) if (fs.existsSync(f)) fs.copyFileSync(f, path.join(dest, path.basename(f)));
    fs.cpSync(this.filesDir, path.join(dest, 'files'), { recursive: true });
    return dest;
  }

  // ---------- per-agent read cursors (one per room) ----------

  cursorOf(agent) {
    let c = this.state.cursors[agent];
    if (!c) {
      // A brand-new agent starts with the last 15 messages as unread backlog.
      c = this.state.cursors[agent] = { base: Math.max(0, this.nextId - 1 - 15), rooms: {} };
      this.save();
    }
    return c;
  }

  isUnread(agent, m) {
    const c = this.cursorOf(agent);
    return m.id > (c.rooms[m.room] ?? c.base);
  }

  unread(agent, { room = null, limit = 50, filter = null } = {}) {
    const c = this.cursorOf(agent);
    const min = Math.min(c.base, ...Object.values(c.rooms));
    return this.query({
      room,
      after: min,
      limit,
      viewer: agent,
      filter: (m) => m.from !== agent && this.isUnread(agent, m) && (!filter || filter(m)),
    });
  }

  markRead(agent, msgs) {
    if (!msgs.length) return;
    const c = this.cursorOf(agent);
    for (const m of msgs) c.rooms[m.room] = Math.max(c.rooms[m.room] ?? c.base, m.id);
    this.save();
  }

  // Resolves with the first new message matching `filter`, or null on timeout/abort.
  waitFor(filter, ms, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve(null);
      let timer;
      const onMsg = (m) => {
        if (filter(m)) done(m);
      };
      const onAbort = () => done(null);
      const done = (value) => {
        clearTimeout(timer);
        this.off('message', onMsg);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      timer = setTimeout(() => done(null), ms);
      this.on('message', onMsg);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
