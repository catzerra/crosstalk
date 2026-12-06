// Crosstalk Desktop's auto-update feed: /download/desktop/latest.yml and the installer it names, served
// from data/downloads (tools/deploy-vps.sh puts them there). Only those two files, and the installer only
// once there is a feed.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-desktop-'));
const PORT = 7500 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (label) => {
  passed++;
  console.log(`  ok  ${label}`);
};

fs.writeFileSync(path.join(tmp, 'agents.json'), JSON.stringify({ humanName: 'owner', bots: [] }));
fs.writeFileSync(path.join(tmp, '.env'), '');
fs.writeFileSync(path.join(tmp, 'secret.txt'), 'nope');
const downloads = path.join(tmp, 'data', 'downloads');
fs.mkdirSync(downloads, { recursive: true });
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
  stdio: ['ignore', 'ignore', 'inherit'],
});

try {
  for (let i = 0; ; i++) {
    if (await fetch(BASE + '/health').then((r) => r.ok, () => false)) break;
    if (i > 100) throw new Error('hub did not start');
    await sleep(80);
  }
  const get = (p) => fetch(BASE + p);

  assert.equal((await get('/download/desktop/latest.yml')).status, 404);
  fs.writeFileSync(path.join(downloads, 'CrosstalkSetup.exe'), 'installer bytes');
  assert.equal((await get('/download/windows')).status, 200);
  assert.equal((await get('/download/desktop/CrosstalkSetup.exe')).status, 404);
  ok('no feed yet: no update (the plain download still works)');

  const yml = 'version: 9.9.9\nfiles:\n  - url: CrosstalkSetup.exe\npath: CrosstalkSetup.exe\nsha512: abc\n';
  fs.writeFileSync(path.join(downloads, 'latest.yml'), yml);
  const y = await get('/download/desktop/latest.yml');
  assert.equal(y.status, 200);
  assert.equal(await y.text(), yml);
  const exe = await get('/download/desktop/CrosstalkSetup.exe');
  assert.equal(exe.status, 200);
  assert.equal(await exe.text(), 'installer bytes');
  assert.equal((await fetch(BASE + '/download/desktop/latest.yml', { method: 'HEAD' })).headers.get('content-length'), String(yml.length));
  ok('the feed and its installer are served without a login');

  for (const p of ['/download/desktop/', '/download/desktop/other.exe', '/download/desktop/..%2F..%2Fsecret.txt', '/download/desktop/CrosstalkSetup.exe.blockmap', '/download/desktop/sub/latest.yml']) {
    assert.equal((await get(p)).status, 404, p);
  }
  ok('nothing else under /download/desktop');

  console.log(`\ndesktop: ${passed} checks passed`);
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  hub.kill();
  setTimeout(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(process.exitCode ?? 0);
  }, 200);
}
