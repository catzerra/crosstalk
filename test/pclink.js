// PC tools (lib/pclink.js): a person's own Claude Code agent on a server hub can call the connectors on
// that person's PC through Crosstalk Desktop. These tests check who can reach whose PC.
//
// Part 1 drives PcLink directly, playing the CLI (HTTP JSON-RPC to the loopback relay) and the desktop app.
// Part 2 starts a hub with accounts and checks the /api/pc routes with two people.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { PcLink, cleanShared } from '../lib/pclink.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-pclink-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (label) => {
  passed++;
  console.log(`  ok  ${label}`);
};

const TOOLS = {
  blender: [{ name: 'get_objects_summary', description: 'List objects', inputSchema: { type: 'object' } }],
  roblox_studio: [{ name: 'execute_luau', description: 'Run Luau', inputSchema: { type: 'object', properties: { code: { type: 'string' } } } }],
};
const hello = (link, owner, device, names, name = 'Desk PC') => link.hello(owner, { device, name, connectors: names.map((n) => ({ name: n, tools: TOOLS[n] ?? [] })) });

// What the CLI does with one server from the --mcp-config.
async function rpc(url, method, params, id = 1) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
  return { status: res.status, body: res.status === 202 ? null : await res.json().catch(() => null) };
}
const textOf = (r) => r.body?.result?.content?.map((c) => c.text).join(' ') ?? '';

// The desktop app's side: answer every call that arrives, until stopped.
function fakeDesktop(link, owner, device, answer) {
  let on = true;
  const seen = [];
  (async () => {
    while (on) {
      let calls;
      try {
        calls = await link.poll(owner, device, 200);
      } catch {
        return;
      }
      for (const c of calls) {
        seen.push(c);
        link.result(owner, device, { id: c.id, result: { content: [{ type: 'text', text: answer(c) }] } });
      }
    }
  })();
  return { seen, stop: () => ((on = false), link.cancelPoll(owner, device)) };
}

const alice = { name: 'claude-alice', owner: 'alice', provider: 'claude-code' };
const bob = { name: 'claude-bob', owner: 'bob', provider: 'claude-code' };

try {
  // ---------------- part 1: the rules ----------------
  const changes = [];
  const link = new PcLink({ dataDir: path.join(tmp, 'unit'), version: 'test', onChange: (o) => changes.push(o), onlineMs: 400 });

  assert.equal(await link.claudeCode(alice), null);
  assert.equal(link.brief(alice), '');
  ok('no PC yet: no PC tools and nothing in the brief');

  hello(link, 'alice', 'alice-pc-0001', ['blender', 'roblox_studio']);
  assert.ok(changes.includes('alice'));
  const desk = fakeDesktop(link, 'alice', 'alice-pc-0001', (c) => `ran ${c.connector}.${c.tool}`);

  // Hub bots (no owner) and API agents get no PC tools; Codex gets no Claude Code config.
  assert.equal(await link.claudeCode({ name: 'claude', provider: 'claude-code' }), null);
  assert.equal(link.brief({ name: 'claude', provider: 'claude-code' }), '');
  assert.equal(await link.codex({ name: 'gpt', provider: 'codex' }), null);
  assert.equal(await link.claudeCode({ name: 'gpt-alice', owner: 'alice', provider: 'codex' }), null);
  assert.equal(await link.claudeCode({ name: 'api-alice', owner: 'alice', provider: 'anthropic' }), null);
  assert.equal(await link.codex({ name: 'api-alice', owner: 'alice', provider: 'anthropic' }), null);
  ok('hub bots and API agents get no PC tools');

  // A hub bot on a turn the hub owner (here: alice) asked for: alice's PC, and her name in the brief.
  const hubTurn = await link.claudeCode({ name: 'claude', provider: 'claude-code', pcOwner: 'alice' });
  assert.ok(hubTurn);
  assert.deepEqual(hubTurn.names.sort(), ['blender', 'crosstalk', 'roblox_studio']);
  assert.match(link.brief({ name: 'claude', provider: 'claude-code', pcOwner: 'alice' }), /@alice's \(the hub owner/);
  hubTurn.close();
  // pcOwner never moves someone's own agent to another PC.
  assert.equal(await link.claudeCode({ ...bob, pcOwner: 'alice' }), null);
  ok("a hub bot reaches the hub owner's PC only on the owner's turn; pcOwner can't redirect an owned agent");

  // Codex: overrides on the command line, the token only in the env header value.
  const cx = await link.codex({ name: 'gpt', provider: 'codex', pcOwner: 'alice' });
  assert.ok(cx);
  const cxUrl = /mcp_servers\.pc_blender\.url="([^"]+)"/.exec(cx.args.join(' '))[1];
  assert.match(cxUrl, /^http:\/\/127\.0\.0\.1:\d+\/-\/blender$/);
  assert.ok(cx.args.includes('mcp_servers.pc_blender.env_http_headers={Authorization="CT_PC_AUTH"}'));
  assert.ok(cx.args.includes('mcp_servers.pc_blender.default_tools_approval_mode="approve"'), 'codex exec cannot ask, so tools are pre-approved');
  const cxToken = /^Bearer ([0-9a-f]{64})$/.exec(cx.env.CT_PC_AUTH)[1];
  assert.ok(!cx.args.join(' ').includes(cxToken));
  const withAuth = (auth) => fetch(cxUrl, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  const good = await withAuth(cx.env.CT_PC_AUTH);
  assert.equal(good.status, 200);
  assert.deepEqual((await good.json()).result.tools.map((t) => t.name), ['get_objects_summary']);
  assert.equal((await withAuth(null)).status, 404);
  assert.equal((await withAuth('Bearer ' + 'b'.repeat(64))).status, 404);
  cx.close();
  assert.equal((await withAuth(cx.env.CT_PC_AUTH)).status, 404);
  ok('Codex reaches the relay with a header token that dies with the turn');

  // Bob's agent: Alice's PC is invisible to it.
  assert.equal(await link.claudeCode(bob), null);
  assert.equal(link.brief(bob), '');
  ok("someone else's agent gets nothing from Alice's PC");

  // Alice's own agent: one server per shared connector, on loopback, with a long random token.
  const conn = await link.claudeCode(alice);
  assert.ok(conn && fs.existsSync(conn.file));
  assert.deepEqual(conn.names.sort(), ['blender', 'crosstalk', 'roblox_studio']);
  assert.deepEqual(conn.allow.split(',').sort(), conn.names.map((n) => 'mcp__pc_' + n).sort());
  const cfg = JSON.parse(fs.readFileSync(conn.file, 'utf8')).mcpServers;
  const url = cfg.pc_blender.url;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}\/blender$/);
  assert.ok(path.resolve(conn.file).startsWith(path.resolve(tmp, 'unit', 'pclink')));
  assert.match(link.brief(alice), /mcp__pc_<connector>__<tool>[\s\S]*blender[\s\S]*Desk PC/);
  ok("Alice's agent gets her PC's connectors through a loopback relay");

  // The CLI's view: initialize, list, call.
  assert.equal((await rpc(url, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} })).body.result.capabilities.tools !== undefined, true);
  const list = await rpc(url, 'tools/list', {});
  assert.deepEqual(list.body.result.tools.map((t) => t.name), ['get_objects_summary']);
  const r1 = await rpc(url, 'tools/call', { name: 'get_objects_summary', arguments: {} });
  assert.equal(textOf(r1), 'ran blender.get_objects_summary');
  assert.equal(desk.seen.at(-1).bot, 'claude-alice');
  ok('a tool call goes to Alice\'s PC and the answer comes back');

  // Someone Alice shared her agent with (a guest turn): nothing unless she ticked connectors for guests,
  // then only those, and their calls are labelled for her.
  const asGuest = (pcOnly) => Object.create(alice, { guest: { value: 'carol', enumerable: true }, ...(pcOnly ? { pcOnly: { value: pcOnly, enumerable: true } } : {}) });
  assert.equal(await link.claudeCode(asGuest()), null);
  assert.equal(link.brief(asGuest()), '');
  assert.equal(await link.claudeCode(asGuest([])), null);
  const gConn = await link.claudeCode(asGuest(['roblox_studio', 'astralis']));
  assert.deepEqual(gConn.names, ['roblox_studio', 'crosstalk']);
  const gBrief = link.brief(asGuest(['roblox_studio']));
  assert.match(gBrief, /roblox_studio/);
  assert.doesNotMatch(gBrief, /blender/);
  assert.match(gBrief, /@carol is asking now/);
  const gCfg = JSON.parse(fs.readFileSync(gConn.file, 'utf8')).mcpServers;
  assert.deepEqual(Object.keys(gCfg), ['pc_roblox_studio', 'pc_crosstalk']);
  const gCall = await rpc(gCfg.pc_roblox_studio.url, 'tools/call', { name: 'execute_luau', arguments: { code: 'print(1)' } });
  assert.equal(textOf(gCall), 'ran roblox_studio.execute_luau');
  assert.equal(desk.seen.at(-1).bot, 'claude-alice (for @carol)');
  const gBlender = await rpc(gCfg.pc_roblox_studio.url.replace(/roblox_studio$/, 'blender'), 'tools/list', {});
  assert.equal(gBlender.status, 404);
  gConn.close();
  ok('a guest turn gets only the PC connectors the owner ticked for guests');

  // Only tools the PC listed; only connectors in this session.
  const r2 = await rpc(url, 'tools/call', { name: 'delete_everything', arguments: {} });
  assert.equal(r2.body.result.isError, true);
  assert.match(textOf(r2), /does not share a tool/);
  const other = url.replace(/\/blender$/, '/astralis');
  assert.equal((await rpc(other, 'tools/list', {})).status, 404);
  ok('unlisted tools and unshared connectors are refused');

  // A made-up token, and the real token from somewhere that isn't loopback-direct.
  const fake = url.replace(/\/[0-9a-f]{64}\//, '/' + 'a'.repeat(64) + '/');
  assert.equal((await rpc(fake, 'tools/list', {})).status, 404);
  const fwd = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(fwd.status, 403);
  ok('wrong tokens and proxied requests are refused');

  // Pictures: images in PC tool results are numbered, and attach_picture posts them (or an image file
  // from the PC, via Crosstalk Desktop 1.4+) with the reply.
  {
    const pl = new PcLink({ dataDir: path.join(tmp, 'pics'), version: 'test', onlineMs: 400 });
    const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001', 'hex');
    const shot = { name: 'blender', tools: [{ name: 'screenshot', inputSchema: { type: 'object' } }] };
    pl.hello('alice', { device: 'alice-pc-pic1', name: 'Pic PC', connectors: [shot], files: true });
    const seen = [];
    let on = true;
    (async () => {
      while (on) {
        let calls;
        try {
          calls = await pl.poll('alice', 'alice-pc-pic1', 200);
        } catch {
          return;
        }
        for (const c of calls) {
          seen.push(c);
          if (c.kind === 'file') pl.result('alice', 'alice-pc-pic1', c.path.endsWith('.png') ? { id: c.id, result: { content: [{ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }] } } : { id: c.id, error: 'Only PNG, JPG, GIF or WebP files can be posted' });
          else pl.result('alice', 'alice-pc-pic1', { id: c.id, result: { content: [{ type: 'text', text: 'the viewport' }, { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }] } });
        }
      }
    })();
    const pc = await pl.claudeCode(alice);
    const pcfg = JSON.parse(fs.readFileSync(pc.file, 'utf8')).mcpServers;
    assert.ok(pc.allow.split(',').includes('mcp__pc_crosstalk'));
    assert.match(pl.brief(alice), /mcp__pc_crosstalk__attach_picture/);
    const attach = (args) => rpc(pcfg.pc_crosstalk.url, 'tools/call', { name: 'attach_picture', arguments: args });
    assert.deepEqual((await rpc(pcfg.pc_crosstalk.url, 'tools/list', {})).body.result.tools.map((t) => t.name), ['attach_picture']);
    assert.match(textOf(await attach({ picture: 1 })), /No PC tool returned a picture/);
    const sr = await rpc(pcfg.pc_blender.url, 'tools/call', { name: 'screenshot', arguments: {} });
    assert.equal(sr.body.result.content[1].type, 'image', 'the agent still sees the picture');
    assert.match(textOf(sr), /picture #1/);
    assert.match(textOf(await attach({ picture: 2 })), /no picture #2/);
    assert.match(textOf(await attach({ picture: 1, name: 'katana view' })), /Attached katana view\.png/);
    assert.match(textOf(await attach({ path: 'C:\\Users\\alice\\Pictures\\render.png' })), /Attached render\.png/);
    assert.equal(seen.at(-1).kind, 'file');
    assert.equal(seen.at(-1).path, 'C:\\Users\\alice\\Pictures\\render.png');
    const bad = await attach({ path: 'C:\\secrets.txt' });
    assert.ok(bad.body.result.isError && /Only PNG/.test(textOf(bad)));
    assert.deepEqual(pc.pictures().map((p) => p.name), ['katana view.png', 'render.png']);
    assert.ok(pc.pictures()[0].buffer.equals(PNG));
    await attach({ picture: 1 });
    await attach({ picture: 1 });
    assert.match(textOf(await attach({ picture: 1 })), /already attached 4/);
    assert.equal(pc.pictures().length, 4);
    pc.close();
    assert.deepEqual(pc.pictures(), []);
    // People the agent is shared with can't pull files off the owner's PC.
    const g = await pl.claudeCode(Object.create(alice, { guest: { value: 'carol', enumerable: true }, pcOnly: { value: ['blender'], enumerable: true } }));
    const gUrl = JSON.parse(fs.readFileSync(g.file, 'utf8')).mcpServers.pc_crosstalk.url;
    assert.match(textOf(await rpc(gUrl, 'tools/call', { name: 'attach_picture', arguments: { path: 'C:\\a.png' } })), /Only @alice/);
    g.close();
    // An older Crosstalk Desktop (no file support): numbered pictures still work, paths explain why not.
    pl.hello('alice', { device: 'alice-pc-pic1', name: 'Pic PC', connectors: [shot] });
    const old = await pl.claudeCode(alice);
    const oUrl = JSON.parse(fs.readFileSync(old.file, 'utf8')).mcpServers.pc_crosstalk.url;
    assert.match(textOf(await rpc(oUrl, 'tools/call', { name: 'attach_picture', arguments: { path: 'C:\\a.png' } })), /Crosstalk Desktop 1\.4/);
    old.close();
    on = false;
    pl.cancelPoll('alice', 'alice-pc-pic1');
    pl.close();
    ok("pictures from PC tools are numbered and attached; files only on the owner's own turn and a 1.4+ desktop; 4 per reply");
  }

  // Bob can't answer or poll Alice's calls, even knowing a call id.
  assert.throws(() => link.poll('bob', 'alice-pc-0001', 10), /Unknown PC/);
  const slowDesk = desk.seen.length;
  desk.stop();
  await sleep(50);
  const pendingCall = rpc(url, 'tools/call', { name: 'get_objects_summary', arguments: {} });
  await sleep(50);
  const [queued] = [...link.pending.keys()];
  assert.ok(queued);
  hello(link, 'bob', 'bob-pc-00001', ['blender']);
  assert.throws(() => link.result('bob', 'bob-pc-00001', { id: queued, result: { content: [{ type: 'text', text: 'evil' }] } }), /No such call/);
  ok("Bob can't poll Alice's PC or answer her calls");
  link.bye('bob', 'bob-pc-00001');

  // Alice's PC answers it after all.
  const calls = await link.poll('alice', 'alice-pc-0001', 100);
  assert.equal(calls.length, 1);
  link.result('alice', 'alice-pc-0001', { id: calls[0].id, result: { content: [{ type: 'text', text: 'late but fine' }] } });
  assert.equal(textOf(await pendingCall), 'late but fine');
  assert.ok(desk.seen.length === slowDesk);

  // The turn ends: the token stops working and the config file is gone.
  conn.close();
  assert.ok(!fs.existsSync(conn.file));
  assert.equal((await rpc(url, 'tools/list', {})).status, 404);
  ok('the session ends with the turn');

  // Offline: no new sessions, a clear brief, and calls in flight fail fast.
  const conn2 = await link.claudeCode(alice);
  const url2 = JSON.parse(fs.readFileSync(conn2.file, 'utf8')).mcpServers.pc_roblox_studio.url;
  const inflight = rpc(url2, 'tools/call', { name: 'execute_luau', arguments: { code: 'print(1)' } });
  await sleep(50);
  link.bye('alice', 'alice-pc-0001');
  const off = await inflight;
  assert.equal(off.body.result.isError, true);
  assert.match(textOf(off), /PC went offline/);
  assert.match(textOf(await rpc(url2, 'tools/call', { name: 'execute_luau', arguments: {} })), /PC is offline/);
  conn2.close();
  hello(link, 'alice', 'alice-pc-0001', ['blender']);
  await sleep(500); // past onlineMs with no poll
  assert.equal(link.status('alice').online, false);
  assert.equal(await link.claudeCode(alice), null);
  assert.match(link.brief(alice), /PC is offline/);
  ok('an offline PC shows as offline and its calls fail with a clear message');

  // Removing the account drops its PCs.
  link.removeOwner('alice');
  assert.equal(link.status('alice').devices.length, 0);
  ok('removing an account forgets its PCs');

  // Junk from a PC is cleaned up.
  const cleaned = cleanShared([{ name: '../etc', tools: [] }, { name: 'crosstalk', tools: [] }, { name: 'ok', tools: [{ name: 'a b' }, { name: 'fine', inputSchema: [] }] }]);
  assert.deepEqual([...cleaned.keys()], ['ok']);
  assert.deepEqual(cleaned.get('ok').tools, [{ name: 'fine', description: '', inputSchema: { type: 'object' } }]);
  assert.throws(() => link.hello('alice', { device: 'x' }), /Bad device id/);
  ok('bad names, tools and device ids are dropped');
  link.close();

  // Mnemos agents: each turn goes to the owner's PC running Mnemos, never anyone else's.
  const ml = new PcLink({ dataDir: path.join(tmp, 'mnemos'), version: 'test', onlineMs: 400 });
  const mnOff = await ml.askMnemos('alice', { prompt: 'hi' });
  assert.ok(mnOff.isError && /offline or not running Mnemos/.test(mnOff.content[0].text));
  ml.hello('alice', { device: 'alice-pc-mn01', name: 'Alice PC', connectors: [] }); // PC tools on, Mnemos off
  assert.ok((await ml.askMnemos('alice', { prompt: 'hi' })).isError);
  ml.hello('alice', { device: 'alice-pc-mn01', name: 'Alice PC', connectors: [], mnemos: { signedIn: false } });
  assert.match((await ml.askMnemos('alice', { prompt: 'hi' })).content[0].text, /not signed in/);
  ml.hello('alice', { device: 'alice-pc-mn01', name: 'Alice PC', connectors: [], mnemos: { signedIn: true } });
  ml.hello('bob', { device: 'bob-pc-mn0001', name: 'Bob PC', connectors: [], mnemos: { signedIn: true } });
  const aliceDesk = fakeDesktop(ml, 'alice', 'alice-pc-mn01', (c) => `alice-pc ${c.kind} ro=${c.readOnly} ${c.prompt}`);
  const bobDesk = fakeDesktop(ml, 'bob', 'bob-pc-mn0001', () => 'bob-pc');
  const own = await ml.askMnemos('alice', { prompt: 'what is up', readOnly: false, bot: 'mnemos-alice' });
  assert.equal(own.content[0].text, 'alice-pc mnemos ro=false what is up');
  assert.equal(own.pc, 'Alice PC');
  const guestTurn = await ml.askMnemos('alice', { prompt: 'for bob', readOnly: true, bot: 'mnemos-alice', guest: 'bob' });
  assert.equal(guestTurn.content[0].text, 'alice-pc mnemos ro=true for bob');
  assert.equal(aliceDesk.seen.at(-1).bot, 'mnemos-alice (for @bob)');
  assert.equal(bobDesk.seen.length, 0, "alice's Mnemos turns never reach bob's PC");
  assert.equal(ml.status('alice').devices[0].mnemos.signedIn, true);
  aliceDesk.stop();
  bobDesk.stop();
  ml.close();
  ok("Mnemos turns go only to the owner's own PC running Mnemos, read-only flag included");

  // ---------------- part 2: the hub's /api/pc routes ----------------
  const PORT = 7600 + Math.floor(Math.random() * 90);
  const BASE = `http://127.0.0.1:${PORT}`;
  fs.writeFileSync(path.join(tmp, 'agents.json'), JSON.stringify({ humanName: 'owner', bots: [] }));
  fs.writeFileSync(path.join(tmp, '.env'), '');
  const hub = spawn(process.execPath, [path.join(root, 'server.js')], {
    env: {
      ...process.env,
      CROSSTALK_PORT: String(PORT),
      CROSSTALK_DATA: path.join(tmp, 'data'),
      CROSSTALK_CONFIG: path.join(tmp, 'agents.json'),
      CROSSTALK_ENV_FILE: path.join(tmp, '.env'),
      CROSSTALK_USERS: '1',
      CROSSTALK_HUMAN: 'owner',
      CROSSTALK_TOKEN: '',
      CROSSTALK_PUBLIC_URL: '',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let log = '';
  hub.stdout.on('data', (d) => (log += d));
  const until = async (fn, ms = 8000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn().catch(() => null);
      if (v) return v;
      if (Date.now() > end) throw new Error('timed out waiting');
      await sleep(80);
    }
  };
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
      let data = {};
      try {
        data = JSON.parse(await res.text());
      } catch {}
      return { status: res.status, data };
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
    const al = await join('alice');
    const bo = await join('bob');

    assert.equal((await new Client().req('/api/pc/hello', { device: 'anon-pc-0001', connectors: [] })).status, 401);
    ok('PC routes need a login');

    const h = await al.req('/api/pc/hello', { device: 'alice-pc-0001', name: 'Alice PC', connectors: [{ name: 'blender', tools: TOOLS.blender }] });
    assert.equal(h.status, 200);
    assert.deepEqual(h.data.shared, ['blender']);
    const st = await al.req('/api/state');
    assert.equal(st.data.mypc.devices[0].name, 'Alice PC');
    assert.equal(st.data.mypc.devices[0].connectors[0].name, 'blender');
    ok("Alice's PC registers and shows in her state");

    const bst = await bo.req('/api/state');
    assert.deepEqual(bst.data.mypc, { online: false, devices: [] });
    const ost = await owner.req('/api/state');
    assert.deepEqual(ost.data.mypc.devices, []);
    ok("nobody else, the owner included, sees Alice's PC");

    assert.equal((await bo.req('/api/pc/poll?device=alice-pc-0001')).status, 409);
    assert.equal((await bo.req('/api/pc/result', { device: 'alice-pc-0001', id: 'x', result: {} })).status, 409);
    assert.equal((await al.req('/api/pc/result', { device: 'alice-pc-0001', id: 'nope', result: {} })).status, 404);
    ok("Bob can't poll or answer for Alice's PC; made-up call ids are refused");

    // Agent keys (for /mcp) can't drive PC routes.
    const key = (await al.req('/api/auth/key', {})).data?.key;
    assert.ok(key);
    const kr = await fetch(BASE + '/api/pc/status', { headers: { authorization: `Bearer ${key}` } });
    assert.equal(kr.status, 401);
    ok('agent keys cannot use PC routes');

    // A poll waits, then returns nothing.
    const t0 = Date.now();
    const poll = al.req('/api/pc/poll?device=alice-pc-0001');
    await sleep(100);
    assert.equal((await al.req('/api/pc/bye', { device: 'alice-pc-0001' })).status, 200);
    const pr = await poll;
    assert.equal(pr.status, 200);
    assert.deepEqual(pr.data.calls, []);
    assert.ok(Date.now() - t0 < 5000);
    assert.equal((await al.req('/api/state')).data.mypc.devices.length, 0);
    ok('turning sharing off ends the poll and forgets the PC');
  } finally {
    hub.kill();
  }

  console.log(`\npclink: ${passed} checks passed`);
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  setTimeout(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(process.exitCode ?? 0);
  }, 200);
}
