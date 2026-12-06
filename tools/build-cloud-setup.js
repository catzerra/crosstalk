#!/usr/bin/env node
// Builds dist\CrosstalkCloudSetup.exe: a small installer (well under 1 MB) for the Crosstalk desktop app
// that opens a Crosstalk server in its own window. No Node.js or local hub on the other person's PC.
//
//   node tools/build-cloud-setup.js                          server = CROSSTALK_CLOUD_URL or https://crosstalk.kiet.tech
//   node tools/build-cloud-setup.js --server https://host    another server
//
// Windows only (uses the .NET Framework C# compiler).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const server = (opt('--server') || process.env.CROSSTALK_CLOUD_URL || 'https://crosstalk.kiet.tech').trim().replace(/\/+$/, '');
if (!/^https?:\/\/[^\s/]+(:\d+)?$/.test(server)) throw new Error(`Not a server address: ${server} (use https://host)`);

const csc = [
  path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
].find((f) => fs.existsSync(f));
if (!csc) throw new Error('C# compiler (.NET Framework 4) not found');

const icon = path.join(root, 'app', 'crosstalk.ico');
const common = ['/nologo', '/target:winexe', '/optimize+', `/win32icon:${icon}`, '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll'];
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-cloud-'));
try {
  const app = path.join(work, 'Crosstalk.exe');
  execFileSync(csc, [...common, `/out:${app}`, path.join(root, 'app', 'CloudApp.cs')], { stdio: 'inherit' });
  const serverTxt = path.join(work, 'server.txt');
  fs.writeFileSync(serverTxt, server + '\n');
  const dist = path.join(root, 'dist');
  fs.mkdirSync(dist, { recursive: true });
  const out = path.join(dist, 'CrosstalkCloudSetup.exe');
  execFileSync(csc, [...common, `/out:${out}`, `/resource:${app},Crosstalk.exe`, `/resource:${serverTxt},server.txt`, path.join(root, 'app', 'CloudSetup.cs')], { stdio: 'inherit' });
  console.log(`Built ${out} (${(fs.statSync(out).size / 1024).toFixed(0)} KB) for ${server}`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
