// Shared rooms: two hubs (two "PCs") sync one room through a shared folder.
// Checks messages, images, Playbook notes, tasks, edits, deletes, no echoes, leaving, and that the
// invite code and sync state hold no secrets.
//   CROSSTALK_SYNC_TEST_REPO=owner/name node test/sync.js   runs the same checks through a GitHub repository
//   (uses this PC's GitHub sign-in; the repository is created private if it is yours and missing).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-sync-'));
const relay = path.join(tmp, 'OneDrive', 'Crosstalk shared');
const GH = process.env.CROSSTALK_SYNC_TEST_REPO || '';
const relaySpec = GH ? { k: 'gh', repo: GH } : { k: 'dir', dir: relay };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (label) => console.log(`  ok ${++passed} - ${label}`);
async function until(fn, ms = GH ? 120000 : 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(150);
  }
}

function startHub(name, port) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ humanName: name, bots: [] }));
  const env = { ...process.env, CROSSTALK_PORT: String(port), CROSSTALK_DATA: path.join(dir, 'data'), CROSSTALK_CONFIG: path.join(dir, 'agents.json'), CROSSTALK_ACCOUNTS_DIR: path.join(dir, 'accounts'), CROSSTALK_UPDATE_URL: '', CROSSTALK_ENV_FILE: path.join(dir, '.env') };
  const proc = spawn(process.execPath, [path.join(root, 'server.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const base = `http://127.0.0.1:${port}`;
  const api = async (p, body) => {
    const res = await fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) throw new Error(`${p}: ${data.error}`);
    return data;
  };
  return { name, proc, base, api, dir };
}

const PORT = 7400 + Math.floor(Math.random() * 90); // B uses PORT + 100: both stay clear of 7777
const A = startHub('alice', PORT);
const B = startHub('bob', PORT + 100);
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const msgs = (h, room = 'proj') => h.api(`/api/messages?room=${room}&limit=100`);
const GIF = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
const upload = (h, name, slot, type, buf) => fetch(`${h.base}/api/profile/image?name=${name}&slot=${slot}`, { method: 'POST', headers: { 'content-type': type }, body: buf });

try {
  await until(() => A.api('/api/state'));
  await until(() => B.api('/api/state'));

  // Alice's room already has a message, a note and a task before it is shared
  await A.api('/api/rooms', { name: 'proj', topic: 'Game plan' });
  await A.api('/api/messages', { room: 'proj', text: 'hello from alice' });
  const note = await A.api('/api/notes', { title: 'Plan', text: 'step one', room: 'proj' });
  await A.api('/api/notes', { title: 'Elsewhere', text: 'not shared', room: 'general' });
  const task = await A.api('/api/tasks', { title: 'Draw the map', room: 'proj' });

  const sh = await A.api('/api/share', { room: 'proj', relay: relaySpec });
  assert.match(sh.code, /^CT1-/);
  const inv = JSON.parse(Buffer.from(sh.code.slice(4), 'base64url').toString());
  assert.deepEqual(inv.r, relaySpec);
  assert.ok(!/token|pat_|password/i.test(JSON.stringify(inv)));
  ok('alice shares #proj and gets an invite code with no secrets in it');

  const j = await B.api('/api/share/join', { code: sh.code, name: 'bob' });
  assert.equal(j.room, 'proj');
  const got = await until(async () => (await msgs(B)).find((m) => m.text === 'hello from alice'));
  assert.equal(got.via, 'alice');
  assert.equal(got.from, 'alice');
  ok('bob joins and gets the history (marked via alice)');

  await until(async () => (await B.api('/api/state')).notes.find((n) => n.title === 'Plan' && n.room === 'proj'));
  const bs = await B.api('/api/state');
  assert.ok(!bs.notes.some((n) => n.title === 'Elsewhere'), 'only notes of the shared room travel');
  const bt = await until(async () => (await B.api('/api/state')).tasks.find((t) => t.title === 'Draw the map'));
  assert.equal(bt.room, 'proj');
  ok("bob gets the room's Playbook note and task (not notes of other rooms)");

  // Bob answers with a picture
  const bm = await B.api('/api/messages', { room: 'proj', text: 'hi alice, see the sketch', images: [{ name: 'sketch.png', data: PNG }] });
  const am = await until(async () => (await msgs(A)).find((m) => m.text === 'hi alice, see the sketch'));
  assert.equal(am.via, 'bob');
  assert.equal(am.attachments[0].id, bm.attachments[0].id);
  const img = await fetch(`${A.base}/files/${am.attachments[0].id}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  ok('bob → alice: message and image arrive');

  // edits both ways
  await B.api('/api/notes', { id: note.id, text: 'step one, then step two' });
  await until(async () => (await A.api('/api/state')).notes.find((n) => n.id === note.id && n.text === 'step one, then step two'));
  await A.api('/api/tasks/update', { id: task.id, status: 'done' });
  await until(async () => (await B.api('/api/state')).tasks.find((t) => t.id === bt.id && t.status === 'done'));
  ok('a note edited by bob and a task finished by alice update on the other PC');

  const bTask = await B.api('/api/tasks', { title: 'Write dialogue', room: 'proj' });
  await until(async () => (await A.api('/api/tasks?room=proj')).find((t) => t.title === 'Write dialogue'));
  await B.api('/api/tasks/delete', { id: bTask.id });
  await until(async () => !(await A.api('/api/tasks?room=proj')).some((t) => t.title === 'Write dialogue'));
  await A.api('/api/notes/delete', { id: note.id });
  await until(async () => !(await B.api('/api/state')).notes.some((n) => n.id === note.id));
  ok('new tasks and deletes of notes and tasks sync');

  // nothing bounces back: each PC has exactly one copy of each message
  await sleep(GH ? 30000 : 4000);
  for (const h of [A, B]) {
    const texts = (await msgs(h)).filter((m) => m.kind === 'chat').map((m) => m.text);
    assert.deepEqual(texts.sort(), ['hello from alice', 'hi alice, see the sketch'], `${h.name} has duplicates: ${texts}`);
  }
  ok('no echoes or duplicates after several sync rounds');

  const aState = await A.api('/api/state');
  assert.deepEqual(aState.shares[0].peers.map((p) => p.name), ['bob']);
  if (!GH) {
    const files = fs.readdirSync(path.join(relay, 'shares', sh.sid));
    assert.equal(files.filter((f) => /^[a-f0-9]{8}$/.test(f)).length, 2);
  }
  ok('alice sees bob as a member; each PC writes only its own folder in the relay');

  // profiles: an animated GIF picture, a PNG banner, a display name; bad files refused
  let res = await upload(A, 'alice', 'avatar', 'image/gif', GIF);
  assert.equal(res.status, 200);
  const gifId = (await res.json()).avatar;
  assert.match(gifId, /\.gif$/);
  res = await upload(A, 'alice', 'banner', 'image/png', Buffer.from(PNG.split(',')[1], 'base64'));
  assert.equal(res.status, 200);
  await A.api('/api/profile', { name: 'alice', display: 'Alice A.', about: 'Level designer', color: '#ff6fa3' });
  const ap = (await A.api('/api/state')).profiles.alice;
  assert.equal(ap.avatar, gifId);
  assert.equal(ap.display, 'Alice A.');
  const gif = await fetch(`${A.base}/files/${gifId}`);
  assert.equal(gif.headers.get('content-type'), 'image/gif');
  assert.equal((await upload(A, 'alice', 'avatar', 'image/png', Buffer.from('not a picture at all, just text'))).status, 400);
  assert.equal((await upload(A, 'nobody-here', 'avatar', 'image/gif', GIF)).status, 404);
  // a profile picture can also be a short video; a fake one is refused
  const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64, 1)]);
  res = await upload(B, 'bob', 'avatar', 'video/mp4', MP4);
  assert.equal(res.status, 200);
  const vidId = (await res.json()).avatar;
  assert.match(vidId, /\.mp4$/);
  assert.equal((await B.api('/api/state')).profiles.bob.avatar, vidId);
  assert.equal((await upload(B, 'bob', 'avatar', 'video/mp4', Buffer.alloc(64, 1))).status, 400);
  await B.api('/api/profile', { name: 'bob', avatar: '' });
  ok('profile: GIF picture, banner, display name and about saved; MP4 picture too; non-media and unknown names refused');

  const bp = await until(async () => (await B.api('/api/state')).shares[0]?.peers.find((p) => p.profile?.avatar === gifId && p.profile.banner)?.profile);
  assert.equal(bp.display, 'Alice A.');
  assert.equal((await fetch(`${B.base}/files/${gifId}`)).headers.get('content-type'), 'image/gif');
  ok("bob's hub gets alice's profile through the shared room, GIF included");

  await A.api('/api/profile', { name: 'alice', avatar: '' });
  assert.equal((await fetch(`${A.base}/files/${gifId}`)).status, 404, 'a removed picture is deleted');
  ok('removing a picture deletes its file');

  // people directory: usernames are unique in it, search finds people, an invite adds them to a room
  if (!GH) {
    fs.mkdirSync(path.join(relay, 'people'), { recursive: true });
    fs.writeFileSync(path.join(relay, 'people', 'bob.json'), JSON.stringify({ username: 'bob', owner: 'another-install' }));
    await assert.rejects(B.api('/api/people/setup', { relay: relaySpec }), /already taken/);
    fs.rmSync(path.join(relay, 'people', 'bob.json'));
  }
  await B.api('/api/people/setup', { relay: relaySpec });
  await A.api('/api/people/setup', { relay: relaySpec });
  const found = await until(async () => (await B.api('/api/people?q=ali')).people.find((p) => p.username === 'alice'));
  assert.equal(found.display, 'Alice A.');
  const all = (await A.api('/api/people?q=')).people;
  assert.ok(all.some((p) => p.username === 'bob' && !p.me) && all.some((p) => p.username === 'alice' && p.me));
  await assert.rejects(A.api('/api/profile/username', { username: 'bob' }), /already taken/);
  ok('people directory: search by username or name; a username taken by another install is refused');

  await A.api('/api/rooms', { name: 'art' });
  await A.api('/api/messages', { room: 'art', text: 'welcome to art' });
  await A.api('/api/people/invite', { username: 'bob', room: 'art' });
  const invite = await until(async () => (await B.api('/api/state')).people.invites.find((i) => i.room === 'art' && i.from === 'alice'));
  const ans = await B.api('/api/people/answer', { id: invite.id, accept: true });
  assert.equal(ans.joined, 'art');
  await until(async () => (await msgs(B, 'art')).find((m) => m.text === 'welcome to art'));
  assert.equal((await B.api('/api/state')).people.invites.length, 0);
  ok('alice adds @bob to #art: the invite reaches him, he joins and gets the room');

  // a hub restart keeps syncing (state on disk), and catches up on what was said while it was off
  B.proc.kill();
  await sleep(500);
  await A.api('/api/messages', { room: 'proj', text: 'while bob was away' });
  const B2 = startHub('bob', PORT + 100);
  await until(() => B2.api('/api/state'));
  await until(async () => (await msgs(B2)).find((m) => m.text === 'while bob was away'));
  ok('after a restart bob catches up on what was said while his hub was off');

  await B2.api('/api/share/leave', { room: 'proj' });
  await until(async () => !(await A.api('/api/state')).shares[0].peers.length);
  assert.ok((await B2.api('/api/state')).rooms.some((r) => r.name === 'proj'), 'bob keeps his copy');
  ok('bob stops sharing: he keeps his copy, alice sees he left');

  const syncJson = fs.readFileSync(path.join(A.dir, 'data', 'sync.json'), 'utf8');
  assert.ok(!/token|pat_|password|authorization/i.test(syncJson));
  ok('sync.json holds no tokens');

  // username: saved to this install's .env (the hub uses it after a restart). The hub owner has no name rules:
  // reserved names are fine, and capitals/punctuation are kept as the shown name (the @handle is the plain form).
  assert.equal((await A.api('/api/profile/username', { username: 'everyone' })).username, 'everyone');
  const u = await A.api('/api/profile/username', { username: '@Alicia, A.' });
  assert.equal(u.username, 'aliciaa');
  assert.equal(u.display, 'Alicia, A.');
  assert.match(fs.readFileSync(path.join(A.dir, '.env'), 'utf8'), /^CROSSTALK_HUMAN=aliciaa$/m);
  const prof = (await A.api('/api/state')).profiles.aliciaa;
  assert.equal(prof.about, 'Level designer', 'the profile moves with the username');
  assert.equal(prof.display, 'Alicia, A.', 'shown exactly as typed');
  ok('username change: saved per install, profile follows, owner has no name rules (reserved, capitals, punctuation)');
  B2.proc.kill();
  console.log(`\nsync: all ${passed} checks passed`);
} catch (e) {
  console.error('\nFAILED:', e.stack || e);
  process.exitCode = 1;
} finally {
  A.proc.kill();
  B.proc.kill();
  await sleep(300);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
