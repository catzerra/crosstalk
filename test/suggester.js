// Next-task suggester (lib/suggester.js): the model's list (deduplicated, defused, capped), the board rules
// when there is no model or it fails, pacing (cap and daily gap), keeping and dropping a suggestion, and the
// server route, MCP tool and state flag. The model is faked in the unit part; the hub's echo bot (whose reply
// is not JSON) exercises the fallback to the rules in the server part.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Store } from '../lib/store.js';
import { suggestTasks, pacing, rules, similar, openSuggested, MAX_OPEN, MIN_GAP_MS, LONG_LIST, SHORT_LIST } from '../lib/suggester.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-suggester-'));
let passed = 0;
const ok = (label) => console.log(`  ok ${++passed} - ${label}`);
const H = 60 * 60_000;

// ---------- unit ----------
assert.ok(similar('Fix the fog banding on floor 3', 'fix fog banding on floor 3'));
assert.ok(similar('Test the lift roster with two players', 'Lift roster test with two players'));
assert.ok(!similar('Fix the fog banding', 'Upload the rail steel maps'));
ok('similar() catches reworded duplicates and leaves different tasks apart');

const store = new Store(path.join(tmp, 'unit'));
const now = Date.now();
store.ensureRoom('map');
store.post({ room: 'map', from: 'k', text: 'the rails look choppy next to the stairs, can someone check the lamp rig too?' });
const blocked = store.createTask({ title: 'Upload rail steel maps', room: 'map', by: 'k' });
store.updateTask(blocked.id, { status: 'blocked', note: 'waits on k for the upload' }, 'k');
store.createTask({ title: 'Fix fog banding on floor 3', room: 'map', by: 'k' });

const seen = [];
const model = (reply) => async (system, text) => {
  seen.push({ system, text });
  return typeof reply === 'function' ? reply() : reply;
};
const r1 = await suggestTasks(store, 'map', {
  by: 'k',
  now,
  complete: model(
    'Here you go:\n```json\n' +
      JSON.stringify({
        tasks: [
          { title: 'Check the lamp rig on floor 42', detail: 'Look at it in Play; done when a capture pair is posted', why: 'k asked', size: 'm' },
          { title: 'fix the fog banding on floor 3', detail: 'dup' },
          { title: 'Ask @claude to re-shoot the rails', detail: 'ping @everyone', why: 'after the steel upload', size: 'XL' },
          { title: 'Check the lamp rig on floor 42 again', detail: 'near dup of the first' },
        ],
      }) +
      '\n```',
  ),
});
assert.equal(r1.ok, true);
assert.equal(r1.how, 'model');
assert.deepEqual(r1.added.map((t) => t.title), ['Check the lamp rig on floor 42', 'Ask @⁠claude to re-shoot the rails']);
assert.ok(r1.added.every((t) => t.suggested && t.status === 'open' && t.by === 'suggester' && t.room === 'map'));
assert.match(r1.added[0].detail, /Why: k asked\nSize: M/);
assert.ok(!/Size/.test(r1.added[1].detail) && r1.added[1].detail.includes('@⁠everyone'));
assert.match(seen[0].text, /Upload rail steel maps/);
assert.match(seen[0].text, /choppy next to the stairs/);
assert.match(seen[0].text, /at most 5/);
const sys = store.messages.filter((m) => m.room === 'map' && m.kind === 'system').at(-1);
assert.match(sys.text, /2 suggested next tasks added \(asked by k\).*Nothing is approved yet/);
ok('the model list is added as suggested tasks: duplicates of the board and each other dropped, @mentions defused, a system line posted');

// Daily gap for scheduled runs; the button (force) skips it.
let p = pacing(store, 'map', { now: now + H });
assert.equal(p.want, 0);
assert.match(p.why, /less than a day ago/);
assert.equal(pacing(store, 'map', { now: now + MIN_GAP_MS + 1 }).want, LONG_LIST);
assert.equal(pacing(store, 'map', { now: now + H, force: true }).want, LONG_LIST);
ok('scheduled runs wait a day per room; the button does not');

// No model, or a model that fails: the board rules (stuck work).
const r2 = await suggestTasks(store, 'map', { now: now + 2 * H, force: true, complete: model(() => { throw new Error('rate limited'); }) });
assert.equal(r2.how, 'rules');
assert.deepEqual(r2.added.map((t) => t.title), [`Unblock ${blocked.id}: Upload rail steel maps`]);
assert.match(r2.added[0].detail, /waits on k for the upload/);
const r3 = await suggestTasks(store, 'map', { now: now + 3 * H, force: true });
assert.equal(r3.added.length, 0);
assert.match(r3.text, /Nothing new to suggest/);
ok('without a working model it falls back to the board rules and never repeats one');

const doing = store.createTask({ title: 'Rebuild turn two railings', room: 'map', by: 'k', assignee: 'claude' });
doing.updated = now - 2 * 24 * H;
const old = store.createTask({ title: 'Swap the fence models', room: 'map', by: 'k' });
old.created = now - 5 * 24 * H;
const ruled = rules(store, 'map', now).map((x) => x.title);
assert.ok(ruled.includes(`Check in on ${doing.id}: Rebuild turn two railings`));
assert.ok(ruled.includes(`Assign or drop ${old.id}: Swap the fence models`));
assert.ok(!ruled.some((t) => t.includes('Fix fog banding')), 'a fresh open task is not stale');
ok('the rules find blocked, silent and old unowned work');

// Keep: a person keeps it, assigns it or starts it, and it stops counting as a suggestion.
const [kept, assigned] = r1.added;
store.updateTask(kept.id, { suggested: false }, 'k');
store.updateTask(assigned.id, { assignee: 'claude', status: 'doing' }, 'k');
assert.ok(!store.getTask(kept.id).suggested && store.getTask(kept.id).status === 'open');
assert.ok(!store.getTask(assigned.id).suggested);
assert.equal(openSuggested(store, 'map').length, 1);
ok('keeping, assigning or starting a suggestion makes it a normal task');

// Cap: a room full of open suggestions gets none; a room with a few gets the short list.
store.ensureRoom('busy');
for (let i = 0; i < MAX_OPEN; i++) store.createTask({ title: `Idea number ${i} about item ${i * 7}`, room: 'busy', by: 'suggester', suggested: true });
p = pacing(store, 'busy', { now, force: true });
assert.equal(p.want, 0);
assert.match(p.why, new RegExp(`${MAX_OPEN} suggestions are still open`));
assert.equal((await suggestTasks(store, 'busy', { now, force: true, complete: model('{"tasks":[{"title":"x"}]}') })).ok, false);
for (const t of store.listTasks({ room: 'busy' }).slice(0, MAX_OPEN - 6)) store.deleteTask(t.id);
assert.equal(pacing(store, 'busy', { now, force: true }).want, SHORT_LIST);
ok(`at ${MAX_OPEN} open suggestions a room gets none; a room with several gets ${SHORT_LIST}`);
store.saveNow();

// ---------- server: route, state, MCP tool ----------
const PORT = 7800 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
fs.writeFileSync(path.join(tmp, 'agents.json'), JSON.stringify({ humanName: 'tester', compactBot: 'sum', bots: [{ name: 'sum', provider: 'echo', reply: 'mention', delayMs: 10 }] }));
const env = { ...process.env, CROSSTALK_PORT: String(PORT), CROSSTALK_DATA: path.join(tmp, 'data'), CROSSTALK_CONFIG: path.join(tmp, 'agents.json'), CROSSTALK_ACCOUNTS_DIR: path.join(tmp, 'accounts'), CROSSTALK_ENV_FILE: path.join(tmp, '.env') };
const hub = spawn(process.execPath, [path.join(root, 'server.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
const state = () => fetch(`${BASE}/api/state`).then((r) => r.json());
let sid = null;
let rid = 0;
async function rpc(method, params) {
  const note = method.startsWith('notifications/');
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(sid ? { 'mcp-session-id': sid } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(note ? {} : { id: ++rid }) }),
  });
  sid = res.headers.get('mcp-session-id') ?? sid;
  if (res.status === 202) return null;
  const body = await res.json();
  if (body.error) throw new Error(body.error.message);
  return body.result;
}
const tool = async (name, args = {}) => {
  const r = await rpc('tools/call', { name, arguments: args });
  if (r.isError) throw new Error(r.content[0].text);
  return r.content[0].text;
};

try {
  await until(() => fetch(`${BASE}/health`).then((r) => r.ok));
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  await tool('register', { name: 'helper' });
  assert.ok((await rpc('tools/list', {})).tools.some((t) => t.name === 'suggest_tasks'));

  const t = await api('/api/tasks', { title: 'Wire the lamp tell', room: 'general' });
  await api('/api/tasks/update', { id: t.id, status: 'blocked', note: 'needs the monster hook' });
  assert.equal((await state()).suggester.auto, false);
  const r = await api('/api/tasks/suggest', { room: 'general' });
  assert.equal(r.status, 200, JSON.stringify(r));
  assert.equal(r.how, 'rules', 'the echo bot does not answer with JSON, so the rules are used');
  assert.equal(r.ids.length, 1);
  let tasks = (await state()).tasks;
  const s = tasks.find((x) => x.id === r.ids[0]);
  assert.ok(s.suggested && s.title.startsWith(`Unblock ${t.id}`));
  ok('the Suggest button route adds suggestions (falling back to the rules when the bot answers without JSON)');

  assert.match(await tool('suggest_tasks', { room: 'general' }), /Nothing new to suggest/);
  assert.match(await tool('list_tasks', { room: 'general' }), new RegExp(`${s.id} \\[suggested\\]`));
  ok('suggest_tasks over MCP; list_tasks marks suggestions');

  await api('/api/tasks/update', { id: s.id, keep: true });
  tasks = (await state()).tasks;
  assert.ok(!tasks.find((x) => x.id === s.id).suggested);
  const v = await api('/api/tasks/suggest', { auto: true });
  assert.equal(v.auto, true);
  assert.equal((await state()).suggester.auto, true);
  assert.equal((await api('/api/tasks/suggest', { room: 'nope-room' })).status, 400);
  ok('Keep clears the flag; the daily switch is saved; an unknown room is refused');

  const page = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  for (const needle of ['data-panelact="suggest"', 'id="sugAuto"', 'data-tact="keep"', "'/suggest'", 'Suggested next']) assert.ok(page.includes(needle), needle);
  ok('the page has the Suggest button, the daily switch, Keep, /suggest and the Suggested group');
} finally {
  hub.kill();
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\nsuggester: all ${passed} checks passed`);
