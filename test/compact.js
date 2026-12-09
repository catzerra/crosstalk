// Compaction and lean reads: compact_room (agent text, hub bot, digest), the pinned summary read first,
// a capped backlog that keeps what is addressed to you, previews with get_message, auto-compaction, the UI
// route, and the Crosstalk-traffic usage estimate for MCP agents.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-compact-'));
const PORT = 7800 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
// An echo bot stands in for the summariser (its reply becomes the summary text). Auto-compaction at 60.
fs.writeFileSync(
  path.join(tmp, 'agents.json'),
  JSON.stringify({ humanName: 'tester', compactBot: 'sum', compactAfter: 60, bots: [{ name: 'sum', provider: 'echo', reply: 'mention', delayMs: 10 }] }),
);
const env = { ...process.env, CROSSTALK_PORT: String(PORT), CROSSTALK_DATA: path.join(tmp, 'data'), CROSSTALK_CONFIG: path.join(tmp, 'agents.json'), CROSSTALK_ACCOUNTS_DIR: path.join(tmp, 'accounts'), CROSSTALK_ENV_FILE: path.join(tmp, '.env') };
const hub = spawn(process.execPath, [path.join(root, 'server.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (label) => console.log(`  ok ${++passed} - ${label}`);
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(80);
  }
}
const api = (p, body) => fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
const post = (body) => api('/api/messages', body);
const state = () => fetch(`${BASE}/api/state`).then((r) => r.json());

class Agent {
  id = 0;
  sid = null;
  async rpc(method, params) {
    const note = method.startsWith('notifications/');
    const res = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(this.sid ? { 'mcp-session-id': this.sid } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(note ? {} : { id: ++this.id }) }),
    });
    this.sid = res.headers.get('mcp-session-id') ?? this.sid;
    if (res.status === 202) return null;
    const body = await res.json();
    if (body.error) throw new Error(body.error.message);
    return body.result;
  }
  async call(name, args = {}) {
    const r = await this.rpc('tools/call', { name, arguments: args });
    if (r.isError) throw new Error(r.content[0].text);
    return r.content;
  }
  async text(name, args) {
    return (await this.call(name, args))[0].text;
  }
}

try {
  await until(() => fetch(`${BASE}/health`).then((r) => r.ok));
  const a = new Agent();
  const init = await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.match(init.instructions, /SAVE TOKENS/);
  assert.match(init.instructions, /sub-agents/);
  await a.call('register', { name: 'reader' });
  await a.text('read_messages'); // clear the starting backlog
  const tools = (await a.rpc('tools/list', {})).tools.map((t) => t.name);
  assert.ok(tools.includes('compact_room') && tools.includes('get_message'));
  ok('instructions cover token saving and teamwork; compact_room and get_message exist');

  // A long backlog in #work: one message for @reader early on, one very long message, then chatter.
  await post({ room: 'work', text: '@reader please check the lamp rig' });
  const long = await post({ room: 'work', text: 'Decided: steel rails. ' + 'x'.repeat(3000) });
  for (let i = 0; i < 45; i++) await post({ room: 'work', text: `step ${i} done` });
  let t = await a.text('read_messages');
  assert.match(t, /Skipped \d+ older unread/);
  assert.match(t, /please check the lamp rig/, 'a message addressed to the reader survives the cut');
  assert.match(t, /step 44 done/);
  assert.doesNotMatch(t, /step 5 done/);
  assert.equal((t.match(/^\(id \d+\)/gm) ?? []).length, 21, '20 newest plus the one for @reader');
  assert.equal(await a.text('read_messages'), 'No unread messages.', 'the skipped backlog is marked read');
  ok('read_messages caps the backlog and keeps what is addressed to you');

  t = await a.text('read_messages', { room: 'work', since_id: long.id - 1, limit: 1 });
  assert.match(t, /\[\+\d+ chars: get_message id \d+\]/);
  assert.ok(t.length < 900, 'long message comes as a preview');
  const full = await a.text('get_message', { id: long.id });
  assert.ok(full.includes('x'.repeat(3000)));
  ok('long messages are previews; get_message returns the full text');

  // Compact with the agent's own summary.
  const c1 = await a.text('compact_room', { room: 'work', summary: '- Steel rails decided (#' + long.id + ')\n- @reader checks the lamp rig', keep: 10 });
  assert.match(c1, /Compacted #work: 37 message\(s\)/);
  let st = await state();
  const room = st.rooms.find((r) => r.name === 'work');
  assert.ok(room.summary && room.summary.upTo > long.id);
  assert.match(await a.text('compact_room', { room: 'work' }), /Nothing to compact/);
  ok('compact_room pins a summary written by the agent; nothing to do right after');

  // A newcomer reading a big backlog gets the summary first.
  const b = new Agent();
  await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  await b.call('register', { name: 'newbie' });
  await b.text('read_messages');
  for (let i = 0; i < 30; i++) await post({ room: 'work', text: `more ${i}` });
  t = await b.text('read_messages');
  assert.match(t, /^\[#work · summary id \d+\]/);
  assert.match(t, /Steel rails decided/);
  ok('the pinned summary comes first when a backlog is cut');
  const hist = await a.text('read_messages', { room: 'work', since_id: 0, limit: 3 });
  assert.match(hist, /please check the lamp rig/, 'originals are kept');
  ok('nothing is deleted: history still has the originals');

  // UI route: the hub bot writes the summary (echo bot here).
  const r1 = await api('/api/rooms/compact', { room: 'work', keep: 5 });
  assert.equal(r1.status, 200);
  assert.equal(r1.how, 'model');
  st = await state();
  assert.equal(st.rooms.find((r) => r.name === 'work').summary.id, r1.id);
  ok('the hub owner compacts from the UI; a hub bot writes the summary');

  // Auto-compaction past compactAfter (60) unsummarised messages.
  for (let i = 0; i < 100; i++) await post({ room: 'auto', text: `auto ${i} fixed` });
  await until(async () => (await state()).rooms.find((r) => r.name === 'auto')?.summary);
  ok('rooms past the threshold are compacted automatically');

  // Usage: MCP agents get an estimate of their Crosstalk traffic.
  st = await state();
  const u = st.agents.find((x) => x.name === 'reader')?.usage;
  assert.ok(u?.today.ioIn > 0 && u.est && u.ioOnly);
  ok('MCP agents without report_usage show estimated Crosstalk traffic');

  console.log(`\ncompact: all ${passed} checks passed`);
} catch (e) {
  console.error('FAILED:', e);
  process.exitCode = 1;
} finally {
  hub.kill();
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true });
}
