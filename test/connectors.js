// Connector checks: found from a Claude Code config, per-bot choice, and secrets kept off command lines.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Connectors } from '../lib/connectors.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-conn-'));
const SECRET = 'Bearer test-secret-value-1234567890';
const claudeConfig = path.join(dir, 'claude.json');
fs.writeFileSync(
  claudeConfig,
  JSON.stringify({
    mcpServers: {
      astralis: { type: 'stdio', command: 'npx', args: ['-y', 'mcp-remote', 'https://example.test/mcp', '--header', 'Authorization:${AUTH_HEADER}'], env: { AUTH_HEADER: SECRET } },
      crosstalk: { type: 'http', url: 'http://127.0.0.1:7777/mcp' },
      notes: { type: 'http', url: 'https://notes.test/mcp', headers: { Authorization: SECRET } },
    },
    projects: { [os.homedir()]: { mcpServers: { Roblox_Studio: { type: 'stdio', command: 'cmd.exe', args: ['/c', 'mcp.bat'] } } } },
  }),
);
const codexHome = path.join(dir, 'codex');
fs.mkdirSync(codexHome);
fs.writeFileSync(path.join(codexHome, 'config.toml'), '[mcp_servers.astralis]\nurl = "https://x"\n\n[mcp_servers."odd name"]\ncommand = "x"\n');

let n = 0;
const check = (name, fn) => {
  fn();
  n++;
  console.log(`  ok  ${name}`);
};

const c = new Connectors(path.join(dir, 'data'), { claudeConfig });
check('finds Claude Code connectors, skips the hub itself', () => {
  const names = c.list().map((x) => x.name);
  assert.deepEqual(names.sort(), ['Roblox_Studio', 'astralis', 'notes']);
  assert.equal(c.list().find((x) => x.name === 'Roblox_Studio').source, 'Claude Code (home folder)');
});
check('listing shows no secrets', () => assert.ok(!JSON.stringify(c.info()).includes('test-secret')));
check('a bot with no connectors gets none', () => {
  assert.equal(c.claudeCode('claude'), null);
  const cx = c.codex('gpt', codexHome);
  assert.deepEqual(cx.names, []);
  assert.ok(cx.args.includes('mcp_servers.astralis.enabled=false') && cx.args.includes('mcp_servers."odd name".enabled=false'));
});
check('per-bot choice is saved and unknown names dropped', () => {
  assert.deepEqual(c.setBot('claude', ['astralis', 'Roblox_Studio', 'nope']), ['astralis', 'Roblox_Studio']);
  c.setBot('gpt', ['astralis', 'notes']);
  const again = new Connectors(path.join(dir, 'data'), { claudeConfig });
  assert.deepEqual(again.forBot('claude'), ['astralis', 'Roblox_Studio']);
});
check('Claude Code gets a temp --mcp-config with only its connectors', () => {
  const r = c.claudeCode('claude');
  const cfg = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  assert.deepEqual(Object.keys(cfg.mcpServers), ['astralis', 'Roblox_Studio']);
  assert.equal(r.allow, 'mcp__astralis,mcp__Roblox_Studio');
  fs.rmSync(r.file);
});
check('Codex gets its connectors with secrets only in the environment', () => {
  const r = c.codex('gpt', codexHome);
  assert.ok(!r.args.join(' ').includes('test-secret'), 'secret on the command line');
  assert.ok(Object.values(r.env).includes(SECRET));
  const ast = r.args.find((a) => a.startsWith('mcp_servers.ct_astralis='));
  assert.ok(ast.includes('env_vars=["AUTH_HEADER"]'));
  if (process.platform === 'win32') assert.ok(ast.includes('command="cmd.exe"'));
  const notes = r.args.find((a) => a.startsWith('mcp_servers.ct_notes='));
  assert.ok(/env_http_headers=\{Authorization="CT_MCP_H\d+"\}/.test(notes));
});
check('custom connectors can be added and removed', () => {
  c.addCustom({ name: 'blender', command: 'uvx "blender mcp"', env: 'KEY=abc' });
  assert.deepEqual(c.list().find((x) => x.name === 'blender').target, 'uvx blender mcp');
  c.setBot('claude', ['astralis', 'blender']);
  c.removeCustom('blender');
  assert.deepEqual(c.forBot('claude'), ['astralis']);
  assert.throws(() => c.addCustom({ name: 'crosstalk', command: 'x' }));
  assert.throws(() => c.addCustom({ name: 'bad name!', command: 'x' }));
});

fs.rmSync(dir, { recursive: true, force: true });
console.log(`connectors: all ${n} checks passed`);
