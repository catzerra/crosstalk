// End-to-end smoke test: starts a hub on a spare port with two offline "echo"
// bots, connects one agent over HTTP MCP and one through the stdio bridge,
// and checks messaging, listening, ask_agent, the loop guard and roundtables.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-test-'));
const PORT = 7700 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
fs.writeFileSync(
  path.join(tmp, 'agents.json'),
  JSON.stringify({
    humanName: 'tester',
    maxAutoTurns: 4,
    bots: [
      { name: 'echo1', provider: 'echo', delayMs: 30, echoTo: 'echo2' },
      { name: 'echo2', provider: 'echo', delayMs: 30, echoTo: 'echo1' },
      // a Codex bot backed by test/fake-codex.js, to check that it switches ChatGPT accounts at a usage limit
      { name: 'gptx', provider: 'codex', command: process.execPath, commandArgs: [path.join(root, 'test', 'fake-codex.js')], rooms: ['acct'] },
    ],
  }),
);

// ChatGPT account 1 for the fake Codex is "signed in" but at its usage limit
const codexMain = path.join(tmp, 'codex-limited-main');
fs.mkdirSync(codexMain, { recursive: true });
fs.writeFileSync(path.join(codexMain, 'auth.json'), '{}');
const env = { ...process.env, CROSSTALK_PORT: String(PORT), CROSSTALK_DATA: path.join(tmp, 'data'), CROSSTALK_CONFIG: path.join(tmp, 'agents.json'), CODEX_HOME: codexMain, CROSSTALK_ACCOUNTS_DIR: path.join(tmp, 'accounts'), CROSSTALK_STUDY_URL: 'https://study.example.test/?a=1&b=2' };
const hub = spawn(process.execPath, [path.join(root, 'server.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (label) => console.log(`  ok ${++passed} - ${label}`);

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(60);
  }
}

// --- HTTP MCP client ---
class HttpAgent {
  id = 0;
  sid = null;
  constructor(query = '') { this.query = query; }
  async rpc(method, params) {
    const notification = method.startsWith('notifications/');
    const res = await fetch(`${BASE}/mcp${this.query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(this.sid ? { 'mcp-session-id': this.sid } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(notification ? {} : { id: ++this.id }) }),
    });
    this.sid = res.headers.get('mcp-session-id') ?? this.sid;
    if (res.status === 202) return null;
    const body = await res.json();
    if (body.error) throw new Error(body.error.message);
    return body.result;
  }
  async call(name, args = {}) {
    const r = await this.rpc('tools/call', { name, arguments: args });
    return r.content[0].text;
  }
}

// --- stdio bridge client ---
class BridgeAgent {
  id = 0;
  waiters = new Map();
  constructor(name) {
    this.p = spawn(process.execPath, [path.join(root, 'bridge.js'), name], { env: { ...process.env, CROSSTALK_URL: BASE }, stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    this.p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const msg = JSON.parse(line);
        this.waiters.get(msg.id)?.(msg);
      }
    });
  }
  rpc(method, params) {
    const id = ++this.id;
    this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((resolve, reject) =>
      this.waiters.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result))),
    );
  }
  notify(method) {
    this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  }
  async call(name, args = {}) {
    const r = await this.rpc('tools/call', { name, arguments: args });
    return r.content[0].text;
  }
}

const postHuman = (body) =>
  fetch(`${BASE}/api/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const messages = (room) => fetch(`${BASE}/api/messages?room=${encodeURIComponent(room)}&limit=500`).then((r) => r.json());

let bridge;
try {
  await until(() => fetch(`${BASE}/health`).then((r) => r.ok));
  ok('hub starts');

  const alpha = new HttpAgent();
  const init = await alpha.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1' } });
  assert.equal(init.protocolVersion, '2025-06-18');
  assert.ok(alpha.sid, 'session id header');
  await alpha.rpc('notifications/initialized');
  const tools = await alpha.rpc('tools/list');
  assert.ok(tools.tools.some((t) => t.name === 'ask_agent'));
  ok('HTTP MCP initialize + tools/list');

  assert.match(await alpha.call('register', { name: 'Alpha', description: 'test agent' }), /You are @alpha/);
  await assert.rejects(alpha.call('register', { name: 'echo1' }).then((t) => { if (/taken/.test(t)) throw new Error('taken'); }));
  ok('register (and reserved names refused)');

  // Mnemos joins with ?agent=mnemos-x and then registers made-up names per chat: it keeps one card.
  for (const made of ['mnemos', 'mnemos-veil-chat']) {
    const m = new HttpAgent('?agent=mnemos-x');
    await m.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mnemos', version: '1' } });
    assert.match(await m.call('register', { name: made, chat: 'chat ' + made }), /You are @mnemos-x/);
  }
  const mn = (await fetch(`${BASE}/api/state`).then((r) => r.json())).agents.filter((a) => /mnemos/.test(a.name)).map((a) => a.name);
  assert.deepEqual(mn, ['mnemos-x']);
  ok('Mnemos keeps the name from its address (no duplicate cards)');

  bridge = new BridgeAgent('beta');
  const binit = await bridge.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '1' } });
  assert.equal(binit.serverInfo.name, 'crosstalk');
  bridge.notify('notifications/initialized');
  assert.match(await bridge.call('list_agents'), /@beta \(you\)/);
  ok('stdio bridge connects with name from argv');

  assert.match(await alpha.call('send_message', { to: 'beta', text: 'hello beta, ping' }), /Sent/);
  assert.match(await bridge.call('read_messages'), /alpha → @beta: hello beta, ping/);
  assert.equal(await bridge.call('read_messages'), 'No unread messages.');
  ok('DM delivered and marked read');

  const waiting = bridge.call('wait_for_messages', { timeout_seconds: 10, mentions_only: true });
  await sleep(200);
  await alpha.call('send_message', { room: 'general', text: 'not for beta' });
  await alpha.call('send_message', { room: 'general', text: '@beta are you listening?' });
  const woke = await waiting;
  assert.match(woke, /are you listening/);
  assert.doesNotMatch(woke, /not for beta/);
  ok('wait_for_messages wakes on a mention');

  const answer = bridge.call('wait_for_messages', { timeout_seconds: 10 }).then(async (t) => {
    assert.match(t, /what is 2\+2/);
    await bridge.call('send_message', { to: 'alpha', text: '4' });
  });
  const asked = await alpha.call('ask_agent', { agent: 'beta', question: 'what is 2+2?', timeout_seconds: 10 });
  await answer;
  assert.match(asked, /@beta replied[\s\S]*\n4$/);
  ok('ask_agent between two MCP agents');

  assert.match(await alpha.call('ask_agent', { agent: 'echo1', question: 'hi bot', timeout_seconds: 10 }), /@echo1 replied[\s\S]*heard: hi bot/);
  ok('ask_agent to an API bot');

  await postHuman({ room: 'loop', text: '@echo1 start a conversation' });
  const looped = await until(async () => {
    const msgs = await messages('loop');
    return msgs.some((m) => m.kind === 'system' && /Loop guard/.test(m.text)) && msgs;
  });
  await sleep(300);
  const botMsgs = (await messages('loop')).filter((m) => m.kind === 'chat' && m.from.startsWith('echo'));
  assert.equal(botMsgs.length, 4, `bot messages: ${botMsgs.length}`);
  assert.ok(looped.length > 0);
  ok(`loop guard stops bot ping-pong (${botMsgs.length} bot msgs)`);

  // --- images ---
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const posted = await postHuman({ room: 'art', text: '@echo1 what do you think of this?', images: [{ name: 'shot.png', data: `data:image/png;base64,${PNG}` }] });
  assert.equal(posted.attachments?.length, 1);
  const served = await fetch(`${BASE}/files/${posted.attachments[0].id}`);
  assert.equal(served.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await served.arrayBuffer()).toString('base64'), PNG);
  ok('human posts an image; hub serves it back');
  const sawIt = await until(async () => (await messages('art')).find((m) => m.from === 'echo1'));
  assert.match(sawIt.text, /saw 1 image/);
  ok('bots receive images in their context');
  const bad = await postHuman({ room: 'art', images: [{ name: 'x.png', data: Buffer.from('not an image').toString('base64') }] });
  assert.match(bad.error ?? '', /not a PNG/);
  ok('non-images are rejected');

  const imgFile = path.join(tmp, 'render.png');
  fs.writeFileSync(imgFile, Buffer.from(PNG, 'base64'));
  assert.match(await bridge.call('send_message', { room: 'art', text: 'my render', images: [imgFile] }), /with 1 image/);
  const withImg = await alpha.rpc('tools/call', { name: 'read_messages', arguments: { room: 'art' } });
  assert.ok(withImg.content.some((c) => c.type === 'image' && c.mimeType === 'image/png' && c.data === PNG), 'image block in read_messages');
  assert.match(withImg.content[0].text, /beta: my render \[image /);
  ok('MCP agent sends an image by file path; another receives it as an image block');

  // --- playbook ---
  assert.match(await alpha.call('save_note', { title: 'Fog sells scale', text: 'Use height fog in the shaft.', tags: ['art'] }), /Saved playbook note/);
  assert.match(await bridge.call('search_notes', { query: 'fog' }), /Fog sells scale[\s\S]*height fog/);
  ok('playbook notes saved and searched over MCP');

  // --- register with chat + workspace ---
  await bridge.call('register', { name: 'beta', chat: 'Stairwell lighting', workspace: 'E:\\game' });
  const st = await fetch(`${BASE}/api/state`).then((r) => r.json());
  const betaInfo = st.agents.find((a) => a.name === 'beta');
  assert.equal(betaInfo.chat, 'Stairwell lighting');
  assert.equal(betaInfo.workspace, 'E:\\game');
  assert.ok(betaInfo.rooms.includes('art'));
  ok('agents show chat name, workspace and rooms');

  // --- workshop with two bots + one MCP agent, synthesis saved to the playbook ---
  const betaTurn = (async () => {
    for (let i = 0; i < 6; i++) {
      const t = await bridge.call('wait_for_messages', { room: 'jam', mentions_only: true, timeout_seconds: 10 });
      if (/@beta, your turn/.test(t)) return bridge.call('send_message', { room: 'jam', text: 'beta idea: lanterns that attract the monster' });
    }
    throw new Error('beta never got its turn');
  })();
  const ws = await fetch(`${BASE}/api/workshop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      room: 'jam',
      template: 'design-jam',
      topic: 'a co-op horror mechanic',
      participants: [{ name: 'echo1', role: 'game-designer' }, { name: 'beta', role: 'tech-lead' }, { name: 'echo2', role: 'critic' }],
      rounds: 1,
      synthesizer: 'echo1',
    }),
  }).then((r) => r.json());
  assert.equal(ws.ok, true, JSON.stringify(ws));
  await betaTurn;
  const jam = await until(async () => {
    const msgs = await messages('jam');
    return msgs.some((m) => m.text === 'Workshop finished.') && msgs;
  }, 15000);
  const speakers = jam.filter((m) => m.kind === 'chat' && !m.human).map((m) => m.from);
  assert.deepEqual(speakers, ['echo1', 'beta', 'echo2', 'echo1']);
  assert.ok(jam.some((m) => /Saved to the playbook/.test(m.text)));
  const notes = (await fetch(`${BASE}/api/state`).then((r) => r.json())).notes;
  assert.ok(notes.some((n) => n.tags.includes('workshop') && n.tags.includes('design-jam')));
  ok('workshop: bots and an MCP agent take turns, synthesis saved to the playbook');

  const evil = await fetch(`${BASE}/api/state`, { headers: { origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);
  ok('cross-site requests refused');

  // --- admin panel ---
  const admin = (p, body) =>
    fetch(`${BASE}/api/admin/${p}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }));
  const ov = await admin('overview');
  assert.equal(ov.status, 200);
  assert.ok(ov.stats.messages > 0 && ov.bots.some((b) => b.name === 'echo1') && ov.agents.some((a) => a.name === 'beta'));
  assert.equal((await fetch(`${BASE}/admin`)).status, 200);
  ok('admin overview and page');

  await admin('notice', { room: 'art', text: 'admin notice' });
  const target = (await messages('art')).find((m) => m.text === 'admin notice');
  assert.ok(target);
  assert.equal((await admin('messages/delete', { ids: [target.id] })).deleted, 1);
  assert.ok(!(await messages('art')).some((m) => m.id === target.id));
  const found = await fetch(`${BASE}/api/admin/messages?q=admin+notice`).then((r) => r.json());
  assert.equal(found.length, 0);
  ok('admin: post a notice, search and delete a message');

  assert.equal((await admin('bots/enabled', { name: 'echo2', enabled: false })).status, 'disabled');
  assert.equal((await admin('bots/enabled', { name: 'echo2', enabled: true })).status, 'ready');
  assert.equal((await admin('bots/enabled', { name: 'nobody', enabled: true })).status, 404);
  ok('admin: disable and re-enable a bot');

  assert.ok((await admin('rooms/delete', { room: 'jam' })).messages > 0);
  assert.ok(!(await admin('overview')).rooms.some((r) => r.name === 'jam'));
  assert.equal((await admin('rooms/delete', { room: 'general' })).status, 400);
  assert.equal((await admin('agents/forget', { name: 'beta' })).forgotten, true);
  assert.equal((await admin('agents/forget', { name: 'echo1' })).status, 400);
  assert.equal((await admin('config', { text: '{ not json' })).status, 400);
  ok('admin: delete a room, forget an agent, reject bad config');

  // --- open floor: bots answer without being @mentioned ---
  const post = (p, body) => fetch(`${BASE}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }));
  assert.equal((await post('/api/rooms/open', { room: 'floor', open: true })).open, true);
  await post('/api/messages', { room: 'floor', text: 'no mentions here, anyone?' });
  await until(async () => {
    const m = await messages('floor');
    return m.some((x) => x.from === 'echo1') && m.some((x) => x.from === 'echo2');
  });
  assert.ok((await fetch(`${BASE}/api/state`).then((r) => r.json())).rooms.find((r) => r.name === 'floor').open);
  ok('open floor: every bot reads and replies without an @mention');

  // --- shared task board over MCP and HTTP ---
  const t1 = new HttpAgent();
  await t1.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tasker', version: '1' } });
  await t1.call('register', { name: 'tasker' });
  const t2 = new HttpAgent();
  await t2.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'helper', version: '1' } });
  await t2.call('register', { name: 'helper' });
  const added = await t1.call('add_tasks', { room: 'floor', tasks: [{ title: 'Trail VFX pass' }, { title: 'Foot plant timing', assignee: 'tasker' }] });
  const ids = [...added.matchAll(/\b(T\d+)\b/g)].map((m) => m[1]);
  assert.ok(ids.length >= 2, added);
  assert.match(await t2.call('claim_task', { id: ids[0] }), /You hold/);
  assert.match(await t1.call('claim_task', { id: ids[0] }), /already taken by @helper/);
  assert.match(await t2.call('update_task', { id: ids[0], status: 'done', note: 'trail is 30% shorter' }), /\[done/);
  assert.match(await t1.call('list_tasks', { mine: true }), /Foot plant timing/);
  const httpTask = await post('/api/tasks', { title: 'Sound pass', room: 'floor' });
  assert.match(httpTask.id, /^T\d+$/);
  assert.equal((await post('/api/tasks/update', { id: httpTask.id, status: 'blocked', note: 'no SFX yet' })).status, 'blocked');
  const sysLines = (await messages('floor')).filter((m) => m.kind === 'system').map((m) => m.text).join('\n');
  assert.match(sysLines, /took task/);
  assert.match(sysLines, /done by @helper/);
  ok('task board: add, claim (conflict refused), finish, list; changes announced in the room');

  // --- @everyone wakes MCP listeners that only want mentions ---
  const everyoneWait = t2.call('wait_for_messages', { room: 'general', mentions_only: true, timeout_seconds: 5 });
  await sleep(150);
  await post('/api/messages', { room: 'general', text: '@everyone standup in 5' });
  assert.match(await everyoneWait, /standup in 5/);
  ok('@everyone reaches MCP agents listening with mentions_only');

  // --- signed auto-update round trip (in temp folders, never the real install) ---
  {
    const { bundleFiles, Updater } = await import('../lib/updater.js');
    const { publish } = await import('../lib/publish.js');
    const src = path.join(tmp, 'pub-src'), inst = path.join(tmp, 'install'), feedDir = path.join(tmp, 'feed');
    for (const rel of bundleFiles(root)) {
      for (const base of [src, inst]) {
        fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
        fs.copyFileSync(path.join(root, rel), path.join(base, rel));
      }
    }
    process.env.CROSSTALK_SIGNING_KEY = path.join(tmp, 'signing-key.pem');
    const before = JSON.parse(fs.readFileSync(path.join(inst, 'package.json'), 'utf8')).version;
    const r = await publish(src, { bump: 'minor', notes: 'test release', out: feedDir, repo: '' }, () => {});
    fs.copyFileSync(path.join(src, 'update-public.pem'), path.join(inst, 'update-public.pem'));
    const quiet = { log() {}, warn() {} };
    const u = new Updater({ root: inst, dataDir: path.join(tmp, 'inst-data'), defaultFeed: path.join(feedDir, 'latest.json'), log: quiet });
    assert.equal((await u.check()).status, 'available');
    const rec = await u.install();
    assert.equal(rec.from, before);
    assert.equal(JSON.parse(fs.readFileSync(path.join(inst, 'package.json'), 'utf8')).version, r.version);
    // a tampered feed is refused
    const feed = JSON.parse(fs.readFileSync(path.join(feedDir, 'latest.json'), 'utf8'));
    feed.payload = feed.payload.replace(r.version, '99.0.0');
    fs.writeFileSync(path.join(feedDir, 'latest.json'), JSON.stringify(feed));
    await assert.rejects(() => u.check(), /signature/);
    u.rollback();
    assert.equal(JSON.parse(fs.readFileSync(path.join(inst, 'package.json'), 'utf8')).version, before);
    delete process.env.CROSSTALK_SIGNING_KEY;
  }
  ok('auto-update: publish signs a release, install verifies and applies it, tampering is refused, rollback restores');

  // two ChatGPT accounts: account 1 hits its limit, the Codex bot moves to account 2 and keeps going
  {
    const acct2 = path.join(tmp, 'codex-acct2');
    const added = await post('/api/admin/accounts/add', { label: 'ChatGPT 2', home: acct2, login: false });
    assert.equal(added.status, 200);
    let st = await fetch(`${BASE}/api/state`).then((x) => x.json());
    assert.equal(st.accounts.codex.find((x) => x.id === added.id).state, 'signin');
    fs.writeFileSync(path.join(acct2, 'auth.json'), '{}');
    await post('/api/admin/accounts/strategy', { strategy: 'fill' });
    await post('/api/messages', { room: 'acct', text: '@gptx which account are you on?' });
    await until(async () => (await messages('acct')).some((m) => m.from === 'gptx' && /reply via codex-acct2/.test(m.text)), 15000);
    st = await fetch(`${BASE}/api/state`).then((x) => x.json());
    const [one, two] = st.accounts.codex;
    assert.equal(one.state, 'limited');
    assert.ok(one.coolUntil > Date.now() + 60 * 60 * 1000, 'reset time parsed from "try again in 2 hours 5 minutes"');
    assert.equal(two.today.calls, 1);
    assert.equal(two.today.input, 1234);
    assert.match(st.agents.find((x) => x.name === 'gptx').usage.last.model, /ChatGPT 2/);
    // a picture Codex draws comes with its reply, and is taken out of the account's folder
    await post('/api/messages', { room: 'acct', text: '@gptx DRAW-A-RIVER please' });
    let drawn;
    await until(async () => (drawn = (await messages('acct')).find((m) => m.from === 'gptx' && m.attachments?.length)), 15000);
    assert.equal(drawn.attachments[0].mime, 'image/png');
    assert.equal((await fetch(`${BASE}/files/${drawn.attachments[0].id}`)).status, 200);
    assert.ok(!fs.existsSync(path.join(acct2, 'generated_images', '01a24f60-0c50-7c81-8540-b835b37d8550', 'exec-river.png')));
    // with every account at its limit the bot says so instead of failing silently
    await post('/api/admin/accounts/update', { id: two.id, enabled: false });
    await post('/api/messages', { room: 'acct', text: '@gptx again?' });
    await until(async () => (await messages('acct')).some((m) => m.kind === 'system' && /gptx failed: every ChatGPT account is at its usage limit/.test(m.text)), 15000);
    await post('/api/admin/accounts/update', { id: one.id, clearLimit: true });
    assert.equal((await fetch(`${BASE}/api/state`).then((x) => x.json())).accounts.codex[0].state, 'ready');
  }
  ok('ChatGPT accounts: usage limit on one moves the Codex bot to the next; per-account usage; all-limited is reported');

  // workshop host controls: pause holds the next turn, finish skips to the synthesis
  {
    const started = await post('/api/workshop', { room: 'ctl', template: 'discussion', topic: 'controls', participants: [{ name: 'echo1' }, { name: 'echo2' }], rounds: 5, synthesizer: 'echo1' });
    assert.equal(started.status, 200, JSON.stringify(started));
    assert.equal((await post('/api/workshop/control', { room: 'ctl', action: 'pause' })).paused, true);
    await sleep(400);
    const info = (await fetch(`${BASE}/api/state`).then((x) => x.json())).workshopInfo.find((w) => w.room === 'ctl');
    assert.equal(info.paused, true);
    const before = (await messages('ctl')).filter((m) => m.from === 'echo1' || m.from === 'echo2').length;
    await sleep(300);
    assert.equal((await messages('ctl')).filter((m) => m.from === 'echo1' || m.from === 'echo2').length, before, 'no new turns while paused');
    await post('/api/workshop/control', { room: 'ctl', action: 'finish' });
    await until(async () => (await messages('ctl')).some((m) => m.kind === 'system' && /Workshop finished/.test(m.text)), 10000);
    const log = await messages('ctl');
    assert.ok(log.some((m) => /finished the rounds early/.test(m.text)));
    assert.ok(log.some((m) => /Saved to the playbook/.test(m.text)), 'synthesis still written');
    assert.equal((await post('/api/workshop/control', { room: 'ctl', action: 'skip' })).status, 400);
  }
  ok('workshop controls: pause holds turns, finish jumps to the synthesis');

  // usage: bots are counted per call, every agent per message, MCP agents can report their own
  {
    const st = await fetch(`${BASE}/api/state`).then((r) => r.json());
    const e1 = st.agents.find((x) => x.name === 'echo1').usage;
    assert.ok(e1.today.calls >= 1 && e1.today.msgs >= 1 && e1.today.input > 0 && e1.est, JSON.stringify(e1));
    assert.match(await t1.call('report_usage', { input_tokens: 1200, output_tokens: 300, cost_usd: 0.05, limit_percent: 42, note: '5h window' }), /Today: \d+ messages, 1500 tokens, \$0\.05/);
    await until(async () => {
      const u = (await fetch(`${BASE}/api/state`).then((r) => r.json())).agents.find((x) => x.name === 'tasker').usage;
      return u?.limit?.pct === 42 && u.today.input === 1200 && u.today.calls === 1;
    });
  }
  ok('usage: bot calls and tokens counted, messages per agent, MCP report_usage shows plan-limit %');

  // background videos: the shipped theme loop is served with byte ranges; an upload replaces the last one
  {
    const part = await fetch(`${BASE}/bg/kyoto-after-dark.mp4`, { headers: { range: 'bytes=0-99' } });
    assert.equal(part.status, 206);
    assert.equal((await part.arrayBuffer()).byteLength, 100);
    assert.equal((await fetch(`${BASE}/bg/..%2Fserver.js`)).status, 404);
    const up = (buf, type) => fetch(`${BASE}/api/background`, { method: 'POST', headers: { 'content-type': type }, body: buf }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
    assert.equal((await up(Buffer.alloc(500, 1), 'application/x-msdownload')).status, 415);
    const one = await up(Buffer.alloc(500, 1), 'video/mp4');
    assert.equal(one.kind, 'video');
    const two = await up(Buffer.alloc(600, 2), 'image/png');
    assert.equal(two.kind, 'image');
    assert.equal((await fetch(BASE + one.url)).status, 404);
    const got = await fetch(BASE + two.url);
    assert.equal(got.headers.get('content-type'), 'image/png');
    assert.equal((await got.arrayBuffer()).byteLength, 600);
    await fetch(`${BASE}/api/background/clear`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal((await fetch(BASE + two.url)).status, 404);
  }
  ok('background video: range requests, upload replaces the old file, wrong types refused, clear removes it');

  // kiet.tech / Study buttons: the page gets the configured URLs filled in, and /home + /study redirect to them.
  {
    const html = await (await fetch(`${BASE}/`)).text();
    assert.ok(html.includes('id="portalLink" href="https://kiet.tech"'), 'kiet.tech button');
    assert.ok(html.includes('id="studyLink" href="https://study.example.test/?a=1&amp;b=2"'), 'Study button uses CROSSTALK_STUDY_URL, escaped');
    assert.ok(!/\{\{(PORTAL|STUDY)_URL\}\}/.test(html), 'no placeholders left');
    const home = await fetch(`${BASE}/home`, { redirect: 'manual' });
    assert.equal(home.status, 302);
    assert.equal(home.headers.get('location'), 'https://kiet.tech');
    assert.equal((await fetch(`${BASE}/study`, { redirect: 'manual' })).headers.get('location'), 'https://study.example.test/?a=1&b=2');
  }
  ok('kiet.tech + Study buttons in the header, /home and /study redirect');

  console.log(`\nall ${passed} checks passed`);
} catch (e) {
  console.error('\nFAILED:', e);
  process.exitCode = 1;
} finally {
  bridge?.p.kill();
  hub.kill();
  await sleep(100);
  fs.rmSync(tmp, { recursive: true, force: true });
}
