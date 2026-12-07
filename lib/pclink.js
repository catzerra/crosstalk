// PC tools: lets a person's OWN Claude Code agent on a server hub use the connectors (MCP servers) on
// that person's PC, such as Blender, Roblox Studio and Astralis, through Crosstalk Desktop.
//
// How it works:
//   - Crosstalk Desktop (desktop/pctools.js), logged in as the person, says which connectors it shares
//     and their tools (POST /api/pc/hello), then long-polls for tool calls (GET /api/pc/poll), runs them
//     on the PC and posts the results back (POST /api/pc/result).
//   - For each turn of that person's Claude Code agent the hub opens a short-lived session: a random
//     token, bound to the agent and its owner, and a --mcp-config with one HTTP server per shared
//     connector at http://127.0.0.1:<loopback port>/<token>/<connector>. The CLI's tool calls arrive
//     there and are queued for the owner's PC. The token dies when the turn ends.
//
//   - Codex gets the same relay through -c mcp_servers overrides; its token travels in an Authorization
//     header taken from the child's environment, never on the command line.
//
// Rules (test/pclink.js checks them):
//   - Only agents that belong to someone (bot.owner) get PC tools, and only that owner's PC. Everyone
//     else's agents never reach anyone's PC.
//   - A hub bot (no owner) gets the hub owner's PC only for a turn the hub owner asked for: bots.js sets
//     bot.pcOwner on that turn's read-only view. pcOwner is ignored on owned agents.
//   - An owned agent answering someone it is shared with (bot.guest, on their own turn) gets only
//     the connectors its owner ticked for guests (bot.pcOnly); with none ticked it gets no PC tools.
//   - Only connectors the PC shares, and only the tools it listed for them.
//   - A device belongs to the account that registered it; only that account can poll it or answer its calls.
//   - The relay port listens on 127.0.0.1 only, is not behind the public proxy, and the config file sits in
//     data/pclink (hidden from the sandboxed Codex CLI).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const PROTOCOL = '2025-06-18';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/;
const TOOL_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const DEVICE_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_DEVICES = 5;
const MAX_CONNECTORS = 24;
const MAX_TOOLS = 300;
const ONLINE_MS = 45_000; // a PC that hasn't polled for this long is offline
const CALL_MS = 15 * 60_000;
const POLL_MS = 25_000;
// Pictures: PC tool results that hold images are numbered, and the agent posts them with attach_picture.
const PIC_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const PIC_BYTES = 10 * 1024 * 1024;
const MAX_PICS = 12; // numbered per turn
const MAX_ATTACH = 4; // posted per reply
// The hub's own server in every PC tools session (Crosstalk Desktop never shares a connector by this name).
export const REPLY = 'crosstalk';
const REPLY_TOOLS = [
  {
    name: 'attach_picture',
    description:
      'Post a picture in the chat with your reply (people see it under your message). Use picture: N for a picture a PC tool gave you this turn (they are labelled "picture #N"), or path: an image file on the PC (PNG, JPG, GIF or WebP, up to 10 MB), such as a Blender render or a saved screenshot. Up to 4 per reply. Call it instead of telling people where a file is saved.',
    inputSchema: {
      type: 'object',
      properties: {
        picture: { type: 'integer', minimum: 1, description: 'The number of a picture a PC tool returned this turn' },
        path: { type: 'string', description: 'Full path of an image file on the PC' },
        name: { type: 'string', description: 'File name people see (optional)' },
      },
    },
  },
];

const KNOWN = {
  astralis: 'Astralis notes and memories',
  roblox_studio: 'Roblox Studio: read and change the open place',
  blender: 'Blender: inspect and change the open scene',
  obsidian: 'Obsidian vault',
};
export const pcHint = (name) => KNOWN[String(name).toLowerCase()] ?? '';
// Claude Code's name for a PC connector's MCP server (its tools are mcp__<this>__<tool>).
export const serverId = (name) => 'pc_' + String(name).replace(/[^A-Za-z0-9_-]/g, '_');

const clip = (s, n) => String(s ?? '').slice(0, n);

// Checks what a PC says it shares. Returns Map(name → { name, tools, error }).
export function cleanShared(list) {
  const out = new Map();
  if (!Array.isArray(list)) return out;
  for (const c of list.slice(0, MAX_CONNECTORS)) {
    const name = String(c?.name ?? '');
    if (!NAME_RE.test(name) || out.has(name) || name.toLowerCase() === 'crosstalk') continue;
    const tools = [];
    const seen = new Set();
    for (const t of Array.isArray(c.tools) ? c.tools.slice(0, MAX_TOOLS) : []) {
      const tn = String(t?.name ?? '');
      if (!TOOL_RE.test(tn) || seen.has(tn)) continue;
      let schema = t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema) ? t.inputSchema : { type: 'object' };
      if (JSON.stringify(schema).length > 64 * 1024) schema = { type: 'object' };
      seen.add(tn);
      tools.push({ name: tn, description: clip(t.description, 4000), inputSchema: schema });
    }
    out.set(name, { name, tools, error: c.error ? clip(c.error, 300) : '' });
  }
  return out;
}

export class PcLink {
  // dataDir: the hub's data folder (configs go in <dataDir>/pclink). onChange(owner): a PC came or went.
  constructor({ dataDir, version = '', onChange = () => {}, onlineMs = ONLINE_MS, callMs = CALL_MS } = {}) {
    this.dir = path.join(dataDir, 'pclink');
    this.version = version;
    this.onChange = onChange;
    this.onlineMs = onlineMs;
    this.callMs = callMs;
    this.devices = new Map(); // owner → Map(deviceId → device)
    this.sessions = new Map(); // token → { owner, bot, names:Set, calls:Set }
    this.pending = new Map(); // call id → { owner, device, token, resolve, timer }
    fs.rmSync(this.dir, { recursive: true, force: true }); // configs left by a crash
    this.sweep = setInterval(() => this.#sweep(), 10_000);
    this.sweep.unref?.();
  }

  // ---------- the PC side (Crosstalk Desktop, logged in as owner) ----------

  hello(owner, body = {}) {
    const id = String(body.device ?? '');
    if (!owner) throw new Error('Log in first');
    if (!DEVICE_RE.test(id)) throw new Error('Bad device id');
    let mine = this.devices.get(owner);
    if (!mine) this.devices.set(owner, (mine = new Map()));
    let d = mine.get(id);
    if (!d) {
      if (mine.size >= MAX_DEVICES) {
        // Drop the PC that was seen longest ago.
        const oldest = [...mine.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0];
        this.#drop(oldest, 'replaced by another PC');
      }
      d = { id, owner, queue: [], waiter: null, inflight: new Set() };
      mine.set(id, d);
    }
    d.name = clip(body.name, 60).trim() || 'PC';
    d.shared = cleanShared(body.connectors);
    // Mnemos on this PC (Crosstalk Desktop → PC tools → Mnemos): answers for its owner's Mnemos agents.
    d.mnemos = body.mnemos && typeof body.mnemos === 'object' ? { signedIn: body.mnemos.signedIn !== false, account: clip(body.mnemos.account, 120) } : null;
    // Crosstalk Desktop 1.4+: can send an image file from the PC for attach_picture { path }.
    d.files = body.files === true;
    d.lastSeen = Date.now();
    this.onChange(owner);
    return { ok: true, shared: [...d.shared.keys()] };
  }

  // Waits for tool calls for this PC. Resolves [] after timeoutMs with nothing to do.
  poll(owner, id, timeoutMs = POLL_MS) {
    const d = this.#device(owner, id);
    const wasOnline = this.#online(d);
    d.lastSeen = Date.now();
    if (!wasOnline) this.onChange(owner);
    if (d.waiter) d.waiter([]); // only one poll at a time
    if (d.queue.length) return Promise.resolve(this.#take(d));
    return new Promise((resolve) => {
      const t = setTimeout(() => finish([]), timeoutMs);
      const finish = (calls) => {
        clearTimeout(t);
        if (d.waiter === finish) d.waiter = null;
        d.lastSeen = Date.now();
        resolve(calls);
      };
      d.waiter = finish;
    });
  }

  // A poll whose HTTP request was closed early.
  cancelPoll(owner, id) {
    const d = this.devices.get(owner)?.get(id);
    if (d?.waiter) d.waiter([]);
  }

  // Calls taken by a poll whose answer never reached the PC.
  requeue(owner, id, calls) {
    const d = this.devices.get(owner)?.get(String(id ?? ''));
    if (!d) return;
    d.queue.unshift(...calls.filter((c) => this.pending.has(c.id)));
  }

  result(owner, id, body = {}) {
    const d = this.#device(owner, id);
    d.lastSeen = Date.now();
    const p = this.pending.get(String(body.id ?? ''));
    // A call can only be answered by the PC it was sent to.
    if (!p || p.owner !== owner || p.device !== d.id) throw Object.assign(new Error('No such call'), { status: 404 });
    this.#settle(String(body.id), body.error ? errorResult(clip(body.error, 2000)) : okResult(body.result));
    return { ok: true };
  }

  bye(owner, id) {
    const d = this.devices.get(owner)?.get(String(id ?? ''));
    if (d) this.#drop(d, 'sharing was turned off on your PC');
    return { ok: true };
  }

  // What the page shows: this person's PCs.
  status(owner) {
    const mine = [...(this.devices.get(owner)?.values() ?? [])];
    return {
      online: mine.some((d) => this.#online(d)),
      devices: mine
        .sort((a, b) => b.lastSeen - a.lastSeen)
        .map((d) => ({
          name: d.name,
          online: this.#online(d),
          lastSeen: d.lastSeen,
          connectors: [...d.shared.values()].map((c) => ({ name: c.name, tools: c.tools.length, error: c.error })),
          mnemos: d.mnemos ? { signedIn: d.mnemos.signedIn, account: d.mnemos.account || '' } : null,
        })),
    };
  }

  // name → { device, connector } for this owner's online PCs (the most recently seen PC wins).
  shared(owner) {
    const out = new Map();
    const mine = [...(this.devices.get(owner)?.values() ?? [])].filter((d) => this.#online(d)).sort((a, b) => b.lastSeen - a.lastSeen);
    for (const d of mine) for (const c of d.shared.values()) if (c.tools.length && !out.has(c.name)) out.set(c.name, { device: d, connector: c });
    return out;
  }

  // ---------- the bot side ----------

  // Whose PC this agent may use this turn: its owner's, or for a hub bot the pcOwner bots.js gave it.
  static ownerFor(bot) {
    return (bot?.owner ? bot.owner : bot?.pcOwner) || null;
  }

  // Only an owned (or, this turn, owner-asked hub) Claude Code or Codex agent can use PC tools.
  static eligible(bot) {
    return Boolean(PcLink.ownerFor(bot)) && ['claude-code', 'codex'].includes(bot.provider);
  }

  // The connectors this turn's view of the bot may use: everything its owner's PC shares, or on a
  // guest's turn only the ones the owner ticked for people they share the agent with (bot.pcOnly).
  #sharedFor(bot) {
    const sh = this.shared(PcLink.ownerFor(bot));
    if (!bot.owner || !bot.guest) return sh;
    const only = new Set(bot.pcOnly ?? []);
    for (const n of [...sh.keys()]) if (!only.has(n)) sh.delete(n);
    return sh;
  }

  // What the agent is told about PC tools this turn.
  brief(bot) {
    if (!PcLink.eligible(bot)) return '';
    if (bot.owner && bot.guest && !bot.pcOnly?.length) return '';
    const who = PcLink.ownerFor(bot);
    const whose = bot.owner ? (bot.guest ? `your owner @${who}'s` : "your owner's") : `@${who}'s (the hub owner, who is asking you now)`;
    const st = this.status(who);
    const sh = this.#sharedFor(bot);
    if (!sh.size) {
      if (!st.devices.length) return '';
      return `${bot.owner ? "Your owner's" : `@${who}'s`} PC is offline (Crosstalk Desktop is closed or not sharing), so their PC tools (Blender, Roblox Studio, ...) are not available right now. If they ask for something that needs them, say their PC is offline and ask them to open Crosstalk Desktop.`;
    }
    const list = [...sh.values()].map(({ device, connector }) => `- ${connector.name}${pcHint(connector.name) ? ': ' + pcHint(connector.name) : ''} (on ${device.name})`).join('\n');
    const naming = bot.provider === 'codex' ? 'under the MCP server pc_<connector>' : 'named mcp__pc_<connector>__<tool>';
    const pics = bot.provider === 'codex' ? 'attach_picture (MCP server pc_crosstalk)' : 'mcp__pc_crosstalk__attach_picture';
    return `PC tools: ${whose} own PC is connected through Crosstalk Desktop, and you can call these tools during this reply (${naming}):\n${list}\nThey act on the real programs and files on their PC, so only change things when asked, and say briefly what you looked up or changed. Tool calls take time, so don't use them for small talk.\nPictures: you CAN post images in the chat. When people want to see something (a render, a screenshot, a generated or edited image), get the picture with these tools and post it with ${pics}: picture: N for an image a tool returned this turn (labelled "picture #N"), or path: an image file on the PC (for example render to a PNG first, then attach that path). Don't just tell people where a file was saved.${guestRules(bot, who)}`;
  }

  // Opens a relay session for one turn. Returns { token, port, names } or null.
  async #open(bot) {
    if (!PcLink.eligible(bot)) return null;
    const who = PcLink.ownerFor(bot);
    const sh = this.#sharedFor(bot);
    if (!sh.size) return null;
    const port = await this.#listen();
    const token = crypto.randomBytes(32).toString('hex');
    const names = [...sh.keys(), REPLY];
    const guest = bot.owner && bot.guest ? bot.guest : null;
    // pics: images PC tools returned this turn (numbered); attach: the ones to post with the reply.
    this.sessions.set(token, { owner: who, bot: bot.name, guest, names: new Set(names), calls: new Set(), pics: [], attach: [] });
    return { token, port, names };
  }

  // Codex: -c overrides adding one HTTP server per shared connector, and the env value holding the
  // token header. Returns { args, env, names, close() } or null.
  async codex(bot) {
    const s = await this.#open(bot);
    if (!s) return null;
    const { token, port, names } = s;
    const args = [];
    for (const n of names) {
      const id = serverId(n);
      args.push('-c', `mcp_servers.${id}.url=${JSON.stringify(`http://127.0.0.1:${port}/-/${encodeURIComponent(n)}`)}`);
      args.push('-c', `mcp_servers.${id}.env_http_headers={Authorization="CT_PC_AUTH"}`);
      args.push('-c', `mcp_servers.${id}.startup_timeout_sec=60`, '-c', `mcp_servers.${id}.tool_timeout_sec=${Math.ceil(this.callMs / 1000)}`);
      // codex exec can't ask anyone, so an unapproved tool call is just cancelled.
      args.push('-c', `mcp_servers.${id}.default_tools_approval_mode="approve"`);
    }
    return { args, env: { CT_PC_AUTH: `Bearer ${token}` }, names, pictures: () => this.pictures(token), close: () => this.#closeSession(token) };
  }

  // A --mcp-config for one Claude Code turn, or null when there is nothing to give.
  // Returns { file, names, allow, close() }; call close() when the turn ends.
  async claudeCode(bot) {
    if (bot?.provider !== 'claude-code') return null;
    const s = await this.#open(bot);
    if (!s) return null;
    const { token, port, names } = s;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, `mcp-${crypto.randomBytes(6).toString('hex')}.json`);
    const servers = Object.fromEntries(names.map((n) => [serverId(n), { type: 'http', url: `http://127.0.0.1:${port}/${token}/${encodeURIComponent(n)}` }]));
    fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
    return {
      file,
      names,
      allow: names.map((n) => 'mcp__' + serverId(n)).join(','),
      pictures: () => this.pictures(token),
      close: () => this.#closeSession(token, file),
    };
  }

  // One JSON-RPC message from the CLI. Exposed for tests; the loopback server calls it.
  async rpc(token, connector, msg) {
    const s = this.sessions.get(token);
    if (!s || !s.names.has(connector)) return { status: 404, body: { error: 'Unknown or ended session' } };
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'One JSON-RPC message per request' } } };
    const reply = (result) => ({ status: 200, body: { jsonrpc: '2.0', id: msg.id, result } });
    if (msg.id === undefined || msg.id === null) return { status: 202, body: null }; // notifications
    switch (msg.method) {
      case 'initialize':
        return reply({ protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: connector === REPLY ? 'crosstalk-reply' : `crosstalk-pc-${connector}`, version: this.version } });
      case 'ping':
        return reply({});
      case 'tools/list': {
        if (connector === REPLY) return reply({ tools: REPLY_TOOLS });
        const hit = this.shared(s.owner).get(connector);
        return reply({ tools: hit ? hit.connector.tools : [] });
      }
      case 'tools/call':
        if (connector === REPLY) return reply(await this.#replyTool(token, String(msg.params?.name ?? ''), msg.params?.arguments));
        return reply(await this.call(token, connector, String(msg.params?.name ?? ''), msg.params?.arguments));
      default:
        return { status: 200, body: { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Not supported: ${msg.method}` } } };
    }
  }

  // Sends a tool call to the owner's PC and waits for the result (an MCP CallToolResult).
  call(token, connector, tool, args) {
    const s = this.sessions.get(token);
    if (!s || !s.names.has(connector)) return Promise.resolve(errorResult('This PC tools session has ended.'));
    const hit = this.shared(s.owner).get(connector);
    if (!hit) return Promise.resolve(errorResult(`Your PC is offline: open Crosstalk Desktop on your PC and share "${connector}" (tray icon → PC tools), then try again.`));
    if (!hit.connector.tools.some((t) => t.name === tool)) return Promise.resolve(errorResult(`Your PC does not share a tool named ${tool} for ${connector}.`));
    const d = hit.device;
    const id = crypto.randomBytes(12).toString('hex');
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.#settle(id, errorResult(`${connector}: ${tool} took too long on your PC`)), this.callMs);
      timer.unref?.();
      this.pending.set(id, { owner: s.owner, device: d.id, token, resolve: (r) => resolve(this.#keepPictures(s, connector, tool, r)), timer });
      s.calls.add(id);
      d.inflight.add(id);
      d.queue.push({ id, connector, tool, args: args && typeof args === 'object' ? args : {}, bot: s.guest ? `${s.bot} (for @${s.guest})` : s.bot });
      if (d.waiter) d.waiter(this.#take(d));
    });
  }

  // The pictures to post with this turn's reply: [{ buffer, name }].
  pictures(token) {
    return (this.sessions.get(token)?.attach ?? []).map(({ buffer, name }) => ({ buffer, name }));
  }

  // Numbers the images in a PC tool result and tells the agent how to post them.
  #keepPictures(s, connector, tool, r) {
    if (!r || !Array.isArray(r.content)) return r;
    const notes = [];
    for (const c of r.content) {
      if (c?.type !== 'image' || typeof c.data !== 'string' || !PIC_EXT[c.mimeType]) continue;
      if (s.pics.length >= MAX_PICS) {
        notes.push(`(more than ${MAX_PICS} pictures this turn: this one can't be posted)`);
        continue;
      }
      const buffer = Buffer.from(c.data, 'base64');
      if (!buffer.length || buffer.length > PIC_BYTES) continue;
      s.pics.push({ buffer, mime: c.mimeType, from: `${connector}-${tool}` });
      notes.push(`picture #${s.pics.length}`);
    }
    if (!notes.length) return r;
    const text = `[Crosstalk: this result holds ${notes.join(', ')}. To show it in the chat, call attach_picture (server pc_crosstalk) with picture: N.]`;
    return { ...r, content: [...r.content, { type: 'text', text }] };
  }

  // attach_picture: a numbered picture from this turn, or an image file from the owner's PC.
  async #replyTool(token, tool, args) {
    const s = this.sessions.get(token);
    if (!s) return errorResult('This PC tools session has ended.');
    if (tool !== 'attach_picture') return errorResult(`No tool named ${tool}.`);
    args = args && typeof args === 'object' ? args : {};
    if (s.attach.length >= MAX_ATTACH) return errorResult(`You already attached ${MAX_ATTACH} pictures to this reply (the most per reply).`);
    const want = String(args.name ?? '').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^\w .()-]/g, '').trim().slice(0, 60);
    let pic;
    if (args.picture !== undefined && args.picture !== null && args.picture !== '') {
      const n = Number(args.picture);
      pic = Number.isInteger(n) ? s.pics[n - 1] : null;
      if (!pic) return errorResult(s.pics.length ? `There is no picture #${args.picture}: this turn has pictures #1 to #${s.pics.length}.` : 'No PC tool returned a picture this turn. Get one first (for example a screenshot or view tool), or attach an image file with path.');
    } else if (typeof args.path === 'string' && args.path.trim()) {
      if (s.guest) return errorResult(`Only @${s.owner} can have files from their PC posted; ask them, or attach a picture a tool returned (picture: N).`);
      const r = await this.#pcFile(s, token, args.path.trim());
      if (r.isError) return r;
      const img = r.content.find((c) => c?.type === 'image' && typeof c.data === 'string' && PIC_EXT[c.mimeType]);
      const buffer = img ? Buffer.from(img.data, 'base64') : null;
      if (!buffer?.length || buffer.length > PIC_BYTES) return errorResult('The PC did not send back a PNG, JPG, GIF or WebP image of at most 10 MB.');
      const base = args.path.trim().split(/[\\/]/).pop().replace(/\.[A-Za-z0-9]{1,5}$/, '');
      pic = { buffer, mime: img.mimeType, from: base };
    } else return errorResult('Give picture (the number of a picture from this turn) or path (an image file on the PC).');
    const name = `${want || pic.from || 'picture'}.${PIC_EXT[pic.mime]}`;
    s.attach.push({ buffer: pic.buffer, name });
    return { content: [{ type: 'text', text: `Attached ${name} (${Math.ceil(pic.buffer.length / 1024)} KB). It is posted under your reply when you finish; you don't need to mention the file's path.` }] };
  }

  // Asks the owner's PC (Crosstalk Desktop 1.4+) for one image file.
  #pcFile(s, token, file) {
    const d = [...(this.devices.get(s.owner)?.values() ?? [])].filter((x) => x.files && this.#online(x)).sort((a, b) => b.lastSeen - a.lastSeen)[0];
    if (!d) return Promise.resolve(errorResult(`Can't read files on @${s.owner}'s PC: it needs Crosstalk Desktop 1.4 or newer, open and sharing (tray → PC tools). A picture a tool returned this turn can still be attached with picture: N.`));
    const id = crypto.randomBytes(12).toString('hex');
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.#settle(id, errorResult('The PC took too long to send the file')), Math.min(this.callMs, 120_000));
      timer.unref?.();
      this.pending.set(id, { owner: s.owner, device: d.id, token, resolve, timer });
      s.calls.add(id);
      d.inflight.add(id);
      d.queue.push({ id, kind: 'file', path: clip(file, 1000), bot: s.bot });
      if (d.waiter) d.waiter(this.#take(d));
    });
  }

  // The owner's online PC that runs Mnemos (the most recently seen one), or null.
  mnemosPc(owner) {
    return [...(this.devices.get(owner)?.values() ?? [])].filter((d) => d.mnemos && this.#online(d)).sort((a, b) => b.lastSeen - a.lastSeen)[0] ?? null;
  }

  // One turn of a Mnemos agent: sent to its owner's PC, which runs the Mnemos CLI there. readOnly: Mnemos
  // may look but not change anything (always for people the agent is shared with, and in rooms).
  // Resolves to an MCP-style result ({ content, isError }) plus pc (the PC's name).
  askMnemos(owner, { prompt, readOnly = true, bot = '', guest = null } = {}) {
    const d = this.mnemosPc(owner);
    if (!d) return Promise.resolve(errorResult(`@${owner}'s PC is offline or not running Mnemos: open Crosstalk Desktop on that PC and turn on Mnemos (tray → PC tools…)`));
    if (!d.mnemos.signedIn) return Promise.resolve(errorResult(`Mnemos on ${d.name} is not signed in: open Crosstalk Desktop → PC tools… → Mnemos → Sign in`));
    const id = crypto.randomBytes(12).toString('hex');
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.#settle(id, errorResult('Mnemos took too long on the PC')), this.callMs);
      timer.unref?.();
      this.pending.set(id, { owner, device: d.id, token: null, resolve: (r) => resolve({ ...r, pc: d.name }), timer });
      d.inflight.add(id);
      d.queue.push({ id, kind: 'mnemos', prompt: clip(prompt, 600_000), readOnly: Boolean(readOnly), bot: guest ? `${bot} (for @${guest})` : bot });
      if (d.waiter) d.waiter(this.#take(d));
    });
  }

  removeOwner(owner) {
    for (const d of [...(this.devices.get(owner)?.values() ?? [])]) this.#drop(d, 'the account was removed');
    this.devices.delete(owner);
    for (const [t, s] of this.sessions) if (s.owner === owner) this.#closeSession(t);
  }

  // A username changed: the PCs reconnect by themselves (their next poll is refused).
  renameOwner(from) {
    this.removeOwner(from);
  }

  close() {
    clearInterval(this.sweep);
    for (const t of [...this.sessions.keys()]) this.#closeSession(t);
    this.server?.close();
    this.server = null;
  }

  // ---------- inside ----------

  #device(owner, id) {
    const d = this.devices.get(owner)?.get(String(id ?? ''));
    if (!d) throw Object.assign(new Error('Unknown PC: say hello first'), { status: 409 });
    return d;
  }

  #online(d) {
    return Boolean(d.waiter) || Date.now() - (d.lastSeen ?? 0) < this.onlineMs;
  }

  #take(d) {
    const calls = d.queue.splice(0, 16);
    return calls;
  }

  #settle(id, result) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    this.sessions.get(p.token)?.calls.delete(id);
    this.devices.get(p.owner)?.get(p.device)?.inflight.delete(id);
    p.resolve(result);
  }

  #drop(d, why) {
    if (d.waiter) d.waiter([]);
    d.queue = [];
    for (const id of [...d.inflight]) this.#settle(id, errorResult(`Your PC went offline (${why}).`));
    this.devices.get(d.owner)?.delete(d.id);
    if (!this.devices.get(d.owner)?.size) this.devices.delete(d.owner);
    this.onChange(d.owner);
  }

  #sweep() {
    for (const mine of this.devices.values()) {
      for (const d of mine.values()) {
        if (this.#online(d)) continue;
        // Offline: calls waiting for it fail now instead of after 15 minutes.
        if (d.queue.length || d.inflight.size) {
          d.queue = [];
          for (const id of [...d.inflight]) this.#settle(id, errorResult('Your PC went offline before answering.'));
        }
        if (!d.notedOffline) {
          d.notedOffline = true;
          this.onChange(d.owner);
        }
      }
    }
    for (const mine of this.devices.values()) for (const d of mine.values()) if (this.#online(d)) d.notedOffline = false;
  }

  #closeSession(token, file) {
    const s = this.sessions.get(token);
    if (s) {
      this.sessions.delete(token);
      for (const id of [...s.calls]) this.#settle(id, errorResult('The agent\'s turn ended.'));
    }
    if (file) fs.rmSync(file, { force: true });
  }

  // The loopback-only MCP endpoint the CLI talks to.
  #listen() {
    if (this.listening) return this.listening;
    this.listening = new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.#serve(req, res));
      server.requestTimeout = 0;
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
      server.unref?.();
      this.server = server;
    });
    this.listening.catch(() => (this.listening = null));
    return this.listening;
  }

  async #serve(req, res) {
    const out = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(body == null ? '' : JSON.stringify(body));
    };
    try {
      const addr = req.socket.remoteAddress ?? '';
      // Loopback only, and never something forwarded by a proxy.
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr) || req.headers['x-forwarded-for'] || req.headers.forwarded) return out(403, { error: 'Forbidden' });
      // The token is in the path (Claude Code) or, with "-" there, in an Authorization header (Codex).
      const m = /^\/([0-9a-f]{64}|-)\/([^/]+)$/.exec(new URL(req.url, 'http://x').pathname);
      if (!m) return out(404, { error: 'Not found' });
      const bearer = /^Bearer ([0-9a-f]{64})$/.exec(String(req.headers.authorization ?? ''));
      const token = m[1] === '-' ? bearer?.[1] : m[1];
      if (!token) return out(404, { error: 'Not found' });
      const connector = decodeURIComponent(m[2]);
      if (req.method === 'DELETE') return out(200, {});
      if (req.method !== 'POST') return out(405, { error: 'POST only' });
      let size = 0;
      const chunks = [];
      for await (const c of req) {
        size += c.length;
        if (size > 8 * 1024 * 1024) return out(413, { error: 'Too large' });
        chunks.push(c);
      }
      let msg;
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return out(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const r = await this.rpc(token, connector, msg);
      out(r.status, r.body);
    } catch (e) {
      if (!res.headersSent) out(500, { error: e.message });
    }
  }
}

// Extra rules when the person asking is someone the owner shared the agent with.
function guestRules(bot, who) {
  if (!bot.owner || !bot.guest) return '';
  return `\n@${who} lets people they share you with use these tools, and @${bot.guest} is asking now. It is still @${who}'s PC: do what @${bot.guest} asks with these programs, but don't delete or overwrite @${who}'s existing work unless @${bot.guest} clearly means to, don't dig through @${who}'s private files or notes beyond what the request needs, and say what you changed.`;
}

function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

// A result from the PC, checked to look like an MCP CallToolResult.
function okResult(r) {
  if (!r || typeof r !== 'object' || !Array.isArray(r.content)) return errorResult('Your PC sent back an empty or broken result.');
  const content = r.content
    .filter((c) => c && typeof c === 'object' && typeof c.type === 'string')
    .slice(0, 50)
    .map((c) => (c.type === 'text' ? { type: 'text', text: String(c.text ?? '') } : c));
  return { content, ...(r.isError ? { isError: true } : {}), ...(r.structuredContent && typeof r.structuredContent === 'object' ? { structuredContent: r.structuredContent } : {}) };
}
