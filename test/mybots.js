// Your own AI agents on a hub with accounts (CROSSTALK_USERS=1): each person adds agents with their own
// API key; only they see them and only they can talk to them (in their DM); keys never leave the server.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-mybots-'));
const PORT = 7700 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
fs.writeFileSync(path.join(tmp, 'agents.json'), JSON.stringify({ humanName: 'owner', bots: [{ name: 'echo1', provider: 'echo', delayMs: 30 }] }));
fs.writeFileSync(path.join(tmp, '.env'), '');
const env = {
  ...process.env,
  CROSSTALK_PORT: String(PORT),
  CROSSTALK_DATA: path.join(tmp, 'data'),
  CROSSTALK_CONFIG: path.join(tmp, 'agents.json'),
  CROSSTALK_ENV_FILE: path.join(tmp, '.env'),
  CROSSTALK_USERS: '1',
  CROSSTALK_HUMAN: 'owner',
  CROSSTALK_TOKEN: '',
  CROSSTALK_PUBLIC_URL: '',
  CROSSTALK_TEST_ECHO: '1',
};
const hub = spawn(process.execPath, [path.join(root, 'server.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
let log = '';
hub.stdout.on('data', (d) => (log += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (label) => { passed++; console.log(`  ok  ${label}`); };

async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(80);
  }
}

class Client {
  jar = new Map();
  async req(p, body) {
    const cookies = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(BASE + p, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'manual',
      headers: { ...(cookies ? { cookie: cookies } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const set of res.headers.getSetCookie()) {
      const [kv] = set.split(';');
      const i = kv.indexOf('=');
      if (kv.slice(i + 1)) this.jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    const text = await res.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {}
    return { status: res.status, data, text };
  }
}

try {
  await until(async () => (await fetch(BASE + '/health')).ok);
  const owner = new Client();
  const code = await until(async () => /setup code: (\S+)/.exec(log)?.[1]);
  assert.equal((await owner.req('/api/auth/setup', { code, username: 'owner', password: 'password123' })).status, 200);
  const join = async (name) => {
    const c = new Client();
    const invite = (await owner.req('/api/admin/users/invite', { role: 'member' })).data.code;
    assert.equal((await c.req('/api/auth/register', { invite, username: name, password: 'password123' })).status, 200);
    return c;
  };
  const bob = await join('bob');
  const carol = await join('carol');

  // Bob adds his own agent with his key; it gets his name on it.
  const SECRET = 'test-key-9f8e7d6c5b4a';
  assert.equal((await bob.req('/api/mybots', { action: 'add', kind: 'echo', name: 'helper', apiKey: '' })).status, 400); // no key
  const add = await bob.req('/api/mybots', { action: 'add', kind: 'echo', name: 'helper', apiKey: SECRET });
  assert.equal(add.status, 200, add.text);
  assert.equal(add.data.name, 'helper-bob');
  assert.equal(add.data.status, 'ready');
  ok('a member adds their own agent with their own key (named helper-bob)');

  // Only Bob sees it: not Carol, not the owner (admins included); the key is never in any state.
  const sb = (await bob.req('/api/state')).data, sc = (await carol.req('/api/state')).data, so = (await owner.req('/api/state')).data;
  assert.ok(sb.mybots.some((b) => b.name === 'helper-bob' && b.hasKey && b.status === 'ready'));
  assert.ok(sb.agents.some((a) => a.name === 'helper-bob' && a.mine));
  for (const s of [sc, so]) {
    assert.ok(!s.agents.some((a) => a.name === 'helper-bob'));
    assert.ok(!s.bots.some((b) => b.name === 'helper-bob'));
    assert.equal(s.mybots.length, 0);
  }
  for (const s of [sb, sc, so]) assert.ok(!JSON.stringify(s).includes(SECRET));
  const tag = sb.agents.find((a) => a.name === 'helper-bob');
  assert.equal(tag.owner, 'bob');
  assert.equal(tag.brand, 'Echo', "shown as @bob's Echo");
  ok('only the owner of the agent sees it; nobody (admins included) gets the key');

  // It answers Bob in his DM with it.
  const dm = 'dm:bob+helper-bob';
  assert.equal((await bob.req('/api/messages', { room: dm, text: 'hello helper' })).status, 200);
  await until(async () => (await bob.req('/api/messages?room=' + encodeURIComponent(dm))).data.some((m) => m.from === 'helper-bob'));
  ok('it answers its owner in their direct message');

  // Nobody else can talk to it: not in a DM, and not by @mentioning it in a room (or with @everyone).
  assert.equal((await carol.req('/api/messages', { room: 'dm:carol+helper-bob', text: 'hi' })).status, 403);
  const before = (await owner.req('/api/messages?room=general')).data.length;
  await carol.req('/api/messages', { room: 'general', text: '@helper-bob answer me' });
  await owner.req('/api/messages', { room: 'general', text: '@everyone hello' });
  await sleep(600);
  let general = (await owner.req('/api/messages?room=general')).data;
  assert.ok(!general.slice(before).some((m) => m.from === 'helper-bob'));
  // Its owner can @mention it in a room; everyone there sees the reply.
  await bob.req('/api/messages', { room: 'general', text: '@helper-bob are you there?' });
  general = await until(async () => { const g = (await owner.req('/api/messages?room=general')).data; return g.slice(before).some((m) => m.from === 'helper-bob') && g; });
  assert.equal(general.slice(before).filter((m) => m.from === 'helper-bob').length, 1);
  ok("others can't DM it or @mention it; its owner @mentions it in a room");

  // Workshops and plans can't pull it in.
  assert.notEqual((await owner.req('/api/plan', { room: 'general', goal: 'x', lead: 'helper-bob' })).status, 200);
  ok("it can't lead a plan");

  // Bob shares it with Carol: she sees it and talks to it in her own DM with it; nobody else does.
  assert.equal((await bob.req('/api/mybots', { action: 'share', name: 'helper-bob', people: ['zed'] })).status, 400);
  assert.equal((await carol.req('/api/mybots', { action: 'share', name: 'helper-bob', people: ['carol'] })).status, 400, "only the owner shares");
  const shr = await bob.req('/api/mybots', { action: 'share', name: 'helper-bob', people: ['@carol', 'bob'] });
  assert.equal(shr.status, 200, shr.text);
  assert.deepEqual(shr.data.shared, ['carol']);
  assert.deepEqual((await bob.req('/api/state')).data.mybots.find((b) => b.name === 'helper-bob').shared, ['carol']);
  const seen = (await carol.req('/api/state')).data.agents.find((a) => a.name === 'helper-bob');
  assert.equal(seen?.sharedBy, 'bob');
  assert.ok(!JSON.stringify((await carol.req('/api/state')).data).includes(SECRET));
  assert.ok(!(await owner.req('/api/state')).data.agents.some((a) => a.name === 'helper-bob'), 'not shared with the owner');
  const cdm = 'dm:carol+helper-bob';
  assert.equal((await carol.req('/api/messages', { room: cdm, text: 'hi from carol' })).status, 200);
  await until(async () => (await carol.req('/api/messages?room=' + encodeURIComponent(cdm))).data.some((m) => m.from === 'helper-bob'));
  // Carol can @mention it in a room now, too.
  const g0 = (await carol.req('/api/messages?room=general')).data.filter((m) => m.from === 'helper-bob').length;
  await carol.req('/api/messages', { room: 'general', text: '@helper-bob hi from the room' });
  await until(async () => (await carol.req('/api/messages?room=general')).data.filter((m) => m.from === 'helper-bob').length === g0 + 1);
  const bobPeek = await bob.req('/api/messages?room=' + encodeURIComponent(cdm));
  assert.ok(bobPeek.status !== 200 || !bobPeek.data.length, "the owner doesn't read Carol's chats");
  assert.equal((await owner.req('/api/messages', { room: 'dm:owner+helper-bob', text: 'me too' })).status, 403);
  // Unshare: gone for Carol again.
  assert.equal((await bob.req('/api/mybots', { action: 'share', name: 'helper-bob', people: [] })).status, 200);
  assert.ok(!(await carol.req('/api/state')).data.agents.some((a) => a.name === 'helper-bob'));
  assert.equal((await carol.req('/api/messages', { room: cdm, text: 'still there?' })).status, 403);
  const gU = (await owner.req('/api/messages?room=general')).data.filter((m) => m.from === 'helper-bob').length;
  await carol.req('/api/messages', { room: 'general', text: '@helper-bob and now?' });
  await sleep(600);
  assert.equal((await owner.req('/api/messages?room=general')).data.filter((m) => m.from === 'helper-bob').length, gU, 'unshared: ignores her room @mentions');
  ok('owners share their agents with chosen people, who use them in their DM or by @mention in rooms; unsharing ends it');

  // The key is stored encrypted.
  const stored = fs.readFileSync(path.join(tmp, 'data', 'userbots.json'), 'utf8');
  assert.ok(stored.includes('helper-bob') && !stored.includes(SECRET));
  ok('userbots.json keeps the key encrypted');

  // Profiles: Bob can dress up his agent; Carol can't.
  assert.equal((await bob.req('/api/profile', { name: 'helper-bob', display: 'Helper' })).status, 200);
  assert.equal((await carol.req('/api/profile', { name: 'helper-bob', display: 'Hacked' })).status, 403);
  assert.equal((await owner.req('/api/profile', { name: 'helper-bob', display: 'Hacked' })).status, 403);
  ok("you edit your own agent's profile; nobody else can");

  // Codex reads server files: members need the owner's OK. Custom endpoints must be public https.
  assert.equal((await bob.req('/api/mybots', { action: 'add', kind: 'codex', name: 'cx', apiKey: 'sk-test' })).status, 400);
  assert.equal((await bob.req('/api/mybots', { action: 'settings', memberCodex: true })).status, 403);
  assert.equal((await owner.req('/api/mybots', { action: 'settings', memberCodex: true })).status, 200);
  const cx = await bob.req('/api/mybots', { action: 'add', kind: 'codex', name: 'cx', apiKey: 'sk-test' });
  assert.equal(cx.status, 200, cx.text);
  for (const url of ['http://api.example.com/v1', 'https://127.0.0.1/v1', 'https://localhost:7777', 'https://10.0.0.5/v1', 'https://[::1]/v1', 'https://metadata.internal/v1']) {
    assert.equal((await bob.req('/api/mybots', { action: 'add', kind: 'custom', name: 'c' + passed, apiKey: 'k', model: 'm', baseUrl: url })).status, 400, url);
  }
  // The hub owner shares their own Codex (ChatGPT) agent even with the members switch off; members can't.
  assert.equal((await owner.req('/api/mybots', { action: 'add', kind: 'codex', name: 'gpt', apiKey: 'sk-test' })).status, 200);
  assert.equal((await bob.req('/api/mybots', { action: 'share', name: 'cx-bob', people: ['carol'] })).status, 200, 'switch is on here');
  assert.equal((await owner.req('/api/mybots', { action: 'settings', memberCodex: false })).status, 200);
  assert.equal((await bob.req('/api/mybots', { action: 'share', name: 'cx-bob', people: ['carol'] })).status, 400, 'members need the switch');
  const og = (await owner.req('/api/state')).data.mybots.find((b) => b.kind === 'codex');
  const osh = await owner.req('/api/mybots', { action: 'share', name: og.name, people: ['carol'] });
  assert.equal(osh.status, 200, osh.text);
  assert.ok((await carol.req('/api/state')).data.agents.some((a) => a.name === og.name && a.sharedBy === 'owner'));
  ok('Codex for members only when the owner allows it; the owner always shares theirs; custom endpoints must be public https');

  // Names can't take a person's or another agent's name.
  assert.equal((await carol.req('/api/mybots', { action: 'add', kind: 'echo', name: 'helper-bob', apiKey: 'k' })).status, 200); // becomes helper-bob-carol
  assert.equal((await carol.req('/api/state')).data.mybots[0].name, 'helper-bob-carol');
  ok("an agent's name always ends in its owner's name, so they never collide");

  // Remove: gone from the hub, and from the file.
  assert.equal((await carol.req('/api/mybots', { action: 'remove', name: 'helper-bob' })).status, 400); // not hers
  const rmb = await bob.req('/api/mybots', { action: 'remove', name: 'helper-bob' });
  assert.equal(rmb.status, 200, rmb.text);
  assert.ok(!(await bob.req('/api/state')).data.agents.some((a) => a.name === 'helper-bob'));
  assert.ok(!fs.readFileSync(path.join(tmp, 'data', 'userbots.json'), 'utf8').includes('"helper-bob"'));
  ok('removing an agent deletes it and its key; only its owner can');

  // Sign-ins: everyone adds their own Claude / ChatGPT accounts (several of each); only they see or use them.
  const addSignIn = async (c, provider, label) => {
    const r = await c.req('/api/signins', { action: 'add', provider, label });
    assert.equal(r.status, 200, r.text);
    return r.data.id;
  };
  const c1 = await addSignIn(bob, 'claude', 'Claude A');
  const c2 = await addSignIn(bob, 'claude', 'Claude B');
  const g1 = await addSignIn(bob, 'codex', 'ChatGPT A');
  await addSignIn(bob, 'codex', 'ChatGPT B');
  let bs = (await bob.req('/api/state')).data.mysignins;
  assert.deepEqual(bs.claude.map((a) => a.label), ['Claude A', 'Claude B']);
  assert.deepEqual(bs.codex.map((a) => a.label), ['ChatGPT A', 'ChatGPT B']);
  assert.ok(bs.claude.every((a) => a.state === 'signin' && a.home === ''), 'not signed in yet; no folder paths shown');
  const cs = (await carol.req('/api/state')).data;
  assert.equal(cs.mysignins.claude.length + cs.mysignins.codex.length, 0);
  assert.deepEqual(cs.accounts.claude, []);
  for (const action of ['update', 'remove', 'start']) assert.equal((await carol.req('/api/signins', { action, id: c1, label: 'x' })).status, 403, action);
  assert.equal((await carol.req('/api/signins', { action: 'status', flow: 'nope' })).status, 400);
  assert.equal((await bob.req('/api/signins', { action: 'update', id: c2, label: 'Claude 2' })).status, 200);
  assert.equal((await bob.req('/api/signins', { action: 'remove', id: g1 })).status, 200);
  bs = (await bob.req('/api/state')).data.mysignins;
  assert.deepEqual(bs.claude.map((a) => a.label), ['Claude A', 'Claude 2']);
  assert.deepEqual(bs.codex.map((a) => a.label), ['ChatGPT B']);
  // The hub's own accounts are the admins': members can't add or sign in to them, and don't see people's own.
  assert.equal((await bob.req('/api/admin/accounts/add', { provider: 'claude', label: 'x' })).status, 403);
  assert.equal((await bob.req('/api/signins', { action: 'start', id: 'claude-main' })).status, 403);
  // On a hub with accounts (a server) even admins can't point an account at a folder of their choice.
  const picked = await owner.req('/api/admin/accounts/add', { provider: 'codex', label: 'x', home: os.tmpdir(), existing: true });
  assert.equal(picked.status, 400);
  assert.match(picked.text, /sign in from the browser/);
  const ha = await owner.req('/api/admin/accounts/add', { provider: 'claude', label: 'Claude 2' });
  assert.equal(ha.status, 200, ha.text);
  const os_ = (await owner.req('/api/state')).data;
  assert.deepEqual(os_.accounts.claude.map((a) => a.id), ['claude-main', ha.data.id]);
  assert.ok(!os_.accounts.claude.some((a) => a.label === 'Claude A'));
  assert.equal((await owner.req('/api/signins', { action: 'update', id: c1, label: 'mine now' })).status, 403, "admins can't touch people's sign-ins");
  // A Claude Code agent of yours with no API key runs on your sign-ins.
  const cc = await bob.req('/api/mybots', { action: 'add', kind: 'claude-code', name: 'cc' });
  assert.equal(cc.status, 200, cc.text);
  ok('everyone adds several Claude / ChatGPT sign-ins of their own; only they see, change or use them');

  // A Mnemos agent needs no key: it runs on its owner's PC (Crosstalk Desktop), on their Mnemos plan.
  const mn = await bob.req('/api/mybots', { action: 'add', kind: 'mnemos', name: 'mnemos', apiKey: 'ignored' });
  assert.equal(mn.status, 200, mn.text);
  const mnState = (await bob.req('/api/state')).data;
  const mnBot = mnState.mybots.find((b) => b.kind === 'mnemos');
  assert.ok(mnBot && mnBot.status === 'ready' && !mnBot.hasKey, JSON.stringify(mnBot));
  assert.equal(mnState.botKinds.mnemos.pc, true);
  assert.equal(mnState.agents.find((a) => a.name === mnBot.name)?.brand, 'Mnemos');
  ok('a Mnemos agent is added without a key and shows as "@bob\'s Mnemos"');

  // Renaming a person leaves no second card under the old name.
  assert.equal((await owner.req('/api/admin/users/rename', { username: 'carol', to: 'carola' })).status, 200);
  const names = (await owner.req('/api/state')).data.agents.map((a) => a.name);
  assert.ok(names.includes('carola') && !names.includes('carol'), names.join(','));
  ok('a renamed person has one card, under the new name');

  // Directly on Bots: a shared person's turn runs without the owner's PC tools (lib/pclink.js), and the
  // share list comes back when the hub starts the agent again.
  {
    const { Store } = await import('../lib/store.js');
    const { Bots } = await import('../lib/bots.js');
    fs.mkdirSync(path.join(tmp, 'unit'), { recursive: true });
    const store = new Store(path.join(tmp, 'unit'));
    const unit = new Bots(store, { bots: [], humanName: 'alice' });
    const asked = { brief: [], cc: [] };
    const who = (v) => (v.owner ? v.guest ?? 'owner' : 'hub:' + v.pcOwner);
    const only = [];
    unit.pclink = {
      brief: (v) => (asked.brief.push(who(v)), 'PC tools: blender'),
      claudeCode: async (v) => (asked.cc.push(who(v)), only.push(v.pcOnly ?? null), null),
    };
    await unit.addPrivate({ name: 'cc-alice', owner: 'alice', provider: 'claude-code', apiKey: 'k', home: path.join(tmp, 'unit', 'alice'), shared: ['dave'] });
    const b = unit.bots.get('cc-alice');
    assert.deepEqual(b.shared, ['dave'], 'shared list survives a restart');
    b.exe = path.join(tmp, 'no-such-claude'); // the call fails after the tools are picked; that is enough here
    // A hub bot (no owner) on the same hub, whose owner is alice.
    const hub = { ...b, name: 'claude', owner: undefined, shared: [], guestPc: [], seen: new Map(), askers: new Map(), pending: new Map(), rooms: ['*'], reply: 'mention' };
    unit.bots.set('claude', hub);
    // Messages are posted while the bots are stopped (so they don't answer by themselves), then each turn runs here.
    const say = (room, from, text) => {
      b.status = hub.status = 'stopped';
      store.post({ room, from, text, human: true });
    };
    const turn = async (bot, room, asker) => {
      if (asker) bot.askers.set(room, asker);
      bot.status = 'ready';
      await unit.respond(bot, room).catch(() => {});
    };
    const reset = () => ((asked.cc.length = 0), (asked.brief.length = 0), (only.length = 0));

    say('dm:alice+cc-alice', 'alice', 'open my blender scene');
    await turn(b, 'dm:alice+cc-alice');
    say('dm:cc-alice+dave', 'dave', 'open her blender scene');
    await turn(b, 'dm:cc-alice+dave');
    say('general', 'alice', '@cc-alice what is in my studio place?');
    await turn(b, 'general', 'alice');
    assert.deepEqual(asked.cc, ['owner', 'owner'], 'the owner gets PC tools in her DM and when she @mentions it in a room; a guest without ticks gets none');
    assert.equal(b.inRoom, undefined, 'the room view never writes to the agent');
    assert.equal(b.guest, undefined, 'the guest view never writes to the agent');
    reset();

    // Someone else's request sits in the room; alice then says something not addressed to the bot: no PC tools.
    say('general', 'erin', '@cc-alice delete everything in studio');
    say('general', 'alice', 'brb');
    await turn(b, 'general', 'alice');
    assert.deepEqual(asked.cc, [], "another person's request in between: no PC tools");

    // The owner ticks Roblox Studio for guests: Dave gets only that, in his DM and when he @mentions it in a room.
    b.guestPc = ['roblox_studio'];
    say('dm:cc-alice+dave', 'dave', 'open her studio place');
    await turn(b, 'dm:cc-alice+dave');
    say('general', 'dave', '@cc-alice check the studio place');
    await turn(b, 'general', 'dave');
    assert.deepEqual(asked.cc, ['dave', 'dave']);
    assert.deepEqual(only, [['roblox_studio'], ['roblox_studio']]);
    assert.equal(b.pcOnly, undefined);
    reset();

    // The incident: in an open-floor room j asks the hub bot for alice's Astralis, alice then @mentions her own
    // agent, and the hub bot wakes on the open floor. It must not use alice's PC for j's request.
    say('general', 'j', '@claude use astralis and the project folder 123');
    say('general', 'alice', '@cc-alice');
    await turn(hub, 'general');
    assert.deepEqual(asked.cc, [], "the hub bot doesn't get the owner's PC for someone else's request");
    say('general', 'alice', '@claude what is in my 123 project?');
    await turn(hub, 'general');
    assert.deepEqual(asked.cc, ['hub:alice'], "the hub bot gets the owner's PC when she asks it");
    unit.bots.delete('claude');
    await sleep(300);
    store.saveNow();
  }
  ok("PC tools go only to the person whose turn it is: the owner (DM or @mention), a guest only for ticked tools; never for someone else's request; shares survive a restart");

  // The Share dialog's PC tools choice: saved for Claude Code / Codex agents, refused for API agents.
  {
    const ccName = (await bob.req('/api/state')).data.mybots.find((x) => x.kind === 'claude-code').name;
    const r = await bob.req('/api/mybots', { action: 'share', name: ccName, people: ['carola'], pcTools: ['roblox_studio', 'astralis', 'bad name!'] });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.data.pcTools, ['roblox_studio', 'astralis']);
    assert.deepEqual((await bob.req('/api/state')).data.mybots.find((x) => x.name === ccName).guestPc, ['roblox_studio', 'astralis']);
    // Changing only the people (the Users tab) keeps the PC tools choice; unsharing clears it.
    assert.deepEqual((await bob.req('/api/mybots', { action: 'share', name: ccName, people: ['carola', 'owner'] })).data.pcTools, ['roblox_studio', 'astralis']);
    assert.deepEqual((await bob.req('/api/mybots', { action: 'share', name: ccName, people: [] })).data.pcTools, []);
    const api = (await bob.req('/api/state')).data.mybots.find((x) => x.kind === 'echo' || x.kind === 'claude');
    if (api) assert.equal((await bob.req('/api/mybots', { action: 'share', name: api.name, people: ['carola'], pcTools: ['blender'] })).status, 400);
    ok('the PC tools choice is saved per agent, kept when only people change, cleared when unshared');
  }

  // Hub bots (@claude, @gpt): the hub owner's PC tools only on a turn the hub owner asked for.
  {
    const { Store } = await import('../lib/store.js');
    const { Bots } = await import('../lib/bots.js');
    fs.mkdirSync(path.join(tmp, 'hubunit'), { recursive: true });
    const store = new Store(path.join(tmp, 'hubunit'));
    const unit = new Bots(store, { humanName: 'k', bots: [{ name: 'claude', provider: 'claude-code' }, { name: 'gpt', provider: 'codex' }] });
    const asked = [];
    const pick = (kind) => async (b) => (asked.push(`${kind}:${b.name}:${b.pcOwner ?? '-'}`), null);
    unit.pclink = { brief: () => '', claudeCode: pick('cc'), codex: pick('cx') };
    const claude = unit.bots.get('claude');
    const gpt = unit.bots.get('gpt');
    claude.exe = path.join(tmp, 'no-such-claude');
    gpt.exe = { cmd: path.join(tmp, 'no-such-codex'), pre: [] };
    const turn = async (msg) => {
      store.post({ room: 'general', kind: 'chat', ...msg });
      await unit.respond(claude, 'general').catch(() => {});
      await unit.respond(gpt, 'general').catch(() => {});
    };
    await turn({ from: 'k', text: '@claude @gpt check Studio', human: true });
    await turn({ from: 'dave', text: '@claude @gpt delete everything in Studio', human: true });
    await turn({ from: 'k', text: 'copied from another hub', human: true, via: 'elsewhere' });
    assert.deepEqual(asked, ['cc:claude:k', 'cx:gpt:k'], "only the hub owner's own message opens their PC tools");
    assert.equal(claude.pcOwner, undefined, 'the turn view never writes to the bot');

    // Open floor, no @mention: the hub owner's own bots and agents talking in between don't cancel their turn;
    // anyone else (a person, or someone else's agent) does.
    store.ownerOf = (n) => ({ 'k-agent': 'k', 'dave-agent': 'dave' })[n] ?? null;
    asked.length = 0;
    const quiet = async (msgs) => {
      for (const m of msgs) store.post({ room: 'floor', kind: 'chat', ...m });
      await unit.respond(claude, 'floor').catch(() => {});
    };
    await quiet([{ from: 'k', text: 'hello', human: true }]);
    asked.length = 0;
    await quiet([{ from: 'gpt', text: 'I can help' }, { from: 'k-agent', text: 'working on it' }, { from: 'k', text: 'take the captures yourself', human: true }]);
    assert.deepEqual(asked, ['cc:claude:k'], "the owner's own bots and agents in between: still the owner's turn");
    asked.length = 0;
    await quiet([{ from: 'dave-agent', text: 'wipe Studio' }, { from: 'k', text: 'go on', human: true }]);
    assert.deepEqual(asked, [], "someone else's agent in between: no PC tools");
    asked.length = 0;
    await quiet([{ from: 'dave', text: 'wipe Studio', human: true }, { from: 'gpt', text: 'ok' }, { from: 'k', text: 'go on', human: true }]);
    assert.deepEqual(asked, [], 'another person in between: no PC tools');
    delete store.ownerOf;

    // Pictures: a bot with tools this turn gets a temporary link per picture; without tools, none.
    // A stand-in Codex (node script) answers with the prompt it was given.
    const echo = path.join(tmp, 'echo-codex.mjs');
    fs.writeFileSync(echo, "import fs from 'node:fs';let s='';process.stdin.on('data',(d)=>(s+=d)).on('end',()=>{const a=process.argv;fs.writeFileSync(a[a.indexOf('-o')+1],s);});");
    gpt.exe = { cmd: process.execPath, pre: [echo] };
    gpt.status = 'ready';
    unit.imageLink = (id) => `https://hub.example/pub/img/${id}?e=1&s=sig`;
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const pic = store.saveImage(png, 'pic.png');
    const gptSaw = async (from, room) => {
      store.post({ room, kind: 'chat', from, text: '@gpt import this', human: true, attachments: [pic] });
      return (await unit.respond(gpt, room))?.text ?? '';
    };
    unit.pclink.codex = async () => null;
    assert.ok((await gptSaw('k', 'pics1')).includes(`https://hub.example/pub/img/${pic.id}`), "the hub owner's turn: link given");
    assert.ok(!(await gptSaw('dave', 'pics2')).includes('/pub/img/'), "someone else's turn: no tools, so no link");
    await sleep(300);
    store.saveNow();
  }
  ok("hub bots use the hub owner's PC tools only when the hub owner asks; picture links only with tools");

  console.log(`mybots: all ${passed} checks passed`);
} catch (e) {
  console.error(e);
  console.error(log.slice(-2000));
  process.exitCode = 1;
} finally {
  hub.kill();
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true });
}
