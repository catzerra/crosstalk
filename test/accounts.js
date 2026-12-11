// lib/accounts.js: adding an account that uses a folder already signed in on the PC (e.g. ~/.codex-work
// from `CODEX_HOME=~/.codex-work codex login`), so it needs no new sign-in.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Accounts, claudeWindows, codexWindows, codexSnapshot } from '../lib/accounts.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-accounts-'));
let passed = 0;
const ok = (label) => {
  passed++;
  console.log(`  ok  ${label}`);
};

const main = path.join(tmp, 'codex-main');
const accounts = new Accounts(path.join(tmp, 'data'), { baseDir: path.join(tmp, 'base'), home: { codex: main } });

// A folder that is already signed in: used as it is, signed in at once.
const work = path.join(tmp, 'codex-work');
fs.mkdirSync(work);
fs.writeFileSync(path.join(work, 'auth.json'), '{}');
const a = accounts.add({ label: 'Work', home: `"${work}"`, existing: true });
assert.equal(a.home, path.resolve(work));
assert.equal(accounts.signedIn(a), true);
assert.equal(accounts.state(a), 'ready');
assert.ok(accounts.candidates(null, 'codex').includes(a));
ok('an existing signed-in folder (quotes stripped) is added ready to use');

// The same folder twice, or account 1's folder, is refused.
assert.throws(() => accounts.add({ home: work, existing: true }), /Work already uses that folder/);
fs.mkdirSync(main, { recursive: true });
assert.throws(() => accounts.add({ home: main, existing: true }), /ChatGPT 1 already uses that folder/);
if (process.platform === 'win32') assert.throws(() => accounts.add({ home: work.toUpperCase(), existing: true }), /already uses/);
ok('a folder another account uses is refused');

// existing: the folder must be there (a typo must not quietly make an empty account).
const missing = path.join(tmp, 'nope');
assert.throws(() => accounts.add({ home: missing, existing: true }), /There is no folder/);
assert.ok(!fs.existsSync(missing));
assert.throws(() => accounts.add({ existing: true }), /Enter the folder/);
ok('a missing folder is refused and not created');

// "~" is the home folder.
const viaTilde = accounts.add({ home: '~/.crosstalk-test-' + path.basename(tmp) });
assert.equal(viaTilde.home, path.join(os.homedir(), '.crosstalk-test-' + path.basename(tmp)));
fs.rmSync(viaTilde.home, { recursive: true, force: true });
accounts.remove(viaTilde.id);
ok('"~" means the home folder');

// A folder that exists but is not signed in yet: added, needs a sign-in.
const empty = path.join(tmp, 'codex-empty');
fs.mkdirSync(empty);
const b = accounts.add({ home: empty, existing: true });
assert.equal(accounts.state(b), 'signin');
ok('an existing folder without a sign-in still needs one');

// People's own accounts never pick a folder.
assert.throws(() => accounts.add({ home: work, owner: 'bob' }), /Only the hub's own accounts/);
ok("a person's own account can't use a folder of their choice");

// Removing a hub account leaves its folder (and the sign-in in it) alone.
accounts.remove(a.id);
assert.ok(fs.existsSync(path.join(work, 'auth.json')));
ok('removing the account keeps the folder');

// Usage windows: Claude Code's rate_limit_event and Codex's rate_limits.
const soon = Math.floor(Date.now() / 1000) + 3600, later = soon + 86400;
const cw = claudeWindows({ status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.04, resetsAt: soon, status: 'allowed' }, seven_day: { utilization: 0.55, resetsAt: later, status: 'allowed' } } });
assert.deepEqual(cw, [{ key: '5h', used: 4, resetsAt: soon * 1000, hit: false }, { key: 'week', used: 55, resetsAt: later * 1000, hit: false }]);
assert.equal(claudeWindows({ status: 'rejected', resetsAt: soon, unifiedWindows: { five_hour: { utilization: 1, resetsAt: soon, status: 'allowed' } } })[0].hit, true);
assert.equal(claudeWindows(null), null);
assert.deepEqual(codexWindows({ primary: { used_percent: 89, window_minutes: 300, resets_at: soon }, secondary: { used_percent: 100, window_minutes: 10080, resets_at: later } }), [
  { key: '5h', used: 89, resetsAt: soon * 1000, hit: false },
  { key: 'week', used: 100, resetsAt: later * 1000, hit: true },
]);
ok('usage windows are read from Claude and Codex');

// A window at its limit marks the account limited until that window resets, once.
fs.writeFileSync(path.join(b.home, 'auth.json'), '{}');
accounts.noteWindows(b.id, cw);
assert.equal(accounts.state(b), 'ready');
accounts.noteWindows(b.id, [{ key: '5h', used: 100, resetsAt: soon * 1000, hit: true }]);
let v = accounts.info().codex.find((x) => x.id === b.id);
assert.equal(v.state, 'limited');
assert.equal(v.coolUntil, soon * 1000);
assert.equal(v.limitWindow, '5h');
assert.ok(Math.abs(v.limitedAt - Date.now()) < 5000);
assert.equal(v.today.limits, 1);
accounts.noteWindows(b.id, [{ key: '5h', used: 100, resetsAt: soon * 1000, hit: true }]);
assert.equal(accounts.info().codex.find((x) => x.id === b.id).today.limits, 1);
assert.ok(!accounts.candidates(null, 'codex').includes(b));
ok('a full usage window means "limit hit" until it resets');

// "Try it now" forgets the limit; markLimited takes the exact reset time when the CLI gave one.
accounts.update(b.id, { clearLimit: true });
assert.equal(accounts.state(b), 'ready');
accounts.markLimited(b.id, 'You have hit your usage limit', later * 1000);
v = accounts.info().codex.find((x) => x.id === b.id);
assert.equal(v.coolUntil, later * 1000);
assert.equal(v.limitWindow, '');
ok('markLimited uses the exact reset time');

// Codex session files: the newest rate_limits in the newest day folder.
const sess = path.join(tmp, 'codex-snap', 'sessions', '2026', '12', '08');
fs.mkdirSync(sess, { recursive: true });
fs.writeFileSync(path.join(sess, 'rollout-a.jsonl'), [
  JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 10, window_minutes: 300, resets_at: soon } } } }),
  JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 42, window_minutes: 300, resets_at: soon } } } }),
  '',
].join('\n'));
const snap = codexSnapshot(path.join(tmp, 'codex-snap'));
assert.equal(snap.windows[0].used, 42);
assert.equal(codexSnapshot(path.join(tmp, 'nowhere')), null);
ok('the newest Codex rate_limits are read from its session files');

// Priority: "first" before "normal", "last" only after them, whatever the strategy.
{
  const pr = new Accounts(path.join(tmp, "data-prio"), { baseDir: path.join(tmp, "base-prio"), home: { codex: path.join(tmp, "prio-main") } });
  const mk = (n) => { const d = path.join(tmp, "prio-" + n); fs.mkdirSync(d); fs.writeFileSync(path.join(d, "auth.json"), "{}"); return pr.add({ label: n, home: d, existing: true }); };
  const [x, y, z] = ["X", "Y", "Z"].map(mk);
  pr.update(x.id, { priority: "last" });
  pr.update(z.id, { priority: "first" });
  for (const s of ["balance", "fill"]) {
    pr.setStrategy(s);
    assert.deepEqual(pr.candidates(null, "codex").map((a) => a.label), ["Z", "Y", "X"]);
  }
  assert.equal(pr.info().codex.find((a) => a.id === x.id).priority, "last");
  pr.update(x.id, { priority: "normal" });
  assert.equal(pr.get(x.id).priority, undefined);
  assert.throws(() => pr.update(y.id, { priority: "urgent" }), /first, normal or last/);
  ok("priority: Use first, then Normal, then Last resort (both strategies)");
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\naccounts: ${passed} checks passed`);
