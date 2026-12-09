// Room context (the side panel's Context tab): saving text and pinned files, the per-AI breakdown,
// bots getting pinned pictures, and MCP agents reading the context once (and again when it changes).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-context-'));
const PORT = 7900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
fs.writeFileSync(path.join(tmp, 'agents.json'), JSON.stringify({ humanName: 'tester', compactAfter: 0, bots: [{ name: 'bot', provider: 'echo', reply: 'mention', delayMs: 10 }] }));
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
const get = (p) => fetch(BASE + p).then(async (r) => ({ status: r.status, ...(await r.json()) }));
const upload = (name, buf) => fetch(`${BASE}/api/upload?name=${encodeURIComponent(name)}`, { method: 'POST', body: buf }).then((r) => r.json());
const post = (body) => api('/api/messages', body);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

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
  async text(name, args = {}) {
    const r = await this.rpc('tools/call', { name, arguments: args });
    if (r.isError) throw new Error(r.content[0].text);
    return r.content[0].text;
  }
}

try {
  await until(() => fetch(`${BASE}/health`).then((r) => r.ok), 20000);
  await post({ room: 'work', text: 'kickoff' });
  let r = await get('/api/rooms/context?room=work');
  assert.equal(r.context, null);
  assert.equal(r.canEdit, true);
  const names = r.views.map((v) => v.name);
  assert.ok(names.includes('bot') && names.includes('agent'), names.join());
  const agentView = r.views.find((v) => v.name === 'agent');
  assert.ok(agentView.parts.find((p) => p.key === 'tools').tokens > 500 && agentView.window > 0);
  ok('Context tab lists a breakdown per hub bot and for MCP agents');

  const md = await upload('rules.md', Buffer.from('# Rules\nRails are steel. ' + 'Keep it grimy. '.repeat(40)));
  const pic = await upload('mood.png', PNG);
  assert.ok(md.id && pic.id);
  r = await api('/api/rooms/context', { room: 'work', text: 'Use steel rails only.', files: [{ id: md.id, name: 'rules.md' }, { id: pic.id, name: 'mood.png' }] });
  assert.equal(r.status, 200, r.error);
  r = await get('/api/rooms/context?room=work');
  assert.equal(r.context.text, 'Use steel rails only.');
  assert.deepEqual(r.context.files.map((f) => f.name), ['rules.md', 'mood.png']);
  const bot = r.views.find((v) => v.name === 'bot');
  assert.ok(bot.parts.find((p) => p.key === 'context').tokens > 150 + 1500, JSON.stringify(bot.parts));
  const st = await get('/api/state');
  assert.ok(st.rooms.find((x) => x.name === 'work').context.files === 2);
  ok('saving text + pinned files; the bot breakdown counts the file text and the picture');

  assert.equal((await api('/api/rooms/context', { room: 'work', text: 'x', files: [{ id: 'aaaaaaaaaaaaaaaaaaaaaaaa.md' }] })).status, 400);
  assert.equal((await api('/api/rooms/context', { room: 'work', text: 'x'.repeat(12001) })).status, 400);
  assert.equal((await api('/api/rooms/context', { room: 'nope', text: 'x' })).status, 400);
  ok('unknown files, too much text and unknown rooms are refused');

  // An agent gets the context once with its next read of that room, then not again until it changes.
  const a = new Agent();
  await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  await a.text('register', { name: 'reader' });
  let t = await a.text('read_messages', { room: 'work' });
  assert.match(t, /#work · room context by @tester/);
  assert.match(t, /Use steel rails only\./);
  assert.ok(t.includes(`[file ${md.id} rules.md`) && t.includes(`[image ${pic.id} mood.png]`), t);
  await post({ room: 'work', text: 'next step' });
  t = await a.text('read_messages', { room: 'work' });
  assert.doesNotMatch(t, /room context/);
  await sleep(5);
  await api('/api/rooms/context', { room: 'work', text: 'Use steel rails only. Lamps flicker.', files: [{ id: md.id, name: 'rules.md' }] });
  await post({ room: 'work', text: 'another step' });
  t = await a.text('read_messages', { room: 'work' });
  assert.match(t, /Lamps flicker\./);
  ok('MCP agents read the room context once, and again after it changes');

  // A pinned picture goes to a vision bot at the start of its conversation.
  await post({ room: 'pics', text: 'hello' });
  await api('/api/rooms/context', { room: 'pics', text: 'Mood board attached.', files: [{ id: pic.id, name: 'mood.png' }] });
  await post({ room: 'pics', text: '@bot what do you see' });
  const reply = await until(async () => (await a.text('read_messages', { room: 'pics', since_id: 0, full: true, images: false })).split('\n').find((l) => / · bot: /.test(l)));
  assert.match(reply, /saw 1 image/);
  ok('a pinned picture reaches the bot');

  r = await api('/api/rooms/context', { room: 'pics', text: '', files: [] });
  assert.equal(r.context, null);
  assert.equal((await get('/api/rooms/context?room=pics')).context, null);
  ok('empty text and no files clears the context');

  console.log(`\ncontext: all ${passed} checks passed`);
} catch (e) {
  console.error('FAILED:', e);
  process.exitCode = 1;
} finally {
  hub.kill();
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true });
}
