// Accounts test (CROSSTALK_USERS=1): owner setup with the one-time code, login, invites, roles,
// private DMs between people, personal agent keys for MCP, and that nothing works without a login.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-users-'));
const PORT = 7800 + Math.floor(Math.random() * 90);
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
  CROSSTALK_TRUST_PROXY: '1',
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

// A tiny browser: keeps its cookies, and can pretend to come from an address (the hub trusts
// X-Forwarded-For in this test, as it does behind Caddy).
class Client {
  jar = new Map();
  constructor(ip = '') {
    this.ip = ip;
  }
  get cookie() {
    return this.jar.get('ct_session') ? `ct_session=${this.jar.get('ct_session')}` : '';
  }
  async req(p, body, headers = {}) {
    const cookies = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(BASE + p, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'manual',
      headers: { ...(cookies ? { cookie: cookies } : {}), ...(this.ip ? { 'x-forwarded-for': this.ip } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const set of res.headers.getSetCookie()) {
      const [kv] = set.split(';');
      const i = kv.indexOf('=');
      const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (v) this.jar.set(k, v);
      else this.jar.delete(k);
    }
    const text = await res.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {}
    return { status: res.status, data, location: res.headers.get('location'), text };
  }
}
async function mcp(key, method, params, sid) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(key ? { authorization: 'Bearer ' + key } : {}), ...(sid ? { 'mcp-session-id': sid } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: res.status, sid: res.headers.get('mcp-session-id'), data: await res.json().catch(() => ({})) };
}

try {
  await until(async () => (await fetch(BASE + '/health')).ok);
  const anon = new Client();

  // Nothing without a login, even from localhost.
  assert.equal((await anon.req('/api/state')).status, 401);
  assert.equal((await anon.req('/api/messages', { text: 'hi' })).status, 401);
  assert.equal((await mcp('', 'initialize', {})).status, 401);
  const page = await anon.req('/');
  assert.equal(page.status, 302);
  assert.match(page.location, /^\/login/);
  assert.equal((await anon.req('/login')).status, 200);
  ok('everything needs a login; pages redirect to /login');

  // Owner setup with the code from the log.
  const me0 = await anon.req('/api/auth/me');
  assert.equal(me0.status, 401);
  assert.equal(me0.data.setup, true);
  const code = await until(async () => /setup code: (\S+)/.exec(log)?.[1]);
  assert.equal((await anon.req('/api/auth/setup', { code: 'wrong', username: 'owner', password: 'password123' })).status, 400);
  assert.equal((await anon.req('/api/auth/setup', { code, username: 'someone', password: 'password123' })).status, 400);
  const owner = new Client();
  const s = await owner.req('/api/auth/setup', { code, username: 'owner', password: 'password123' });
  assert.equal(s.status, 200, s.data.error);
  assert.ok(owner.cookie.startsWith('ct_session='));
  assert.equal((await anon.req('/api/auth/setup', { code, username: 'owner', password: 'password123' })).status, 400);
  const st = await owner.req('/api/state');
  assert.equal(st.data.human, 'owner');
  assert.equal(st.data.role, 'admin');
  assert.equal(st.data.users, true);
  ok('owner account from the one-time setup code; code works once');

  // Login / logout.
  const again = new Client();
  assert.equal((await again.req('/api/auth/login', { username: 'owner', password: 'nope-nope' })).status, 401);
  assert.equal((await again.req('/api/auth/login', { username: 'owner', password: 'password123' })).status, 200);
  assert.equal((await again.req('/api/state')).status, 200);
  await again.req('/api/auth/logout', {});
  assert.equal((await again.req('/api/state')).status, 401);
  ok('login, wrong password refused, logout ends the session');

  // Invites and members.
  const inv = await owner.req('/api/admin/users/invite', { role: 'member', uses: 1 });
  assert.equal(inv.status, 200);
  const invite = inv.data.code;
  assert.equal((await anon.req('/api/auth/invite?code=' + invite)).data.ok, true);
  const bob = new Client();
  assert.equal((await bob.req('/api/auth/register', { invite, username: 'echo1', password: 'password123' })).status, 400); // a bot's name
  assert.equal((await bob.req('/api/auth/register', { invite, username: 'bob', password: 'short' })).status, 400);
  const reg = await bob.req('/api/auth/register', { invite, username: 'bob', password: 'password123' });
  assert.equal(reg.status, 200, reg.data.error);
  assert.equal((await new Client().req('/api/auth/register', { invite, username: 'carol', password: 'password123' })).status, 400); // used up
  const bst = await bob.req('/api/state');
  assert.equal(bst.data.human, 'bob');
  assert.equal(bst.data.role, 'member');
  ok('invite link makes a member account once; bad names and short passwords refused');

  // Members can chat but not administer.
  const m = await bob.req('/api/messages', { room: 'general', text: 'hello from bob' });
  assert.equal(m.status, 200);
  assert.equal(m.data.from, 'bob');
  assert.equal((await bob.req('/api/admin/overview')).status, 403);
  assert.equal((await bob.req('/api/admin/users')).status, 403);
  assert.equal((await bob.req('/api/channels', { action: 'create', name: 'x' })).status, 403);
  assert.equal((await bob.req('/api/profile', { name: 'owner', display: 'hacked' })).status, 403);
  assert.equal((await bob.req('/api/profile', { display: 'Bob B' })).status, 200);
  ok('members post as themselves, edit only their own profile, no admin');

  // DMs between people are private; the owner cannot read bob ↔ carol either.
  const inv2 = (await owner.req('/api/admin/users/invite', { role: 'member' })).data.code;
  const carol = new Client();
  assert.equal((await carol.req('/api/auth/register', { invite: inv2, username: 'carol', password: 'password123' })).status, 200);
  const dm = (await bob.req('/api/messages', { room: 'dm:bob+carol', text: 'secret' })).data;
  assert.equal(dm.room, 'dm:bob+carol');
  assert.equal((await carol.req('/api/messages?room=' + encodeURIComponent('dm:bob+carol'))).data.some((x) => x.text === 'secret'), true);
  assert.equal((await owner.req('/api/messages?room=' + encodeURIComponent('dm:bob+carol'))).status, 403);
  assert.equal((await owner.req('/api/messages?limit=500')).data.some((x) => x.text === 'secret'), false);
  assert.equal((await owner.req('/api/state')).data.rooms.some((r) => r.name === 'dm:bob+carol'), false);
  assert.equal((await carol.req('/api/state')).data.rooms.some((r) => r.name === 'dm:bob+carol'), true);
  assert.equal((await owner.req('/api/messages', { room: 'dm:bob+carol', text: 'butting in' })).status, 403);
  assert.equal((await bob.req('/api/messages', { room: 'dm:echo1+owner', text: 'pretending' })).status, 403);
  assert.equal((await bob.req('/api/workshop', { room: 'dm:echo1+owner', topic: 'x' })).status, 403);
  ok('DMs between people are private to them, for reading and writing');

  // Members don't get admin details in the live state.
  const bs = (await bob.req('/api/state')).data;
  assert.deepEqual(bs.shares, []);
  assert.deepEqual(bs.accounts.codex, []);
  assert.ok(bs.agents.every((a) => !a.workspace));
  ok('members get no account folders, share codes or agent folders');

  // Personal agent key for MCP.
  const key = (await bob.req('/api/auth/key', {})).data.key;
  assert.match(key, /^ctk_/);
  assert.equal((await mcp('ctk_wrong', 'initialize', {})).status, 401);
  const init = await mcp(key, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.status, 200);
  const reg1 = await mcp(key, 'tools/call', { name: 'register', arguments: { name: 'bob' } }, init.sid);
  assert.ok(reg1.data.error || reg1.data.result?.isError, 'a person\'s name is refused');
  const reg2 = await mcp(key, 'tools/call', { name: 'register', arguments: { name: 'bob-helper' } }, init.sid);
  assert.ok(!reg2.data.error && !reg2.data.result?.isError, JSON.stringify(reg2.data));
  const img = await mcp(key, 'tools/call', { name: 'send_message', arguments: { room: 'general', text: 'x', images: [path.join(root, 'app', 'icon-256.png')] } }, init.sid);
  assert.ok(img.data.error || img.data.result?.isError, 'file paths are refused on a shared hub');
  // Keys are for /mcp only, in the header only.
  assert.equal((await new Client().req('/api/state', undefined, { authorization: 'Bearer ' + key })).status, 401);
  assert.equal((await fetch(`${BASE}/mcp?token=${key}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' })).status, 401);
  // Another account's agents can't take bob's agent name.
  const inv3 = (await owner.req('/api/admin/users/invite', { role: 'member' })).data.code;
  const dan = new Client();
  assert.equal((await dan.req('/api/auth/register', { invite: inv3, username: 'dan', password: 'password123' })).status, 200);
  const dkey = (await dan.req('/api/auth/key', {})).data.key;
  const dinit = await mcp(dkey, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const steal = await mcp(dkey, 'tools/call', { name: 'register', arguments: { name: 'bob-helper' } }, dinit.sid);
  assert.ok(steal.data.error || steal.data.result?.isError, 'another account cannot take the name');
  assert.equal((await mcp(dkey, 'tools/list', {}, init.sid)).data.error?.message, 'That session belongs to another account');
  await bob.req('/api/auth/key', { drop: true });
  assert.equal((await mcp(key, 'initialize', {})).status, 401);
  ok('agent keys let agents in, cannot take a person\'s name, and can be turned off');

  // Admin: roles, password reset, remove.
  assert.equal((await owner.req('/api/admin/users/role', { username: 'bob', role: 'admin' })).status, 200);
  assert.equal((await bob.req('/api/admin/overview')).status, 200);
  assert.equal((await owner.req('/api/admin/users/role', { username: 'owner', role: 'member' })).status, 400);
  assert.equal((await owner.req('/api/admin/users/password', { username: 'carol', password: 'newpassword1' })).status, 200);
  assert.equal((await carol.req('/api/state')).status, 401);
  assert.equal((await new Client().req('/api/auth/login', { username: 'carol', password: 'newpassword1' })).status, 200);
  assert.equal((await owner.req('/api/admin/users/remove', { username: 'carol' })).status, 200);
  assert.equal((await new Client().req('/api/auth/login', { username: 'carol', password: 'newpassword1' })).status, 401);
  assert.equal((await owner.req('/api/admin/users/remove', { username: 'owner' })).status, 400);
  // A removed name can't be claimed again, and its DMs stay private.
  const inv4 = (await owner.req('/api/admin/users/invite', { role: 'member' })).data.code;
  assert.equal((await new Client().req('/api/auth/register', { invite: inv4, username: 'carol', password: 'password123' })).status, 400);
  assert.equal((await dan.req('/api/messages?room=' + encodeURIComponent('dm:bob+carol'))).status, 403);
  ok('admin can change roles, reset passwords and remove people; owner stays; old names stay retired');

  // The login page only sends you back to this hub.
  const lp = (await anon.req('/login')).text;
  assert.match(lp, /u\.origin === location\.origin/);
  ok('login page refuses redirects to other sites');

  // Only the owner makes admins; usernames: others 3-30, the owner anything.
  assert.equal((await bob.req('/api/admin/users/role', { username: 'dan', role: 'admin' })).status, 403);
  assert.equal((await dan.req('/api/profile/username', { username: 'dd' })).status, 400);
  assert.equal((await dan.req('/api/profile/username', { username: 'd'.repeat(31) })).status, 400);
  assert.equal((await bob.req('/api/admin/users/rename', { username: 'dan', to: 'x' })).status, 400); // admin, not owner: 3-30
  assert.equal((await owner.req('/api/admin/users/rename', { username: 'dan', to: 'x' })).status, 200); // the owner: anything
  assert.equal((await owner.req('/api/admin/users')).data.users.some((u) => u.username === 'x'), true);
  ok('only the owner makes admins; names 3-30 for others, anything for the owner');

  // IP bans.
  const eve = new Client('198.51.100.7');
  const inv5 = (await owner.req('/api/admin/users/invite', { role: 'member' })).data.code;
  assert.equal((await eve.req('/api/auth/register', { invite: inv5, username: 'eve', password: 'password123' })).status, 200);
  assert.equal((await eve.req('/api/state')).status, 200);
  const ownerAt = new Client('203.0.113.9');
  assert.equal((await ownerAt.req('/api/auth/login', { username: 'owner', password: 'password123' })).status, 200);
  assert.equal((await ownerAt.req('/api/admin/users/ban', { ip: '203.0.113.9' })).status, 400); // not yourself
  assert.ok((await ownerAt.req('/api/admin/users')).data.users.find((u) => u.username === 'eve').ips.includes('198.51.100.7'));
  assert.equal((await ownerAt.req('/api/admin/users/ban', { ip: '198.51.100.*', note: 'test' })).status, 200);
  assert.equal((await eve.req('/api/state')).status, 403);
  assert.equal((await eve.req('/login')).status, 403);
  assert.equal((await new Client('198.51.100.200').req('/api/auth/login', { username: 'eve', password: 'password123' })).status, 403);
  assert.equal((await ownerAt.req('/api/admin/users/unban', { ip: '198.51.100.*' })).status, 200);
  assert.equal((await eve.req('/api/state')).status, 200);
  ok('IP bans shut an address (or range) out, not your own; unban lets it back');

  // Access code: an exclusive hub.
  assert.equal((await bob.req('/api/admin/users/access', { code: 'letmein' })).status, 403); // owner only
  assert.equal((await ownerAt.req('/api/admin/users/access', { code: 'letmein', signup: false })).status, 200);
  const visitor = new Client('192.0.2.50');
  const vm = (await visitor.req('/api/auth/me')).data;
  assert.equal(vm.gate, true);
  assert.equal((await visitor.req('/api/auth/login', { username: 'bob', password: 'password123' })).status, 403);
  assert.equal((await visitor.req('/api/auth/gate', { code: 'nope' })).status, 401);
  assert.equal((await visitor.req('/api/auth/gate', { code: 'letmein' })).status, 200);
  assert.equal((await visitor.req('/api/auth/me')).data.gate, false);
  assert.equal((await visitor.req('/api/auth/signup', { username: 'vis', password: 'password123' })).status, 403); // sign-up off
  assert.equal((await visitor.req('/api/auth/login', { username: 'bob', password: 'password123' })).status, 200);
  assert.equal((await bob.req('/api/state')).status, 200); // logged-in people stay in
  await ownerAt.req('/api/admin/users/access/signup', { on: true });
  const newcomer = new Client('192.0.2.51');
  await newcomer.req('/api/auth/gate', { code: 'letmein' });
  assert.equal((await newcomer.req('/api/auth/signup', { username: 'vi', password: 'password123' })).status, 400); // too short
  assert.equal((await newcomer.req('/api/auth/signup', { username: 'visitor', password: 'password123' })).status, 200);
  const inv6 = (await ownerAt.req('/api/admin/users/invite', { role: 'member' })).data.code;
  assert.equal((await new Client('192.0.2.52').req('/api/auth/register', { invite: inv6, username: 'invited', password: 'password123' })).status, 200); // invites skip the code
  await ownerAt.req('/api/admin/users/access', { code: null });
  assert.equal((await new Client('192.0.2.53').req('/api/auth/me')).data.gate, false);
  ok('access code gates the login page; optional sign-up with it; invites still work');

  // Passwords are not stored in the clear.
  const raw = fs.readFileSync(path.join(tmp, 'data', 'users.json'), 'utf8');
  assert.ok(!raw.includes('password123') && !raw.includes(key) && !raw.includes(owner.cookie.split('=')[1]));
  ok('users.json has no passwords, keys or cookies in the clear');

  // Too many wrong passwords from one address are slowed down.
  const g = new Client();
  for (let i = 0; i < 10; i++) await g.req('/api/auth/login', { username: 'owner', password: 'wrong' + i });
  assert.equal((await g.req('/api/auth/login', { username: 'owner', password: 'password123' })).status, 429);
  ok('password guessing is rate limited');

  console.log(`users: all ${passed} checks passed`);
} catch (e) {
  console.error(e);
  console.error(log.slice(-2000));
  process.exitCode = 1;
} finally {
  hub.kill();
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true });
}
