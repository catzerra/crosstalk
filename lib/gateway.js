// Connector gateway: lets agents that connect to Crosstalk's own MCP server (e.g. @mnemos) use the
// connectors you give them in Settings → Connectors. The hub runs those MCP servers itself (one
// process or HTTP session per connector, started on first use, stopped after 10 idle minutes) and
// passes tool calls through.

import { spawn } from 'node:child_process';

const PROTOCOL = '2025-06-18';
const IDLE_MS = 10 * 60_000;

function expand(s, env) {
  return String(s).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, k, d) => env[k] ?? process.env[k] ?? d ?? '');
}

class StdioClient {
  constructor(name, def, version) {
    this.name = name;
    this.def = def;
    this.version = version;
    this.seq = 0;
    this.wait = new Map();
    this.buf = '';
  }

  async start() {
    const env = { ...process.env };
    for (const [k, v] of Object.entries(this.def.env ?? {})) env[k] = expand(v, {});
    let cmd = expand(this.def.command, env);
    let args = (this.def.args ?? []).map(String);
    // mcp-remote expands ${VAR} in its own arguments; anything else gets them expanded here, as Claude Code does.
    if (!args.some((a) => /mcp-remote/.test(a))) args = args.map((a) => expand(a, env));
    if (process.platform === 'win32' && !/\.(exe|com)$/i.test(cmd) && !/[\\/]/.test(cmd) && cmd.toLowerCase() !== 'cmd') {
      args = ['/c', cmd, ...args];
      cmd = 'cmd.exe';
    }
    this.child = spawn(cmd, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => this.#data(d));
    this.child.stderr.on('data', () => {}); // servers log here
    this.child.on('error', (e) => this.#fail(e));
    this.child.on('exit', (code) => this.#fail(new Error(`${this.name} stopped (exit code ${code})`)));
    await this.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'crosstalk', version: this.version } }, 90_000);
    this.#send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  #fail(e) {
    this.dead = true;
    for (const w of this.wait.values()) w.reject(e);
    this.wait.clear();
  }

  #data(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
        const w = this.wait.get(m.id);
        if (!w) continue;
        this.wait.delete(m.id);
        if (m.error) w.reject(new Error(m.error.message || 'MCP error'));
        else w.resolve(m.result);
      } else if (m.id !== undefined && m.method) {
        // a request from the server (ping, roots/list, …)
        const result = m.method === 'roots/list' ? { roots: [] } : {};
        this.#send({ jsonrpc: '2.0', id: m.id, result });
      }
    }
  }

  #send(o) {
    if (this.dead) throw new Error(`${this.name} is not running`);
    this.child.stdin.write(JSON.stringify(o) + '\n');
  }

  request(method, params, timeoutMs = 600_000, signal) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(t);
        signal?.removeEventListener?.('abort', onAbort);
      };
      const onAbort = () => {
        this.wait.delete(id);
        done();
        try {
          this.#send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
        } catch {
          /* gone */
        }
        reject(new Error('cancelled'));
      };
      const t = setTimeout(() => {
        this.wait.delete(id);
        done();
        reject(new Error(`${this.name}: ${method} timed out`));
      }, timeoutMs);
      this.wait.set(id, { resolve: (v) => (done(), resolve(v)), reject: (e) => (done(), reject(e)) });
      signal?.addEventListener?.('abort', onAbort, { once: true });
      try {
        this.#send({ jsonrpc: '2.0', id, method, params });
      } catch (e) {
        this.wait.delete(id);
        done();
        reject(e);
      }
    });
  }

  close() {
    this.dead = true;
    try {
      this.child?.kill();
    } catch {
      /* gone */
    }
  }
}

class HttpClient {
  constructor(name, def, version) {
    this.name = name;
    this.def = def;
    this.version = version;
    this.seq = 0;
  }

  async start() {
    await this.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'crosstalk', version: this.version } }, 60_000);
    await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' }, 30_000).catch(() => {});
  }

  async #post(body, timeoutMs, signal) {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': PROTOCOL };
    for (const [k, v] of Object.entries(this.def.headers ?? {})) headers[k] = expand(v, this.def.env ?? {});
    if (this.sid) headers['mcp-session-id'] = this.sid;
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const res = await fetch(expand(this.def.url, {}), { method: 'POST', headers, body: JSON.stringify(body), signal: sig });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sid = sid;
    if (!res.ok && res.status !== 202) throw new Error(`${this.name}: HTTP ${res.status}`);
    return res;
  }

  async request(method, params, timeoutMs = 600_000, signal) {
    const id = ++this.seq;
    const res = await this.#post({ jsonrpc: '2.0', id, method, params }, timeoutMs, signal);
    const text = await res.text();
    const msgs = /text\/event-stream/.test(res.headers.get('content-type') ?? '')
      ? text
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => {
            try {
              return JSON.parse(l.slice(5));
            } catch {
              return null;
            }
          })
      : [JSON.parse(text)];
    const m = msgs.flat().find((x) => x?.id === id);
    if (!m) throw new Error(`${this.name}: no answer to ${method}`);
    if (m.error) throw new Error(m.error.message || 'MCP error');
    return m.result;
  }

  close() {}
}

export class Gateway {
  constructor(connectors, version = '') {
    this.connectors = connectors;
    this.version = version;
    this.clients = new Map(); // connector name → { client, key, starting, timer, tools }
  }

  async #client(name) {
    const def = this.connectors.definition(name);
    if (!def) throw new Error(`No connector named ${name}`);
    const key = JSON.stringify(def);
    let c = this.clients.get(name);
    if (c && (c.key !== key || c.client.dead)) {
      c.client.close();
      this.clients.delete(name);
      c = null;
    }
    if (!c) {
      const client = def.url ? new HttpClient(name, def, this.version) : new StdioClient(name, def, this.version);
      c = { client, key, starting: client.start() };
      this.clients.set(name, c);
      c.starting.catch(() => {
        client.close();
        if (this.clients.get(name) === c) this.clients.delete(name);
      });
    }
    await c.starting;
    clearTimeout(c.timer);
    c.timer = setTimeout(() => {
      c.client.close();
      if (this.clients.get(name) === c) this.clients.delete(name);
    }, IDLE_MS);
    c.timer.unref?.();
    return c;
  }

  async tools(name) {
    const c = await this.#client(name);
    if (!c.tools) {
      const out = [];
      let cursor;
      do {
        const r = await c.client.request('tools/list', cursor ? { cursor } : {}, 60_000);
        out.push(...(r.tools ?? []));
        cursor = r.nextCursor;
      } while (cursor && out.length < 500);
      c.tools = out;
    }
    return c.tools;
  }

  async call(name, tool, args, signal) {
    const c = await this.#client(name);
    return c.client.request('tools/call', { name: tool, arguments: args ?? {} }, 900_000, signal);
  }

  close() {
    for (const c of this.clients.values()) c.client.close();
    this.clients.clear();
  }
}
