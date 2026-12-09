// Accounts test (CROSSTALK_USERS=1): owner setup with the one-time code, login, invites, roles,
// private DMs between people, personal agent keys for MCP, and that nothing works without a login.
import { spawn } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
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

// A fake mail server (plain SMTP on localhost) that keeps what it receives.
const mails = [];
const smtp = net.createServer((s) => {
  let buf = '', inData = false;
  s.write('220 fake ESMTP\r\n');
  s.on('data', (d) => {
    buf += d.toString('utf8');
    for (;;) {
      if (inData) {
        const end = buf.indexOf('\r\n.\r\n');
        if (end < 0) return;
        const raw = buf.slice(0, end);
        buf = buf.slice(end + 5);
        inData = false;
        const [head, body] = raw.split('\r\n\r\n');
        mails.push({ to: /^To: <([^>]+)>/m.exec(head)?.[1], subject: /^Subject: (.*)$/m.exec(head)?.[1], text: Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8') });
        s.write('250 queued\r\n');
        continue;
      }
      const i = buf.indexOf('\r\n');
      if (i < 0) return;
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (/^EHLO/i.test(line)) s.write('250-fake\r\n250 AUTH PLAIN LOGIN\r\n');
      else if (/^AUTH PLAIN/i.test(line)) s.write('235 ok\r\n');
      else if (/^(MAIL|RCPT)/i.test(line)) s.write('250 ok\r\n');
      else if (/^DATA/i.test(line)) { inData = true; s.write('354 go\r\n'); }
      else if (/^QUIT/i.test(line)) { s.write('221 bye\r\n'); s.end(); }
      else s.write('500 what\r\n');
    }
  });
  s.on('error', () => {});
});
await new Promise((r) => smtp.listen(0, '127.0.0.1', r));
// A fake Google token endpoint: answers with the ID token the test puts in fakeGoogle.next.
const fakeGoogle = { next: null };
const gsrv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const f = new URLSearchParams(body);
    const n = fakeGoogle.next;
    if (!n || f.get('code') !== 'good-code' || f.get('client_secret') !== 'test-secret' || !f.get('code_verifier')) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end('{"error":"invalid_grant"}');
    }
    const claims = { iss: 'https://accounts.google.com', aud: 'test-client', exp: Math.floor(Date.now() / 1000) + 300, nonce: n.nonce, sub: n.sub, email: n.email, email_verified: n.verified ?? true };
    const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id_token: `${part({ alg: 'RS256' })}.${part(claims)}.sig` }));
  });
});
await new Promise((r) => gsrv.listen(0, '127.0.0.1', r));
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
  // Many logins come from one address here; test/ratelimit.js checks the login limit itself.
  CROSSTALK_RATELIMIT_LOGIN: '1000/5m',
  CROSSTALK_SMTP_HOST: '127.0.0.1',
  CROSSTALK_SMTP_PORT: String(smtp.address().port),
  CROSSTALK_SMTP_TLS: 'off',
  CROSSTALK_SMTP_USER: 'hub@test.local',
  CROSSTALK_SMTP_PASS: 'x',
  CROSSTALK_MAIL_FROM: 'Crosstalk Test <hub@test.local>',
  CROSSTALK_GOOGLE_CLIENT_ID: 'test-client',
  CROSSTALK_GOOGLE_CLIENT_SECRET: 'test-secret',
  CROSSTALK_GOOGLE_AUTH_URL: 'https://accounts.example.test/auth',
  CROSSTALK_GOOGLE_TOKEN_URL: `http://127.0.0.1:${gsrv.address().port}/token`,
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
  const login = await anon.req('/login');
  assert.equal(login.status, 200);
  assert.ok(login.text.includes('href="https://study.kiet.tech"') && login.text.includes('href="https://kiet.tech"') && !login.text.includes('{{'), 'login page links to kiet.tech and Study');
  assert.equal((await anon.req('/study')).location, 'https://study.kiet.tech');
  ok('everything needs a login; pages redirect to /login (login page links to kiet.tech + Study, /study open)');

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
  assert.equal((await bob.req('/api/channels', { action: 'create', name: 'x' })).status, 200); // anyone can make channels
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

  // Everyone can set their own background file; one person's upload or clear never touches another's.
  {
    const upBg = (who, buf, type) => fetch(`${BASE}/api/background`, { method: 'POST', headers: { cookie: who.cookie, 'content-type': type }, body: buf }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
    const getBg = (who, u) => fetch(BASE + u, { headers: { cookie: who.cookie } }).then((r) => r.status);
    const b1 = await upBg(bob, Buffer.alloc(500, 3), 'video/mp4');
    assert.equal(b1.status, 200);
    const c1 = await upBg(carol, Buffer.alloc(500, 4), 'image/png');
    assert.equal(c1.status, 200);
    assert.notEqual(b1.url, c1.url);
    assert.equal(await getBg(bob, b1.url), 200);
    assert.equal(await getBg(carol, c1.url), 200);
    const b2 = await upBg(bob, Buffer.alloc(600, 5), 'image/png');
    assert.equal(await getBg(bob, b1.url), 404); // bob's old file replaced
    assert.equal(await getBg(carol, c1.url), 200); // carol's untouched
    assert.equal((await bob.req('/api/background/clear', {})).status, 200);
    assert.equal(await getBg(bob, b2.url), 404);
    assert.equal(await getBg(carol, c1.url), 200);
    assert.equal((await carol.req('/api/background/clear', {})).status, 200);
    assert.equal(await getBg(carol, c1.url), 404);
  }
  ok('members upload their own background file; uploads and clears are per person');

  // Name style (font key + #rrggbb) and typing text: validated on the server, seen by everyone.
  assert.equal((await bob.req('/api/profile', { nameFont: 'comic; color:red' })).status, 400);
  assert.equal((await bob.req('/api/profile', { nameColor: 'red' })).status, 400);
  assert.equal((await bob.req('/api/profile', { nameColor: '#12345' })).status, 400);
  assert.equal((await bob.req('/api/profile', { nameColor: '#123456;background:url(x)' })).status, 400);
  assert.equal((await bob.req('/api/profile', { typingText: { html: 1 } })).status, 400);
  const styled = await bob.req('/api/profile', { nameFont: 'serif', nameColor: '#FF8800', typingText: '  is <b>meowing</b>\n\t' + 'x'.repeat(60) });
  assert.equal(styled.status, 200, styled.data.error);
  assert.equal(styled.data.nameFont, 'serif');
  assert.equal(styled.data.nameColor, '#ff8800');
  assert.ok(styled.data.typingText.startsWith('is <b>meowing</b> x') && styled.data.typingText.length <= 40 && !/[\r\n\t]/.test(styled.data.typingText), styled.data.typingText);
  const seen = (await carol.req('/api/state')).data.profiles.bob;
  assert.equal(seen.nameColor, '#ff8800');
  assert.equal(seen.nameFont, 'serif');
  assert.equal(seen.typingText, styled.data.typingText);
  const unstyled = (await bob.req('/api/profile', { nameFont: '', nameColor: null, typingText: 'is meowing' })).data;
  assert.ok(!unstyled.nameFont && !unstyled.nameColor && unstyled.typingText === 'is meowing' && unstyled.display === 'Bob B');
  ok('name font (from a list), name colour (#rrggbb) and typing text (plain, 40 chars) validated and shared');

  // Typing: people's pings reach only those who can see the room, never themselves; stop, send and a 6 s silence end them.
  const listen = (c) => {
    const ctl = new AbortController(), events = [];
    fetch(BASE + '/api/events', { headers: { cookie: [...c.jar].map(([k, v]) => `${k}=${v}`).join('; ') }, signal: ctl.signal }).then(async (res) => {
      const dec = new TextDecoder();
      let buf = '';
      for await (const part of res.body) {
        buf += dec.decode(part, { stream: true });
        for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
          const chunk = buf.slice(0, i), ev = /^event: (.*)$/m.exec(chunk)?.[1], data = /^data: (.*)$/m.exec(chunk)?.[1];
          if (ev && data) events.push({ ev, data: JSON.parse(data) });
        }
      }
    }).catch(() => {});
    return { events, typing: () => events.filter((e) => e.ev === 'typing').map((e) => e.data), close: () => ctl.abort() };
  };
  const [tyB, tyC, tyO] = [listen(bob), listen(carol), listen(owner)];
  await until(async () => [tyB, tyC, tyO].every((l) => l.events.length));
  assert.equal((await bob.req('/api/rooms', { name: 'typing-den', private: true, members: ['carol'] })).status, 200);
  const saw = (l, room, on) => l.typing().some((t) => t.agent === 'bob' && t.person && t.room === room && t.on === on);
  for (const room of ['general', 'dm:bob+carol', 'typing-den']) assert.equal((await bob.req('/api/typing', { room, on: true })).data.ok, true);
  await until(async () => saw(tyC, 'general', true) && saw(tyC, 'dm:bob+carol', true) && saw(tyC, 'typing-den', true) && saw(tyO, 'general', true));
  assert.equal(saw(tyO, 'dm:bob+carol', true) || saw(tyO, 'typing-den', true), false, 'the owner sees no typing in a DM or private room they are not in');
  assert.equal(tyB.typing().some((t) => t.person && t.agent === 'bob'), false, 'nobody sees their own typing');
  assert.equal((await owner.req('/api/typing', { room: 'dm:bob+carol', on: true })).status, 403);
  assert.equal((await owner.req('/api/typing', { room: 'typing-den', on: true })).status, 403);
  assert.equal((await bob.req('/api/typing', { room: 'no-such-room', on: true })).data.ok, false);
  await bob.req('/api/typing', { room: 'general', on: false });
  await until(async () => saw(tyC, 'general', false) && saw(tyO, 'general', false));
  await bob.req('/api/messages', { room: 'dm:bob+carol', text: 'done typing' });
  await until(async () => saw(tyC, 'dm:bob+carol', false));
  assert.equal(saw(tyC, 'typing-den', false), false);
  await until(async () => saw(tyC, 'typing-den', false), 9000); // no ping for 6 s: it ends by itself
  assert.equal(saw(tyO, 'typing-den', false), false);
  [tyB, tyC, tyO].forEach((l) => l.close());
  ok('typing: shown only to people who can see the room, not to yourself; ends on stop, on send and after 6 s');

  // Private rooms: the owner picks who may see them (admins included); bots only when on the list.
  const bobChan = (await bob.req('/api/state')).data.channels.find((c) => c.name === 'x');
  assert.ok(bobChan?.manage);
  assert.equal((await carol.req('/api/channels', { action: 'rename', id: bobChan.id, name: 'mine now' })).status, 403);
  assert.equal((await bob.req('/api/channels', { action: 'rename', id: bobChan.id, name: 'Bob stuff' })).status, 200);
  assert.equal((await bob.req('/api/rooms', { name: 'secret-plans', private: true, members: ['carol'] })).status, 200);
  assert.equal((await bob.req('/api/messages', { room: 'secret-plans', text: 'the plan' })).status, 200);
  assert.equal((await owner.req('/api/state')).data.rooms.some((r) => r.name === 'secret-plans'), false);
  assert.equal((await owner.req('/api/messages?room=secret-plans')).status, 403);
  assert.equal((await owner.req('/api/messages?limit=500')).data.some((x) => x.text === 'the plan'), false);
  assert.equal((await owner.req('/api/messages', { room: 'secret-plans', text: 'let me in' })).status, 403);
  assert.equal((await owner.req('/api/rooms', { name: 'secret-plans', topic: 'taken over' })).status, 400);
  assert.equal((await carol.req('/api/messages?room=secret-plans')).data.some((x) => x.text === 'the plan'), true);
  assert.equal((await carol.req('/api/rooms/access', { room: 'secret-plans', private: false })).status, 403);
  // echo1 isn't on the list: an @mention doesn't reach it.
  await bob.req('/api/messages', { room: 'secret-plans', text: '@echo1 are you there' });
  await sleep(600);
  const echoed = async () => (await bob.req('/api/messages?room=secret-plans')).data.some((x) => x.from === 'echo1');
  assert.equal(await echoed(), false);
  assert.equal((await bob.req('/api/rooms/access', { room: 'secret-plans', private: true, members: ['carol', 'echo1'] })).status, 200);
  // Hub bots run on the hub owner's sign-ins: bob can't see or use echo1 until the owner shares it with him.
  const bobSees = async () => (await bob.req('/api/state')).data.agents.some((a) => a.name === 'echo1');
  assert.equal(await bobSees(), false);
  assert.equal((await bob.req('/api/state')).data.bots.some((b) => b.name === 'echo1'), false);
  assert.equal((await bob.req('/api/messages', { room: 'dm:bob+echo1', text: 'hi' })).status, 403);
  assert.equal((await bob.req('/api/mybots', { action: 'share', name: 'echo1', people: ['bob'] })).status, 403);
  await bob.req('/api/messages', { room: 'secret-plans', text: '@echo1 now?' });
  await sleep(600);
  assert.equal(await echoed(), false);
  assert.ok((await owner.req('/api/state')).data.hubbots.some((b) => b.name === 'echo1'));
  assert.deepEqual((await owner.req('/api/mybots', { action: 'share', name: 'echo1', people: ['bob'] })).data.shared, ['bob']);
  assert.equal(await bobSees(), true);
  assert.equal((await bob.req('/api/state')).data.agents.find((a) => a.name === 'echo1').sharedBy, 'owner');
  assert.equal((await carol.req('/api/state')).data.agents.some((a) => a.name === 'echo1'), false);
  await bob.req('/api/messages', { room: 'secret-plans', text: '@echo1 now?' });
  for (let i = 0; i < 30 && !(await echoed()); i++) await sleep(100);
  assert.equal(await echoed(), true);
  assert.equal((await carol.req('/api/rooms/leave', { room: 'secret-plans' })).status, 200);
  assert.equal((await carol.req('/api/messages?room=secret-plans')).status, 403);
  ok('private rooms: only the owner and their list see them (not admins); bots answer only when listed; leaving works');
  ok("hub bots are the hub owner's: hidden from others and deaf to them until shared");

  // Files panel (GET /api/files): only files from conversations you can see. Organizer: the hub owner's only.
  const up = async (who, name, body) => (await fetch(`${BASE}/api/upload?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { cookie: who.cookie }, body })).json();
  const plan = await up(bob, 'plan.md', '# secret plan');
  const pub = await up(bob, 'public.md', '# for all');
  assert.equal((await bob.req('/api/messages', { room: 'secret-plans', text: 'the plan', files: [{ id: plan.id, name: 'plan.md' }] })).status, 200);
  assert.equal((await bob.req('/api/messages', { room: 'general', text: 'for all', files: [{ id: pub.id, name: 'public.md' }] })).status, 200);
  const names = async (who, qs = '') => (await who.req('/api/files' + qs)).data.map((f) => f.name);
  assert.ok((await names(bob)).includes('plan.md'));
  assert.ok(!(await names(owner)).includes('plan.md'));
  assert.ok((await names(owner)).includes('public.md'));
  assert.deepEqual(await names(bob, '?kind=text&q=plan'), ['plan.md']);
  assert.equal((await owner.req('/api/files?room=secret-plans')).status, 403);
  const gf = (await owner.req('/api/files?room=general')).data.find((f) => f.name === 'public.md');
  assert.equal(gf.kind, 'text');
  assert.equal(gf.from, 'bob');
  ok('Files panel lists only files from conversations you can see, with kind and search filters');
  assert.ok((await owner.req('/api/state')).data.organizer);
  assert.equal((await bob.req('/api/state')).data.organizer, undefined);
  assert.equal((await bob.req('/api/organizer', { jobs: { digest: true } })).status, 403);
  assert.equal((await owner.req('/api/organizer', { digestHour: 30 })).status, 400);
  const ov = await owner.req('/api/organizer', { digestHour: 7, tz: 'UTC' });
  assert.equal(ov.status, 200);
  assert.equal(ov.data.digestHour, 7);
  ok('organizer settings: only the hub owner sees and changes them');

  // Shared channels: only their list sees the channel and every room in it; they can add rooms, not manage it.
  assert.equal((await bob.req('/api/channels', { action: 'access', id: bobChan.id, private: true, members: ['carol'] })).status, 200);
  assert.equal((await bob.req('/api/rooms', { name: 'inner', channel: bobChan.id })).status, 200);
  assert.equal((await owner.req('/api/state')).data.channels.some((c) => c.id === bobChan.id), false);
  assert.equal((await owner.req('/api/state')).data.rooms.some((r) => r.name === 'inner'), false);
  assert.equal((await owner.req('/api/messages?room=inner')).status, 403);
  const cs = (await carol.req('/api/state')).data;
  assert.ok(cs.channels.some((c) => c.id === bobChan.id && c.add && !c.manage));
  assert.ok(cs.rooms.some((r) => r.name === 'inner'));
  assert.equal((await carol.req('/api/rooms', { name: 'carols-corner', channel: bobChan.id })).status, 200);
  assert.equal((await carol.req('/api/channels', { action: 'access', id: bobChan.id, private: false })).status, 403);
  assert.equal((await carol.req('/api/rooms/delete', { room: 'inner' })).status, 403);
  assert.equal((await bob.req('/api/rooms/delete', { room: 'secret-plans' })).status, 200);
  assert.equal((await bob.req('/api/channels', { action: 'access', id: bobChan.id, private: false })).status, 200);
  assert.equal((await owner.req('/api/state')).data.rooms.some((r) => r.name === 'inner'), true);
  ok('shared channels: hidden from everyone else with their rooms; members add rooms; only the owner manages');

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

  // A retired name that never sent or got a message can be taken again; one with DMs (carol) can't.
  assert.equal((await owner.req('/api/admin/users/rename', { username: 'x', to: 'dan' })).status, 200);
  assert.equal((await owner.req('/api/admin/users/rename', { username: 'dan', to: 'carol' })).status, 400);
  assert.equal((await owner.req('/api/admin/users')).data.users.some((u) => u.username === 'dan'), true);
  ok('unused retired names can be taken again; ones with history stay retired');

  // The owner skips the rules when renaming: capitals and punctuation are kept as the shown name (the
  // @handle is the plain form), and reserved names are fine. Others still get the normal rules.
  assert.equal((await owner.req('/api/admin/users/rename', { username: 'dan', to: 'Dan, The Man.' })).status, 200);
  assert.equal((await owner.req('/api/admin/users')).data.users.some((u) => u.username === 'dantheman'), true);
  assert.equal((await owner.req('/api/state')).data.profiles?.dantheman?.display, 'Dan, The Man.');
  assert.equal((await owner.req('/api/admin/users/rename', { username: 'dantheman', to: 'Everyone' })).status, 200); // reserved for others
  assert.equal((await bob.req('/api/admin/users/rename', { username: 'everyone', to: 'system' })).status, 400); // admins: reserved stays reserved
  assert.equal((await owner.req('/api/admin/users/rename', { username: 'everyone', to: 'dan' })).status, 200);
  assert.equal((await dan.req('/api/profile/username', { username: 'Admin' })).status, 400); // members too
  const ownerRename = await owner.req('/api/profile/username', { username: '@OWNER, !' }); // same @owner handle: no restart
  assert.equal(ownerRename.status, 200);
  assert.equal(ownerRename.data.username, 'owner');
  assert.equal(ownerRename.data.display, 'OWNER, !');
  assert.equal((await owner.req('/api/state')).data.profiles?.owner?.display, 'OWNER, !');
  ok('the owner renames with no rules: capitals and punctuation shown as typed, reserved names allowed');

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

  // Email on your account: confirmed by a link before it counts; needs your password.
  const mailTo = async (to, kind, from = 0) => until(async () => mails.slice(from).find((x) => x.to === to && x.text.includes('#' + kind + '=')));
  const tokenIn = (m, kind) => new RegExp('#' + kind + '=([\\w-]+)').exec(m.text)[1];
  const lo = (await anon.req('/api/auth/me')).data;
  assert.equal(lo.mail, true);
  assert.equal(lo.google, true);
  assert.equal((await bob.req('/api/auth/email', { email: 'bob@example.com', current: 'wrong-pass' })).status, 400);
  assert.equal((await bob.req('/api/auth/email', { email: 'not an email', current: 'password123' })).status, 400);
  const em = await bob.req('/api/auth/email', { email: 'Bob@Example.com', current: 'password123' });
  assert.equal(em.status, 200, em.data.error);
  assert.equal(em.data.pending, 'bob@example.com');
  assert.equal(em.data.email, '');
  const confirmMail = await mailTo('bob@example.com', 'email');
  assert.match(confirmMail.subject, /Confirm/);
  const emailToken = tokenIn(confirmMail, 'email');
  assert.equal((await new Client('192.0.2.79').req('/api/auth/email/confirm', { token: 'nope' })).status, 400);
  assert.equal((await new Client('192.0.2.79').req('/api/auth/email/confirm', { token: emailToken })).data.name, 'bob');
  assert.equal((await bob.req('/api/auth/me')).data.email, 'bob@example.com');
  assert.equal((await owner.req('/api/auth/email', { email: 'bob@example.com', current: 'password123' })).status, 400); // taken
  ok('email on your account needs your password and a confirmation link; one account per email');

  // Forgot password: a one-time reset link by email, then logged out everywhere.
  const fc = new Client('192.0.2.81');
  const before = mails.length;
  const fr = await fc.req('/api/auth/forgot', { who: 'bob' });
  assert.equal(fr.status, 200);
  assert.equal((await fc.req('/api/auth/forgot', { who: 'nobody-here' })).data.message, fr.data.message); // same answer
  const resetMail = await mailTo('bob@example.com', 'reset', before);
  const resetToken = tokenIn(resetMail, 'reset');
  assert.ok(resetMail.text.includes(`http://localhost:${PORT}/login#reset=`));
  assert.equal(mails.slice(before).length, 1, 'no mail for an unknown account');
  assert.equal((await fc.req('/api/auth/reset', { token: resetToken, check: true })).data.name, 'bob');
  assert.equal((await fc.req('/api/auth/reset', { token: 'wrong', password: 'brandnewpw1' })).status, 400);
  assert.equal((await fc.req('/api/auth/reset', { token: resetToken, password: 'short' })).status, 400);
  const rs = await fc.req('/api/auth/reset', { token: resetToken, password: 'brandnewpw1' });
  assert.equal(rs.status, 200, rs.data.error);
  assert.equal(rs.data.name, 'bob');
  assert.equal((await fc.req('/api/state')).data.human, 'bob'); // logged in here
  assert.equal((await bob.req('/api/state')).status, 401); // and out everywhere else
  assert.equal((await fc.req('/api/auth/reset', { token: resetToken, password: 'another-pw1' })).status, 400); // once only
  assert.equal((await new Client('192.0.2.81').req('/api/auth/login', { username: 'bob', password: 'password123' })).status, 401);
  assert.equal((await bob.req('/api/auth/login', { username: 'bob', password: 'brandnewpw1' })).status, 200);
  // By email too, and the requests are rate limited.
  const fe = new Client('192.0.2.82');
  const before2 = mails.length;
  assert.equal((await fe.req('/api/auth/forgot', { who: 'BOB@example.com' })).status, 200);
  await mailTo('bob@example.com', 'reset', before2);
  for (let i = 0; i < 4; i++) await fe.req('/api/auth/forgot', { who: 'x' + i });
  assert.equal((await fe.req('/api/auth/forgot', { who: 'bob' })).status, 429);
  ok('forgot password: one-time reset link by email, logs out everywhere, same answer for unknown accounts, rate limited');

  // Sign in with Google.
  const viaGoogle = async (c, start, who, code = 'good-code') => {
    const s = await c.req(start);
    assert.equal(s.status, 302, s.text);
    const q = new URL(s.location).searchParams;
    assert.equal(q.get('client_id'), 'test-client');
    assert.equal(q.get('redirect_uri'), `http://localhost:${PORT}/api/auth/google/callback`);
    assert.equal(q.get('code_challenge_method'), 'S256');
    fakeGoogle.next = { ...who, nonce: q.get('nonce') };
    return c.req(`/api/auth/google/callback?state=${q.get('state')}&code=${code}`);
  };
  // Linked by the confirmed email.
  const gb = new Client('192.0.2.83');
  const g1 = await viaGoogle(gb, '/api/auth/google?next=/%3Froom%3Dgeneral', { sub: 'g-bob', email: 'bob@example.com' });
  assert.equal(g1.status, 302);
  assert.equal(g1.location, '/?room=general');
  assert.equal((await gb.req('/api/state')).data.human, 'bob');
  assert.equal((await gb.req('/api/auth/me')).data.google, true);
  // An unverified Google email does not log anyone in; nor does a stranger without an invite.
  const gx = new Client('192.0.2.84');
  const g2 = await viaGoogle(gx, '/api/auth/google', { sub: 'g-other', email: 'bob@example.com', verified: false });
  assert.match(g2.location, /^\/login#error=/);
  assert.equal((await gx.req('/api/state')).status, 401);
  // Another browser can't finish your sign-in; a bad code fails; ?next can't leave the hub.
  const s3 = await new Client('192.0.2.85').req('/api/auth/google?next=//evil.example');
  const st3 = new URL(s3.location).searchParams.get('state');
  const thief = new Client('192.0.2.86');
  const g3 = await thief.req(`/api/auth/google/callback?state=${st3}&code=good-code`);
  assert.match(g3.location, /^\/login#error=/);
  assert.equal((await thief.req('/api/state')).status, 401);
  const g4 = await viaGoogle(new Client('192.0.2.87'), '/api/auth/google', { sub: 'g-bob', email: 'bob@example.com' }, 'bad-code');
  assert.match(g4.location, /^\/login#error=/);
  // New people with an invite (no password until they set one).
  const ginv = (await owner.req('/api/admin/users/invite', { role: 'member' })).data.code;
  const gn = new Client('192.0.2.88');
  const g5 = await viaGoogle(gn, '/api/auth/google?invite=' + ginv, { sub: 'g-newbie', email: 'new.bie@gmail.com' });
  assert.equal(g5.location, '/#account-welcome');
  const gme = (await gn.req('/api/auth/me')).data;
  assert.equal(gme.name, 'new.bie');
  assert.equal(gme.email, 'new.bie@gmail.com');
  assert.equal(gme.hasPassword, false);
  assert.equal((await anon.req('/api/auth/invite?code=' + ginv)).data.ok, false); // used up
  assert.equal((await gn.req('/api/auth/google/unlink', {})).status, 400); // would lock them out
  assert.equal((await gn.req('/api/auth/password', { password: 'firstpass1' })).status, 200);
  assert.equal((await new Client('192.0.2.88').req('/api/auth/login', { username: 'new.bie', password: 'firstpass1' })).status, 200);
  // Linking from Settings, while logged in; a Google account links to one account only.
  const go = await viaGoogle(owner, '/api/auth/google?link=1', { sub: 'g-owner', email: 'owner@gmail.com' });
  assert.equal(go.location, '/#account-google-linked');
  const om = (await owner.req('/api/auth/me')).data;
  assert.equal(om.google, true);
  assert.equal(om.email, 'owner@gmail.com');
  assert.match((await viaGoogle(owner, '/api/auth/google?link=1', { sub: 'g-bob', email: 'bob@example.com' })).location, /^\/#account-error=/);
  assert.equal((await owner.req('/api/auth/google/unlink', {})).status, 200);
  assert.equal((await owner.req('/api/auth/me')).data.google, false);
  ok('Google sign-in: by confirmed email or link, invites for new people, state tied to the browser, safe next');

  // Passwords are not stored in the clear.
  const raw = fs.readFileSync(path.join(tmp, 'data', 'users.json'), 'utf8');
  assert.ok(!raw.includes('password123') && !raw.includes(key) && !raw.includes(owner.cookie.split('=')[1]));
  assert.ok(!raw.includes(resetToken) && !raw.includes(emailToken));
  ok('users.json has no passwords, keys, cookies or reset links in the clear');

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
  smtp.close();
  gsrv.close();
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true });
}
