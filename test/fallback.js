// OpenAI-compatible bots with fallbackModels (e.g. @gemini, @gemini-pro): a busy (503), gone (404) or
// over-quota (429) model hands the turn to the next one; other errors (400) stop at once.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-fallback-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (label) => console.log(`  ok ${++passed} - ${label}`);

// A fake Gemini: each model name says how it behaves.
const asked = [];
const STATUS = { busy: 503, gone: 404, quota: 429, bad: 400 };
const fake = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => (b += d));
  req.on('end', () => {
    const { model, messages } = JSON.parse(b);
    asked.push(model);
    // Gemini sends its errors wrapped in a list.
    const error = { error: { code: STATUS[model], message: `${model} says no` } };
    if (STATUS[model]) return res.writeHead(STATUS[model], { 'content-type': 'application/json' }).end(JSON.stringify(model === 'busy' ? [error] : error));
    const last = messages.at(-1).content;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: `answer from ${model} (${typeof last === 'string' ? last.length : 0} chars seen)` } }], usage: { prompt_tokens: 3, completion_tokens: 4 } }));
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${fake.address().port}/v1`;
const bot = (name, model, fallbackModels) => ({ name, provider: 'openai', baseUrl, model, ...(fallbackModels ? { fallbackModels } : {}), reply: 'mention', delayMs: 10 });
fs.writeFileSync(
  path.join(tmp, 'agents.json'),
  JSON.stringify({ humanName: 'tester', compactAfter: 0, bots: [bot('gem', 'busy', ['gone', 'quota', 'good']), bot('strict', 'bad', ['good']), bot('alone', 'busy'), bot('nofall', 'good')] }),
);
const PORT = 7700 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, CROSSTALK_PORT: String(PORT), CROSSTALK_DATA: path.join(tmp, 'data'), CROSSTALK_CONFIG: path.join(tmp, 'agents.json'), CROSSTALK_ACCOUNTS_DIR: path.join(tmp, 'accounts'), CROSSTALK_ENV_FILE: path.join(tmp, '.env') };
const hub = spawn(process.execPath, [path.join(root, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
hub.stdout.on('data', (d) => (log += d));
hub.stderr.on('data', (d) => (log += d));
async function until(fn, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(80);
  }
}
const post = (text) => fetch(`${BASE}/api/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ room: 'work', text }) }).then((r) => r.json());
const messages = () => fetch(`${BASE}/api/messages?room=work&limit=200`).then((r) => r.json()).then((d) => d.messages ?? d);
const reply = async (who, n0) => until(async () => (await messages()).slice(n0).find((m) => m.from === who || (m.from === 'crosstalk' && m.text.includes(`@${who}`))));

try {
  await until(() => fetch(`${BASE}/health`).then((r) => r.ok), 20000);

  let n0 = (await messages()).length;
  asked.length = 0;
  await post('@gem hello there');
  let m = await reply('gem', n0);
  assert.equal(m.from, 'gem');
  assert.match(m.text, /^answer from good/);
  assert.deepEqual(asked, ['busy', 'gone', 'quota', 'good']);
  ok('busy (503), gone (404) and over-quota (429) models hand over to the next; the last one answers');
  assert.match(log, /@gem: good answered \(busy: HTTP 503/);
  ok('the hub log says which model answered and why the others were skipped');

  n0 = (await messages()).length;
  asked.length = 0;
  await post('@strict hello');
  m = await reply('strict', n0);
  assert.equal(m.from, 'crosstalk');
  assert.match(m.text, /HTTP 400/);
  assert.deepEqual(asked, ['bad']);
  ok('a bad request (400) does not fall back: the error is shown');

  n0 = (await messages()).length;
  asked.length = 0;
  await post('@alone hi');
  m = await reply('alone', n0);
  assert.equal(m.from, 'crosstalk');
  assert.match(m.text, /HTTP 503/);
  assert.doesNotMatch(m.text, /also tried/);
  assert.match(m.text, /HTTP 503: busy says no/);
  ok('no fallbackModels: one try, the plain error');

  n0 = (await messages()).length;
  asked.length = 0;
  await post('@nofall hi');
  m = await reply('nofall', n0);
  assert.match(m.text, /^answer from good/);
  assert.deepEqual(asked, ['good']);
  ok('a working model answers on the first try');

  // The shipped config: @gemini and @gemini-pro both fall back to Flash.
  const ex = JSON.parse(fs.readFileSync(path.join(root, 'agents.example.json'), 'utf8')).bots;
  const g = ex.find((b) => b.name === 'gemini');
  const gp = ex.find((b) => b.name === 'gemini-pro');
  assert.ok(g && gp && g.apiKeyEnv === 'GEMINI_API_KEY' && gp.apiKeyEnv === 'GEMINI_API_KEY');
  assert.ok(!/gemini-2\.5/.test(g.model) && gp.fallbackModels.some((x) => /flash/.test(x)));
  ok('agents.example.json: @gemini (Flash) and @gemini-pro (Pro, then Flash) on GEMINI_API_KEY');
  console.log(`\nfallback: ${passed}/6 passed`);
} catch (e) {
  console.log(log.slice(-1500));
  throw e;
} finally {
  hub.kill();
  fake.close();
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true });
}
