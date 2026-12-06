#!/usr/bin/env node
// Builds dist\CrosstalkSetup-<version>.exe: a one-file installer to send to other people.
//
//   node tools/build-setup.js              feed = CROSSTALK_PUBLISH_REPO from .env (their installs get your updates)
//   node tools/build-setup.js --no-feed    installs that never check for updates
//   node tools/build-setup.js --feed <url> a different update feed
//
// What goes in: the same files as an update (lib, public, app, tools, ...) plus node_modules, so the
// other person needs only Node.js. What never goes in: data\ (your chats, rooms, Playbook, accounts),
// .env, agents.json, your signing key. Windows only (uses the .NET Framework C# compiler and tar.exe).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../lib/env.js';
import { bundleFiles, run, TAR } from '../lib/updater.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
loadEnv(path.join(root, '.env'));
const args = process.argv.slice(2);
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);

const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const repo = process.env.CROSSTALK_PUBLISH_REPO || '';
const feed = args.includes('--no-feed') ? '' : opt('--feed') || (repo ? `https://github.com/${repo}/releases/latest/download/latest.json` : '');

const csc = [
  path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
].find((f) => fs.existsSync(f));
if (!csc) throw new Error('C# compiler (.NET Framework 4) not found');

// Files: the update bundle + node_modules. Private things are refused outright, whatever BUNDLE says.
const PRIVATE = /^(data|\.env|agents\.json|dist|\.git)(\/|$)|\.pem$(?<!update-public\.pem)|signing-key/i;
const files = bundleFiles(root);
const walk = (rel) => {
  const abs = path.join(root, rel);
  if (fs.statSync(abs).isDirectory()) for (const f of fs.readdirSync(abs)) walk(rel + '/' + f);
  else files.push(rel);
};
if (fs.existsSync(path.join(root, 'node_modules'))) walk('node_modules');
const bad = files.filter((f) => PRIVATE.test(f));
if (bad.length) throw new Error('refusing to pack private files: ' + bad.join(', '));
if (!fs.existsSync(path.join(root, 'update-public.pem'))) console.warn('Warning: no update-public.pem, so installs cannot verify updates.');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-setup-'));
try {
  // The tray app is compiled fresh from app/Crosstalk.cs (a running copy locks app/Crosstalk.exe).
  const tray = path.join(work, 'app', 'Crosstalk.exe');
  fs.mkdirSync(path.dirname(tray), { recursive: true });
  await run(csc, ['/nologo', '/target:winexe', '/optimize+', `/out:${tray}`, `/win32icon:${path.join(root, 'app', 'crosstalk.ico')}`,
    '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', path.join(root, 'app', 'Crosstalk.cs')], { timeoutMs: 120_000 });
  const list = path.join(work, 'files.txt');
  fs.writeFileSync(list, files.filter((f) => f !== 'app/Crosstalk.exe' && f !== 'app/Crosstalk.exe.new').join('\n') + '\n');
  const payload = path.join(work, 'payload.tar.gz');
  const trayTar = path.join(work, 'tray.tar');
  await run(TAR, ['-cf', trayTar, '-C', work, 'app/Crosstalk.exe'], { timeoutMs: 60_000 });
  await run(TAR, ['-czf', payload, '-C', root, '-T', list, '@' + trayTar], { timeoutMs: 300_000 });
  // --update-local: your own install picks up the new tray app the next time it starts (it swaps in Crosstalk.exe.new).
  if (args.includes('--update-local')) fs.copyFileSync(tray, path.join(root, 'app', 'Crosstalk.exe.new'));
  fs.writeFileSync(path.join(work, 'setup.txt'), `version=${version}\nfeed=${feed}\n`);

  const dist = path.join(root, 'dist');
  fs.mkdirSync(dist, { recursive: true });
  const out = path.join(dist, `CrosstalkSetup-${version}.exe`);
  await run(csc, [
    '/nologo', '/target:winexe', '/optimize+', `/out:${out}`,
    `/win32icon:${path.join(root, 'app', 'crosstalk.ico')}`,
    '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll',
    `/resource:${payload},payload.tar.gz`, `/resource:${path.join(work, 'setup.txt')},setup.txt`,
    path.join(root, 'app', 'Setup.cs'),
  ], { timeoutMs: 300_000 });
  const mb = (fs.statSync(out).size / 1048576).toFixed(1);
  console.log(`Built ${out} (${mb} MB, ${files.length} files, Crosstalk ${version})`);
  console.log(feed ? `Installs check for updates at ${feed}` : 'Installs from this setup do not check for updates.');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
