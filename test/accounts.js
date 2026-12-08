// lib/accounts.js: adding an account that uses a folder already signed in on the PC (e.g. ~/.codex-work
// from `CODEX_HOME=~/.codex-work codex login`), so it needs no new sign-in.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Accounts } from '../lib/accounts.js';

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

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\naccounts: ${passed} checks passed`);
