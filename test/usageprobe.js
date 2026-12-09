// lib/usageprobe.js: the plan usage bars refresh between bot calls (a tiny Claude Code call per account),
// skip accounts a bot just used, leave people's own sign-ins alone, and survive a failing CLI.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Accounts } from '../lib/accounts.js';
import { UsageProbe, probeArgs, readProbe } from '../lib/usageprobe.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-usage-'));
let passed = 0;
const ok = (label) => {
  passed++;
  console.log(`  ok  ${label}`);
};

const signedFolder = (name) => {
  const d = path.join(tmp, name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, '.credentials.json'), '{}');
  return d;
};
const one = signedFolder('claude-1');
const two = signedFolder('claude-2');
const accounts = new Accounts(path.join(tmp, 'data'), { baseDir: path.join(tmp, 'base'), home: { claude: one, codex: path.join(tmp, 'codex') }, personDir: (o) => path.join(tmp, 'people', o) });
const b = accounts.add({ provider: 'claude', label: 'Claude 2', home: two, existing: true });
const mine = accounts.add({ provider: 'claude', label: 'Someone', owner: 'zzz' });
fs.writeFileSync(path.join(mine.home, '.credentials.json'), '{}');
assert.equal(accounts.signedIn(mine), true);

// What the CLI prints: a rate_limit_event with the plan's windows.
const reset = Math.round(Date.now() / 1000) + 3600;
const event = (u5, uw) => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: u5, resetsAt: reset }, seven_day: { utilization: uw, resetsAt: reset + 86400 } } } });
assert.deepEqual(readProbe(`{"type":"system"}\nnot json\n${event(0.4, 0.1)}\n{"type":"result"}`).map((w) => [w.key, w.used]), [['5h', 40], ['week', 10]]);
assert.equal(readProbe('{"type":"result"}'), null);
const args = probeArgs();
assert.ok(args.includes('--strict-mcp-config') && args[args.indexOf('--tools') + 1] === '' && args[args.indexOf('--model') + 1] === 'haiku');
ok('the probe is a no-tools Haiku call and its usage windows are read from the output');

let now = Date.now();
const calls = [];
let reply = (env) => event(env.CLAUDE_CONFIG_DIR === two ? 0.34 : 0.52, 0.69);
const probe = new UsageProbe(accounts, {
  claudeExe: async () => 'claude-fake',
  minutes: 15,
  now: () => now,
  run: async (exe, a, { env }) => {
    calls.push(env.CLAUDE_CONFIG_DIR);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    return { code: 0, stdout: reply(env), stderr: '' };
  },
});
process.env.ANTHROPIC_API_KEY = 'sk-test-not-used';
let changes = 0;
accounts.on('change', () => changes++);

let r = await probe.refresh();
assert.deepEqual(r, { checked: 2, failed: 0, skipped: 0 });
assert.deepEqual(calls.sort(), [one, two].sort());
const used = (id) => accounts.info().claude.find((a) => a.id === id).usage.windows.map((w) => w.used);
assert.deepEqual(used('claude-main'), [52, 69]);
assert.deepEqual(used(b.id), [34, 69]);
assert.ok(changes >= 1);
ok("every hub Claude account gets fresh 5h/week numbers, each with its own folder and no API key");

assert.ok(!calls.includes(mine.home));
ok("a person's own sign-in is never probed");

// Within the interval: nothing runs. A bot call (fresh usage) also pushes an account's next check back.
calls.length = 0;
now += 5 * 60_000;
r = await probe.refresh();
assert.equal(r.checked, 0);
assert.equal(calls.length, 0);
now += 11 * 60_000;
accounts.noteWindows(b.id, [{ key: '5h', used: 60, resetsAt: now + 3600_000 }]);
const fresh = accounts.get(b.id).usage.at;
accounts.get(b.id).usage.at = now; // as if a bot answered through it just now
r = await probe.refresh();
assert.deepEqual(calls, [one]);
assert.equal(r.skipped, 1);
accounts.get(b.id).usage.at = fresh;
ok('accounts are checked every 15 minutes, and not right after a bot used them');

// The Refresh button: anything older than a minute; two clicks at once share one run.
calls.length = 0;
now += 2 * 60_000;
const [x, y] = [probe.refresh({ force: true }), probe.refresh({ force: true })];
assert.equal(x, y);
r = await x;
assert.equal(r.checked, 2);
ok('Refresh checks every account now, once even when clicked twice');

// A CLI that fails or prints no usage: counted, nothing breaks, the old numbers stay.
calls.length = 0;
now += 2 * 60_000;
reply = () => '{"type":"result","is_error":true}';
const warn = console.warn;
console.warn = () => {};
r = await probe.refresh({ force: true });
console.warn = warn;
assert.equal(r.failed, 2);
assert.deepEqual(used('claude-main'), [52, 69]);
ok('a failing check keeps the last numbers');

const off = new UsageProbe(accounts, { minutes: 0, claudeExe: async () => null });
off.start();
assert.equal(off.timer, undefined);
ok('CROSSTALK_USAGE_REFRESH_MIN=0 turns it off');

delete process.env.ANTHROPIC_API_KEY;
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`usage probe: ${passed} passed`);
