// Connector checks: found from a Claude Code config, per-bot choice, and secrets kept off command lines.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Connectors } from '../lib/connectors.js';
import { Gateway } from '../lib/gateway.js';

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

// The gateway runs a connector for an MCP agent: a tiny fake stdio MCP server.
const fake = path.join(dir, 'fake-mcp.mjs');
fs.writeFileSync(
  fake,
  `import readline from 'node:readline';
const out = (o) => process.stdout.write(JSON.stringify(o) + String.fromCharCode(10));
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake' } } });
  else if (m.method === 'tools/list') out({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: { t: { type: 'string' } } } }] } });
  else if (m.method === 'tools/call') out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'echo:' + m.params.arguments.t + ':' + process.env.FAKE_KEY }] } });
});`,
);
c.addCustom({ name: 'fake', command: `"${process.execPath}" "${fake}"`, env: 'FAKE_KEY=k1' });
c.setBot('mnemos', ['fake']);
const gw = new Gateway(c, 'test');
const tools = await gw.tools('fake');
check('gateway lists the tools of a connector', () => assert.deepEqual(tools.map((t) => t.name), ['echo']));
const res = await gw.call('fake', 'echo', { t: 'hi' });
check('gateway calls a tool with the connector env', () => assert.equal(res.content[0].text, 'echo:hi:k1'));
gw.close();

fs.rmSync(dir, { recursive: true, force: true });
console.log(`connectors: all ${n} checks passed`);
