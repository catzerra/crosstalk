// Any-file attachments: upload and serve, send with a message, bots read text files and get the
// path of others, a bot's ```file:NAME block comes back as a file, MCP agents send and read files.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-files-'));
const PORT = 7900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;

// A stand-in Codex: says whether it saw the note's text and the model's path, and sends a file back.
const fake = path.join(tmp, 'fake-codex.js');
fs.writeFileSync(
  fake,
  `const fs = require('fs'); const a = process.argv.slice(2); const out = a[a.indexOf('-o') + 1]; let s = '';
process.stdin.on('data', (c) => (s += c)); process.stdin.on('end', () => {
  const note = s.includes('The Warden spawns on floor 3') ? 'NOTE-READ' : 'NOTE-MISSING';
  const m = /warden\\.glb[^\\n]*on disk at (\\S+)/.exec(s); const glb = m && fs.existsSync(m[1]) ? 'GLB-PATH' : 'GLB-MISSING';
  fs.writeFileSync(out, note + ' ' + glb + '\\n\\n\`\`\`file:plan.md\\n# Plan\\nTASK lines in here stay put\\n\`\`\`\\n');
});`.replace(/^/, ''),
);
const codexHome = path.join(tmp, 'codex-home');
fs.mkdirSync(codexHome, { recursive: true });
fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}');
fs.writeFileSync(
  path.join(tmp, 'agents.json'),
  JSON.stringify({ humanName: 'tester', bots: [{ name: 'cx', provider: 'codex', command: process.execPath, commandArgs: [fake], reply: 'mention' }] }),
);
const env = { ...process.env, CROSSTALK_PORT: String(PORT), CROSSTALK_DATA: path.join(tmp, 'data'), CROSSTALK_CONFIG: path.join(tmp, 'agents.json'), CODEX_HOME: codexHome, CROSSTALK_ACCOUNTS_DIR: path.join(tmp, 'accounts'), CROSSTALK_ENV_FILE: path.join(tmp, '.env') };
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
const upload = (name, body) => fetch(`${BASE}/api/upload?name=${encodeURIComponent(name)}`, { method: 'POST', body }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
const post = (body) => fetch(`${BASE}/api/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
const messages = (room) => fetch(`${BASE}/api/messages?room=${room}&limit=200`).then((r) => r.json()).then((d) => d.messages ?? d);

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
}

try {
  await until(() => fetch(`${BASE}/health`).then((r) => r.ok));

  const md = await upload('notes.md', '# Boss notes\n\nThe Warden spawns on floor 3.\n');
  assert.equal(md.status, 200);
  assert.match(md.id, /^[a-f0-9]{24}\.md$/);
  assert.equal(md.mime, 'text/markdown');
  const glb = await upload('warden.glb', Buffer.alloc(4096, 7));
  assert.equal(glb.mime, 'model/gltf-binary');
  const fakePng = await upload('sneaky.png', '<script>alert(1)</script>');
  assert.match(fakePng.id, /\.bin$/, 'a file that only claims to be a picture is not stored as one');
  ok('upload any file type (picture names only for real pictures)');

  let r = await fetch(`${BASE}/files/${md.id}`);
  assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await r.text(), '# Boss notes\n\nThe Warden spawns on floor 3.\n');
  r = await fetch(`${BASE}/files/${glb.id}?n=warden.glb`);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="warden.glb"/);
  r = await fetch(`${BASE}/files/${glb.id}`, { headers: { range: 'bytes=0-99' } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-range'), 'bytes 0-99/4096');
  ok('files served: text as plain text, others download, byte ranges');

  const bad = await post({ room: 'general', text: 'x', files: [{ id: 'ffffffffffffffffffffffff.md', name: 'x.md' }] });
  assert.equal(bad.status, 400);
  const sent = await post({ room: 'general', text: '@cx read these', files: [{ id: md.id, name: 'notes.md' }, { id: glb.id, name: 'warden.glb' }] });
  assert.equal(sent.attachments.length, 2);
  assert.deepEqual(sent.attachments.map((a) => a.name), ['notes.md', 'warden.glb']);
  ok('message with files (unknown ids refused)');

  const reply = await until(async () => (await messages('general')).find((m) => m.from === 'cx'), 15000);
  assert.match(reply.text, /NOTE-READ/, 'the bot sees the text of an attached note');
  assert.match(reply.text, /GLB-PATH/, 'a Codex bot gets the path of an attached binary file');
  assert.doesNotMatch(reply.text, /```file:/);
  assert.equal(reply.attachments?.length, 1);
  assert.equal(reply.attachments[0].name, 'plan.md');
  assert.match(await fetch(`${BASE}/files/${reply.attachments[0].id}`).then((x) => x.text()), /TASK lines in here stay put/);
  ok('bots read attached files and send files back with ```file:NAME blocks');

  const a = new Agent();
  await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  await a.rpc('notifications/initialized');
  await a.call('register', { name: 'filer', description: 'test' });
  const local = path.join(tmp, 'clip.mov');
  fs.writeFileSync(local, Buffer.alloc(2048, 1));
  const out = await a.call('send_message', { room: 'general', text: 'files', files: [{ name: 'spawn.lua', text: 'print("hi")\n' }, { path: local }] });
  assert.match(out[0].text, /with 2 attachment/);
  const mine = (await messages('general')).find((m) => m.from === 'filer');
  assert.deepEqual(mine.attachments.map((x) => [x.name, x.mime]), [['spawn.lua', 'text/plain'], ['clip.mov', 'video/quicktime']]);
  const read = await a.call('read_messages', { room: 'general', since_id: 0 });
  assert.match(read[0].text, new RegExp(`\\[file ${md.id.replace('.', '\\.')} notes\\.md`));
  const txt = await a.call('get_file', { id: mine.attachments[0].id });
  assert.match(txt[0].text, /print\("hi"\)/);
  const bin = await a.call('get_file', { id: mine.attachments[1].id });
  assert.match(bin[0].text, /stored on this PC at/);
  ok('MCP agents send files (text or path) and read them with get_file');

  console.log(`\nfiles: all ${passed} checks passed`);
} catch (e) {
  console.error('FAILED:', e);
  process.exitCode = 1;
} finally {
  hub.kill();
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true });
}
