// Rate limits (lib/ratelimit.js): the token bucket itself, then a hub with accounts behind a "proxy"
// (X-Forwarded-For trusted, as behind Caddy) where login attempts, posting (web and MCP) and the general
// API ceiling answer 429 with Retry-After while normal traffic goes through, and a local hub where
// your own PC (loopback, no proxy) is never throttled.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { RateLimiter, parseLimit } from '../lib/ratelimit.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-ratelimit-'));
const PORT = 7900 + Math.floor(Math.random() * 45);
const PORT2 = PORT + 45;
const BASE = `http://127.0.0.1:${PORT}`;
const BASE2 = `http://127.0.0.1:${PORT2}`;
fs.writeFileSync(path.join(tmp, 'agents.json'), JSON.stringify({ humanName: 'owner', bots: [] }));
fs.writeFileSync(path.join(tmp, '.env'), '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (label) => console.log(`  ok ${++passed} - ${label}`);
const hubs = [];
let log = '';

function startHub(port, dir, extra) {
  const env = {
    ...process.env,
    CROSSTALK_PORT: String(port),
    CROSSTALK_DATA: path.join(tmp, dir),
    CROSSTALK_CONFIG: path.join(tmp, 'agents.json'),
    CROSSTALK_ENV_FILE: path.join(tmp, '.env'),
    CROSSTALK_ACCOUNTS_DIR: path.join(tmp, dir + '-accounts'),
    CROSSTALK_TOKEN: '',
    CROSSTALK_PUBLIC_URL: '',
    CROSSTALK_RATELIMIT: '',
    ...extra,
  };
  const hub = spawn(process.execPath, [path.join(root, 'server.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  hub.stdout.on('data', (d) => (log += d));
  hubs.push(hub);
  return hub;
}

async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(80);
  }
}

// A tiny browser that keeps its cookies and comes from the address it is given (X-Forwarded-For).
class Client {
  jar = new Map();
  constructor(ip, base = BASE) {
    this.ip = ip;
    this.base = base;
  }
  async req(p, body, headers = {}) {
    const cookies = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(this.base + p, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'manual',
      headers: { ...(cookies ? { cookie: cookies } : {}), ...(this.ip ? { 'x-forwarded-for': this.ip } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const set of res.headers.getSetCookie()) {
      const [kv] = set.split(';');
      const i = kv.indexOf('=');
      if (kv.slice(i + 1)) this.jar.set(kv.slice(0, i), kv.slice(i + 1));
      else this.jar.delete(kv.slice(0, i));
    }
    const text = await res.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {}
    return { status: res.status, data, retryAfter: res.headers.get('retry-after') };
  }
}
async function mcp(ip, key, method, params, sid) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-forwarded-for': ip, authorization: 'Bearer ' + key, ...(sid ? { 'mcp-session-id': sid } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: res.status, sid: res.headers.get('mcp-session-id'), data: await res.json().catch(() => ({})) };
}
const is429 = (r, what) => {
  assert.equal(r.status, 429, `${what}: ${r.status} ${JSON.stringify(r.data)}`);
  assert.ok(Number(r.retryAfter) >= 1, `${what}: Retry-After header`);
  assert.equal(r.data.retryAfter, Number(r.retryAfter));
};

try {
  // ---- the limiter on its own ----
  {
    const l = new RateLimiter({ limit: 3, windowMs: 3000, sweepMs: 1e9 });
    const t = 1_000_000;
    assert.deepEqual([l.take('a', 1, t), l.take('a', 1, t), l.take('a', 1, t)], [0, 0, 0]);
    assert.equal(l.take('a', 1, t), 1); // one token back per second
    assert.equal(l.take('b', 1, t), 0); // keys are separate
    assert.equal(l.take('a', 1, t + 1000), 0);
    l.sweep(t + 10_000);
    assert.equal(l.buckets.size, 0, 'idle keys are dropped');
    const small = new RateLimiter({ limit: 1, windowMs: 60_000, maxKeys: 100, sweepMs: 1e9 });
    for (let i = 0; i < 1000; i++) small.take('k' + i, 1, t);
    assert.ok(small.buckets.size <= 100, 'never more than maxKeys');
    l.stop();
    small.stop();
    assert.deepEqual(parseLimit('10/5m'), { limit: 10, windowMs: 300_000 });
    assert.deepEqual(parseLimit('30/10'), { limit: 30, windowMs: 10_000 });
    assert.equal(parseLimit('0', '10/5m'), null);
    assert.equal(parseLimit('off', '10/5m'), null);
    assert.deepEqual(parseLimit('', '2/1h'), { limit: 2, windowMs: 3_600_000 });
    assert.deepEqual(parseLimit('nonsense', '2/1s'), { limit: 2, windowMs: 1000 });
  }
  ok('token bucket: bursts, refills, separate keys, idle cleanup, bounded size, env parsing');

  // ---- a public hub with accounts, behind a proxy ----
  startHub(PORT, 'data', { CROSSTALK_USERS: '1', CROSSTALK_HUMAN: 'owner', CROSSTALK_TRUST_PROXY: '1', CROSSTALK_RATELIMIT_MESSAGES: '8/10s', CROSSTALK_RATELIMIT_API: '60/1m' });
  // Local hub, no proxy: tiny limits that loopback must never hit (except logins, which it has none of).
  startHub(PORT2, 'data2', { CROSSTALK_HUMAN: 'me', CROSSTALK_RATELIMIT_MESSAGES: '2/1m', CROSSTALK_RATELIMIT_API: '5/1m' });
  await until(async () => (await fetch(BASE + '/health')).ok && (await fetch(BASE2 + '/health')).ok);
  const code = await until(async () => /setup code: (\S+)/.exec(log)?.[1]);
  const owner = new Client('203.0.113.1');
  assert.equal((await owner.req('/api/auth/setup', { code, username: 'owner', password: 'password123' })).status, 200);

  // Login: ~10 attempts per address per 5 minutes, failed or not (sign-up is closed here: 403, not a "wrong password").
  const guesser = new Client('198.51.100.7');
  for (let i = 0; i < 10; i++) assert.equal((await guesser.req('/api/auth/signup', { username: 'spam' + i, password: 'password123' })).status, 403);
  const locked = await guesser.req('/api/auth/login', { username: 'owner', password: 'password123' });
  is429(locked, 'login after 10 attempts');
  assert.match(locked.data.error, /Too many attempts from your address\. Try again in \d+ s\./);
  is429(await guesser.req('/api/auth/gate', { code: 'x' }), 'access code shares the login limit');
  assert.equal((await guesser.req('/api/auth/me')).status, 401, 'checking who you are still works');
  const other = new Client('198.51.100.8');
  assert.equal((await other.req('/api/auth/login', { username: 'owner', password: 'password123' })).status, 200, 'another address can still log in');
  // IPv6: the whole /64 counts as one address.
  for (let i = 0; i < 10; i++) await new Client(`2001:db8:1:2::${i + 1}`).req('/api/auth/login', { username: 'owner', password: 'wrong' });
  is429(await new Client('2001:db8:1:2::99').req('/api/auth/login', { username: 'owner', password: 'password123' }), 'same IPv6 /64');
  ok('login / sign-up / access code: 429 + Retry-After after 10 attempts per address (IPv6 per /64), others unaffected');

  // Posting: per person. Normal chatting goes through; a flood gets 429 and the next person is fine.
  for (let i = 0; i < 8; i++) assert.equal((await other.req('/api/messages', { room: 'general', text: 'hi ' + i })).status, 200);
  const flood = await other.req('/api/messages', { room: 'general', text: 'one too many' });
  is429(flood, 'ninth message in 10 s');
  assert.match(flood.data.error, /^Slow down, try again in \d+ s\.$/);
  const inv = (await other.req('/api/admin/users/invite', { role: 'member', uses: 1 })).data.code;
  const bob = new Client('198.51.100.8'); // same address, different person
  assert.equal((await bob.req('/api/auth/register', { invite: inv, username: 'bob', password: 'password123' })).status, 200);
  assert.equal((await bob.req('/api/messages', { room: 'general', text: 'bob is fine' })).status, 200);
  ok('messages: 8 per 10 s per person go through, the 9th is 429, another person on the same address is fine');

  // MCP: send_message per agent name answers with a tool error, not a broken session.
  const key = (await bob.req('/api/auth/key', {})).data.key;
  const init = await mcp('203.0.113.50', key, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.status, 200);
  assert.ok(!(await mcp('203.0.113.50', key, 'tools/call', { name: 'register', arguments: { name: 'bob-helper' } }, init.sid)).data.result?.isError);
  for (let i = 0; i < 8; i++) {
    const r = await mcp('203.0.113.50', key, 'tools/call', { name: 'send_message', arguments: { room: 'general', text: 'agent ' + i } }, init.sid);
    assert.ok(!r.data.result?.isError, JSON.stringify(r.data));
  }
  const tooFast = await mcp('203.0.113.50', key, 'tools/call', { name: 'send_message', arguments: { room: 'general', text: 'agent flood' } }, init.sid);
  assert.equal(tooFast.status, 200);
  assert.equal(tooFast.data.result?.isError, true);
  assert.match(tooFast.data.result.content[0].text, /^Slow down, try again in \d+ s/);
  assert.ok(!(await mcp('203.0.113.50', key, 'tools/call', { name: 'read_messages', arguments: { room: 'general' } }, init.sid)).data.result?.isError, 'reading still works');
  ok('MCP send_message: limited per agent with a "Slow down" tool error; other tools keep working');

  // General ceiling: 60 requests a minute per address here. The live stream and pages don't count.
  const busy = new Client('192.0.2.10');
  busy.jar = new Map(other.jar);
  for (let i = 0; i < 60; i++) assert.equal((await busy.req('/api/state')).status, 200, `request ${i + 1}`);
  is429(await busy.req('/api/state'), 'request 61 in a minute');
  const es = await fetch(BASE + '/api/events', { headers: { 'x-forwarded-for': '192.0.2.10', cookie: [...busy.jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
  assert.equal(es.status, 200, 'the live stream still connects');
  await es.body.cancel();
  assert.equal((await busy.req('/login')).status, 200, 'pages are not limited');
  assert.equal((await new Client('192.0.2.11').req('/api/auth/me')).status, 401, 'another address is unaffected');
  ok('general /api ceiling per address: 429 + Retry-After past the limit; /api/events and pages exempt');

  // ---- local hub: your own PC is never throttled (no proxy, loopback) ----
  const local = new Client('', BASE2);
  for (let i = 0; i < 20; i++) assert.equal((await local.req('/api/state')).status, 200);
  for (let i = 0; i < 6; i++) assert.equal((await local.req('/api/messages', { room: 'general', text: 'local ' + i })).status, 200);
  ok('local hub: loopback without a proxy is exempt from the API and message limits');

  console.log(`\nratelimit: all ${passed} checks passed`);
} catch (e) {
  console.error('\nFAILED:', e);
  console.error(log.slice(-2000));
  process.exitCode = 1;
} finally {
  for (const h of hubs) h.kill();
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true });
}
