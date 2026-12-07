// Auto organizer (lib/organizer.js): files rooms into channels, turns chats into tasks and notes, posts
// a daily digest. The AI is faked: each test checks what the organizer sends it and does with the answer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Store, dmRoom } from '../lib/store.js';
import { Organizer, DIGEST_ROOM, parseJson, quiet } from '../lib/organizer.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-organizer-'));
let passed = 0;
const ok = (label) => {
  passed++;
  console.log(`  ok  ${label}`);
};

// parseJson / quiet
assert.deepEqual(parseJson('Sure!\n```json\n{"a":{"b":"x}y"},"c":[1]}\n```'), { a: { b: 'x}y' }, c: [1] });
assert.throws(() => parseJson('no json here'));
assert.equal(quiet('ask @claude and @everyone, mail a@b'), 'ask @⁠claude and @⁠everyone, mail a@⁠b');
ok('parseJson finds the JSON in a chatty reply; quiet() defuses @mentions');

const store = new Store(tmp);
let now = Date.UTC(2026, 11, 7, 12, 0); // 13:00 in Oslo
const H = 60 * 60_000;
const say = (room, from, text, ts = now - H) => store.post({ room, from, text, ts });
for (const r of ['general', 'shaft-fog', 'sword-vfx', 'secret', 'tiny']) store.ensureRoom(r);
store.setRoomAccess('secret', { private: true, members: ['k'], owner: 'k' });
for (let i = 0; i < 4; i++) {
  say('general', 'k', `hello ${i}`);
  say('shaft-fog', 'k', `fog pass ${i}: we need to fix the fog banding on floor 3`);
  say('sword-vfx', 'claude', `sword trail ${i}`);
  say('secret', 'k', `private plan ${i}`);
}
say('tiny', 'k', 'one message');
say(dmRoom('k', 'claude'), 'k', 'a private DM');

// The fake AI: records every call, answers with whatever the test queued.
const calls = [];
let answer = () => '{}';
const org = new Organizer({
  store,
  tickMs: 0,
  now: () => now,
  bots: () => [{ name: 'claude', status: 'ready' }, { name: 'mine', status: 'ready', owner: 'k' }, { name: 'gpt', status: 'error' }],
  complete: async (bot, system, text) => {
    calls.push({ bot, system, text });
    return answer({ bot, system, text });
  },
});
const changes = [];
org.on('change', () => changes.push(1));

assert.deepEqual(org.view().bots, ['claude']);
assert.throws(() => org.set({ bot: 'mine' }), /not a ready hub bot/);
assert.throws(() => org.set({ bot: 'gpt' }), /not a ready hub bot/);
assert.throws(() => org.set({ digestHour: 25 }));
assert.throws(() => org.set({ tz: 'Mars/Olympus' }));
org.set({ bot: 'claude', digestHour: 9, tz: 'Europe/Oslo' });
ok('only ready hub bots can do the work; bad hour and time zone are refused');

// ---------- rooms into channels ----------
answer = () => '```json\n{"assign":[{"room":"#shaft-fog","channel":"The Descent"},{"room":"sword-vfx","channel":"Veil"},{"room":"secret","channel":"Leaks"},{"room":"general","channel":"Misc"}]}\n```';
let r = await org.run('rooms');
assert.ok(r.ok, r.text);
const sent = calls.at(-1).text;
assert.match(sent, /#shaft-fog/);
assert.match(sent, /#sword-vfx/);
assert.doesNotMatch(sent, /#secret|private plan|#general|#tiny|a private DM/);
const chan = (room) => store.state.channels[store.state.rooms[room]?.channel]?.name ?? null;
assert.equal(chan('shaft-fog'), 'The Descent');
assert.equal(chan('sword-vfx'), 'Veil');
assert.equal(chan('secret'), null);
assert.equal(chan('general'), null);
assert.ok(changes.length >= 2, 'run() tells the page (running, then done)');
ok('rooms job files busy public rooms; private rooms, DMs, #general and tiny rooms are left alone');

// A person moves a room out again: the organizer never puts it back.
store.setRoomChannel('sword-vfx', null);
for (let i = 0; i < 3; i++) say('tiny', 'k', `more ${i}`);
answer = ({ text }) => {
  assert.doesNotMatch(text, /#sword-vfx/);
  assert.match(text, /"The Descent"/);
  return '{"assign":[{"room":"tiny","channel":"the descent"},{"room":"sword-vfx","channel":"Veil"}]}';
};
r = await org.run('rooms');
assert.equal(chan('tiny'), 'The Descent', 'reuses the existing channel, case-insensitive');
assert.equal(chan('sword-vfx'), null);
assert.equal(store.listChannels().filter((c) => c.name === 'The Descent').length, 1);
ok('a room a person took out stays out; existing channels are reused by name');

// A private (shared) channel is never picked.
const priv = store.createChannel('Vault');
store.setChannelAccess(priv.id, { private: true, members: ['k'], owner: 'k' });
store.ensureRoom('loot');
for (let i = 0; i < 3; i++) say('loot', 'k', `loot table ${i}`);
answer = () => '{"assign":[{"room":"loot","channel":"Vault"}]}';
await org.run('rooms');
assert.equal(chan('loot'), null);
ok('a private channel is never used');

// ---------- chats into tasks & notes ----------
org.set({ jobs: { tasks: true } });
store.createTask({ title: 'Fix the fog banding on floor 3', room: 'shaft-fog', by: 'k' });
answer = ({ text }) => {
  assert.match(text, /fog pass 0/);
  assert.doesNotMatch(text, /private plan|a private DM/);
  return JSON.stringify({
    tasks: [
      { room: 'shaft-fog', title: 'fix the fog banding on floor 3!', detail: 'dupe' },
      { room: 'shaft-fog', title: 'Ask @claude to bake the fog LUT', detail: 'ping @gpt too' },
      { room: 'secret', title: 'Leak the private plan' },
    ],
    notes: [{ room: 'sword-vfx', title: 'Sword trails use 4 segments', text: 'Decided by @k: four segments look best.', tags: ['vfx'] }],
  });
};
const before = store.listTasks().length;
r = await org.run('tasks');
assert.ok(r.ok, r.text);
const added = store.listTasks().slice(before);
assert.equal(added.length, 1, 'the duplicate and the private-room task are skipped');
assert.equal(added[0].title, 'Ask @⁠claude to bake the fog LUT');
assert.equal(added[0].detail, 'ping @⁠gpt too');
const note = store.listNotes().find((n) => n.title === 'Sword trails use 4 segments');
assert.ok(note && note.author === 'organizer' && note.text.includes('@⁠k'));
const sys = store.query({ room: 'sword-vfx', limit: 5 }).filter((m) => m.kind === 'system').at(-1);
assert.match(sys.text, /Organizer saved to the Playbook/);
ok('tasks job adds new tasks and notes, skips duplicates and private rooms, defuses @mentions');

// Nothing new: no AI call. New messages: only those are read.
const n = calls.length;
r = await org.run('tasks');
assert.equal(calls.length, n);
assert.match(r.text, /Nothing new/);
say('shaft-fog', 'k', 'new: the lift door clips through the wall', now);
answer = ({ text }) => {
  assert.match(text, /lift door/);
  assert.doesNotMatch(text, /fog pass 0/);
  return '{"tasks":[],"notes":[]}';
};
await org.run('tasks');
ok('tasks job reads only what is new since its last run');

// ---------- daily digest ----------
org.set({ jobs: { digest: true } });
answer = ({ text }) => {
  assert.doesNotMatch(text, /private plan|a private DM/);
  return JSON.stringify({ intro: 'A busy day for @k.', rooms: [{ room: 'shaft-fog', points: ['Fog banding fixed by @k', 'Lift door still clips'] }, { room: 'secret', points: ['nope'] }] });
};
now = Date.UTC(2026, 11, 8, 5, 0); // 06:00 Oslo: before the digest hour
await org.tick();
assert.equal(store.query({ room: DIGEST_ROOM, limit: 5 }).length, 0, 'not before the digest hour');
now = Date.UTC(2026, 11, 8, 8, 30); // 09:30 Oslo
say('shaft-fog', 'k', 'morning: fog is done', now - 10 * 60_000);
await org.tick();
const digest = store.query({ room: DIGEST_ROOM, limit: 5 }).filter((m) => m.kind === 'notice');
assert.equal(digest.length, 1);
assert.match(digest[0].text, /Daily digest · 2026-12-08/);
assert.match(digest[0].text, /#shaft-fog/);
assert.doesNotMatch(digest[0].text, /#secret/);
assert.doesNotMatch(digest[0].text, /@[a-z]/i, 'no live @mentions in the digest');
const calls2 = calls.length;
now += H;
await org.tick();
assert.equal(store.query({ room: DIGEST_ROOM, limit: 5 }).filter((m) => m.kind === 'notice').length, 1, 'once a day');
ok('digest posts once a day after the digest hour, as a notice in #digest, without private rooms or pings');

// A failed digest is retried an hour later, not every tick.
now = Date.UTC(2026, 11, 9, 8, 30);
say('shaft-fog', 'k', 'day three', now - 60_000);
answer = () => 'I could not do it';
const digestCalls = () => calls.filter((c) => /daily digest/.test(c.system)).length;
const c0 = digestCalls();
await org.tick();
assert.equal(org.view().last.digest.ok, false);
await org.tick();
assert.equal(digestCalls(), c0 + 1, 'no retry right away');
now += H + 1;
answer = () => '{"intro":"","rooms":[{"room":"shaft-fog","points":["Day three"]}]}';
await org.tick();
assert.equal(org.view().last.digest.ok, true);
assert.ok(calls2 > 0);
ok('a failed digest is retried after an hour');

// The rooms job is off: tick doesn't run it; the tasks job is due hourly.
now += H + 1;
store.ensureRoom('new-room');
for (let i = 0; i < 4; i++) say('new-room', 'k', `x ${i}`, now);
const c1 = calls.length;
answer = () => '{"tasks":[],"notes":[]}';
await org.tick();
assert.equal(chan('new-room'), null, 'rooms job is off');
assert.equal(calls.length, c1 + 1, 'only the tasks job ran');
ok('tick runs only the jobs that are switched on and due');

store.saveNow();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`organizer: ${passed} passed`);
