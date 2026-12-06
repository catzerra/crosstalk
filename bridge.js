#!/usr/bin/env node
// stdio <-> Crosstalk bridge, for MCP clients that only launch local commands
// (Codex CLI, Claude Desktop, ...). Forwards each JSON-RPC line to the hub's
// /mcp endpoint and writes the reply back on stdout.
//
//   node bridge.js [agent-name]
//   env: AGENT_NAME, CROSSTALK_URL (default http://127.0.0.1:7777), CROSSTALK_TOKEN
import readline from 'node:readline';

const base = (process.env.CROSSTALK_URL || 'http://127.0.0.1:7777').replace(/\/+$/, '').replace(/\/mcp$/, '');
const name = process.env.AGENT_NAME || process.argv[2] || '';
const token = process.env.CROSSTALK_TOKEN || '';
const endpoint = `${base}/mcp${name ? `?agent=${encodeURIComponent(name)}` : ''}`;

let session = null;
let ready = Promise.resolve();

const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const hasId = (msg) => msg && !Array.isArray(msg) && msg.id !== undefined && msg.id !== null;

async function post(body) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(session ? { 'mcp-session-id': session } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body,
  });
  const sid = res.headers.get('mcp-session-id');
  if (sid) session = sid;
  return { status: res.status, text: res.status === 202 ? '' : await res.text() };
}

async function handle(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  let pending;
  if (!Array.isArray(msg) && msg.method === 'initialize') {
    pending = post(line);
    ready = pending.then(() => {}, () => {}); // later calls wait for the session id
  } else {
    await ready;
    pending = post(line);
  }
  try {
    const { status, text } = await pending;
    if (!text) return;
    let out;
    try {
      out = JSON.parse(text);
    } catch {
      out = null;
    }
    if (out && (Array.isArray(out) || out.jsonrpc)) return write(out);
    if (hasId(msg)) write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: `Crosstalk hub: HTTP ${status} ${out?.error ?? text.slice(0, 200)}` } });
  } catch (e) {
    if (hasId(msg)) {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: `Crosstalk hub not reachable at ${base} (${e.cause?.code || e.message}). Start it with "npm start" in the crosstalk folder.` },
      });
    }
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (line.trim()) handle(line);
});
rl.on('close', () => {
  if (!session) process.exit(0);
  fetch(`${base}/mcp`, { method: 'DELETE', headers: { 'mcp-session-id': session, ...(token ? { authorization: `Bearer ${token}` } : {}) } })
    .catch(() => {})
    .finally(() => process.exit(0));
});
