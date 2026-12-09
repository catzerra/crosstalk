#!/usr/bin/env node
// Extra Claude Code sign-ins on this PC, like the second ChatGPT account (~/.codex-work).
//
//   node tools/claude-accounts.js            sets up ~/.claude-2 and ~/.claude-3
//   node tools/claude-accounts.js 2 3 4      pick the numbers yourself
//   node tools/claude-accounts.js --base E:\Claude
//                                            keep them on another drive (E:\Claude\claude-2, ...); remembered in
//                                            ~/.crosstalk/claude-accounts.json, and folders already in the old
//                                            place are moved there (sign-ins included)
//
// Each account is its own CLAUDE_CONFIG_DIR folder (its own sign-in, history and settings). This copies the
// MCP servers from your main Claude Code (~/.claude.json) into it, so every account has Astralis, Crosstalk,
// Roblox Studio and Blender (Blender is found in the Claude desktop app's extensions, the same way Crosstalk
// Desktop finds it). It also copies your global ~/.claude/CLAUDE.md, and adds `claude-N` functions to your
// PowerShell profile. Safe to run again: the sign-in in each folder is kept, only mcpServers is refreshed.
//
// Then, in a terminal: `claude-2` and sign in with /login (pick the other Claude account), same for `claude-3`.
// `claude-2 -Crosstalk` starts it already joined to Crosstalk as @claude-acct2.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = os.homedir();
const argv = process.argv.slice(2);
const nums = argv.filter((a) => /^\d+$/.test(a) && Number(a) >= 2);
const accounts = nums.length ? nums : ['2', '3'];

const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

// Where the account folders live: --base, else the last --base used, else the home folder (~/.claude-N).
const savedFile = path.join(home, '.crosstalk', 'claude-accounts.json');
const saved = readJson(savedFile) ?? {};
const bi = argv.indexOf('--base');
const base = path.resolve(bi >= 0 && argv[bi + 1] ? argv[bi + 1] : saved.base || home);
const folderOf = (b, n) => path.join(b, path.resolve(b) === path.resolve(home) ? `.claude-${n}` : `claude-${n}`);
if (base !== (saved.base || home)) {
  fs.mkdirSync(path.dirname(savedFile), { recursive: true });
  fs.writeFileSync(savedFile, JSON.stringify({ ...saved, base }, null, 2));
}

const main = readJson(path.join(home, '.claude.json'));
if (!main) {
  console.error('No ~/.claude.json: sign in to Claude Code once first.');
  process.exit(1);
}

// MCP servers: user scope, plus the ones added for the home folder only (Roblox Studio lives there).
const servers = { ...(main.projects?.[home.split(path.sep).join('/')]?.mcpServers ?? {}), ...(main.mcpServers ?? {}) };

// Blender: a Claude desktop app extension (a uv project), run with the uv the desktop app ships.
function blender() {
  const roots = [];
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'Claude'));
  const local = path.join(process.env.LOCALAPPDATA || '', 'Claude-Data');
  try {
    for (const d of fs.readdirSync(local)) roots.push(path.join(local, d));
  } catch {
    /* none */
  }
  for (const root of roots) {
    const extRoot = path.join(root, 'Claude Extensions');
    let exts = [];
    try {
      exts = fs.readdirSync(extRoot).filter((d) => /blender/i.test(d));
    } catch {
      continue;
    }
    for (const ext of exts) {
      const dir = path.join(extRoot, ext);
      const mc = readJson(path.join(dir, 'manifest.json'))?.server?.mcp_config;
      if (!mc?.command) continue;
      let uv = 'uv';
      try {
        const v = fs.readdirSync(path.join(root, 'uv-runtime')).filter((x) => /^uv-/.test(x)).sort().reverse()[0];
        const exe = v && path.join(root, 'uv-runtime', v, process.platform === 'win32' ? 'uv.exe' : 'uv');
        if (exe && fs.existsSync(exe)) uv = exe;
      } catch {
        /* uv on PATH */
      }
      const args = (mc.args ?? []).map((a) => String(a).split('${__dirname}').join(dir));
      return { type: 'stdio', command: uv, args: args[0] === 'run' ? ['run', '--directory', dir, ...args.slice(1)] : ['--directory', dir, ...args], env: {} };
    }
  }
  return null;
}

const bl = blender();
if (bl) servers.Blender = bl;

const names = Object.keys(servers);
for (const want of ['astralis', 'crosstalk', 'Roblox_Studio', 'Blender']) if (!names.includes(want)) console.warn(`! ${want} not found in your main Claude Code setup; skipped.`);

const claudeExe = [path.join(home, '.local', 'bin', 'claude.exe'), path.join(home, '.local', 'bin', 'claude')].find((f) => fs.existsSync(f)) ?? 'claude';

const dirs = {};
for (const n of accounts) {
  const dir = folderOf(base, n);
  dirs[n] = dir;
  // Moved to a new base: bring the old folder (sign-in, history) along. Copy then remove, since rename
  // can't cross drives.
  for (const old of [...new Set([folderOf(home, n), folderOf(saved.base || home, n)])]) {
    if (path.resolve(old) === path.resolve(dir) || !fs.existsSync(old) || fs.existsSync(dir)) continue;
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.cpSync(old, dir, { recursive: true, preserveTimestamps: true });
    fs.rmSync(old, { recursive: true, force: true });
    console.log(`moved ${old} -> ${dir}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '.claude.json');
  const cur = readJson(file) ?? {};
  cur.mcpServers = { ...(cur.mcpServers ?? {}), ...servers };
  fs.writeFileSync(file, JSON.stringify(cur, null, 2));
  const md = path.join(home, '.claude', 'CLAUDE.md');
  if (fs.existsSync(md) && !fs.existsSync(path.join(dir, 'CLAUDE.md'))) fs.copyFileSync(md, path.join(dir, 'CLAUDE.md'));
  const signedIn = 'oauthAccount' in cur;
  console.log(`${dir}: MCP ${names.join(', ')}; ${signedIn ? 'signed in' : 'not signed in yet: run claude-' + n + ' and /login'}`);
}

// The main sign-in (~/.claude) only has some servers at user scope; the agent launcher passes the rest
// (Blender, Roblox Studio) with --mcp-config so it doesn't touch the main config the desktop app also uses.
{
  const extra = Object.fromEntries(Object.entries(servers).filter(([k]) => !(k in (main.mcpServers ?? {}))));
  const f = path.join(home, '.crosstalk', 'claude-main-mcp.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ mcpServers: extra }, null, 2));
}

// PowerShell functions (Windows PowerShell 5.1 and PowerShell 7 profiles).
if (process.platform === 'win32') {
  const docs = path.join(home, 'Documents');
  const profiles = [path.join(docs, 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'), path.join(docs, 'PowerShell', 'Microsoft.PowerShell_profile.ps1')];
  const begin = '# >>> crosstalk claude accounts >>>';
  const end = '# <<< crosstalk claude accounts <<<';
  const fns = accounts
    .map(
      (n) => `function claude-${n} {
    param([switch]$Crosstalk, [Parameter(ValueFromRemainingArguments = $true)]$Rest)
    $previous = $env:CLAUDE_CONFIG_DIR
    $env:CLAUDE_CONFIG_DIR = "${dirs[n]}"
    try {
        if ($Crosstalk) {
            & "${claudeExe}" "Join Crosstalk: register as claude-acct${n} (chat 'Claude account ${n}', workspace $((Get-Location).Path)), read_messages, list_tasks and search_notes, then follow the Crosstalk work loop (wait_for_messages, mentions_only) until @k says stop. You have Astralis, Roblox Studio and Blender MCP; follow the CLAUDE.md rules." @Rest
        } else {
            & "${claudeExe}" @Rest
        }
    } finally { $env:CLAUDE_CONFIG_DIR = $previous }
}`,
    )
    .join('\n');
  const block = `${begin}
# Extra Claude Code sign-ins (own login + history in their own folder, same MCP servers as the main one).
# Made by crosstalk/tools/claude-accounts.js; run it again to refresh. Plain \`claude\` stays on the main account.
${fns}
${end}`;
  for (const p of profiles) {
    if (p.includes(`${path.sep}PowerShell${path.sep}`) && !fs.existsSync(path.dirname(p))) continue;
    let text = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    const re = new RegExp(`${begin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${end.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
    text = re.test(text) ? text.replace(re, block) : `${text.replace(/\s*$/, '')}${text.trim() ? '\n\n' : ''}${block}\n`;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    console.log(`PowerShell profile updated: ${p} (claude-${accounts.join(', claude-')})`);
  }
}
