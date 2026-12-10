import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { cleanName } from './store.js';

// Hubs with accounts: each person adds their own AI agents, paid with their own API key.
// Saved in data/userbots.json; API keys are encrypted with data/userbots.key (AES-256-GCM) and are
// never sent back to any page. Only the owner sees or talks to their agents (see Bots.addPrivate).

// What people can add. "openai" kinds talk to any OpenAI-compatible endpoint.
export const KINDS = {
  claude: { label: 'Claude (Anthropic API key)', brand: 'Claude', provider: 'anthropic', model: 'claude-sonnet-5-5', keyHint: 'sk-ant-…' },
  chatgpt: { label: 'ChatGPT (OpenAI API key)', brand: 'ChatGPT', provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol', keyHint: 'sk-…' },
  gemini: { label: 'Gemini (Google AI Studio key)', brand: 'Gemini', provider: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.6-flash', fallbackModels: ['gemini-3.5-flash', 'gemini-flash-lite-latest'], keyHint: 'AIza… or AQ.…' },
  openrouter: { label: 'OpenRouter (any model)', brand: 'OpenRouter', provider: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/auto', keyHint: 'sk-or-…' },
  groq: { label: 'Groq', brand: 'Groq', provider: 'openai', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', keyHint: 'gsk_…' },
  deepseek: { label: 'DeepSeek', brand: 'DeepSeek', provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', keyHint: 'sk-…' },
  xai: { label: 'Grok (xAI)', brand: 'Grok', provider: 'openai', baseUrl: 'https://api.x.ai/v1', model: 'grok-4', keyHint: 'xai-…' },
  custom: { label: 'Other OpenAI-compatible API', brand: 'AI', provider: 'openai', model: '', keyHint: 'API key', custom: true },
  'claude-code': { label: 'Claude Code (your Claude sign-in or API key)', brand: 'Claude', provider: 'claude-code', model: '', keyHint: 'sk-ant-…', cli: true },
  codex: { label: 'Codex (your ChatGPT sign-in or API key)', brand: 'ChatGPT', provider: 'codex', model: '', keyHint: 'sk-…', cli: true, risky: true },
  // Runs on the owner's own PC (Crosstalk Desktop → PC tools → Mnemos) with their Mnemos plan; no API key.
  mnemos: { label: 'Mnemos (runs on your PC, your Mnemos plan)', brand: 'Mnemos', provider: 'mnemos', model: '', keyHint: '', pc: true },
  // Offline test bot, only when the tests ask for it.
  ...(process.env.CROSSTALK_TEST_ECHO === '1' ? { echo: { label: 'Echo (test)', brand: 'Echo', provider: 'echo', model: '', keyHint: 'anything' } } : {}),
};

const MAX_PER_USER = 12;

// Connector names as Crosstalk Desktop shares them (same rule as lib/pclink.js).
function cleanConnectors(list) {
  const ok = (Array.isArray(list) ? list : []).map((n) => String(n ?? '').trim()).filter((n) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/.test(n));
  return [...new Set(ok)].slice(0, 24);
}

// A person's custom endpoint must be a public https address (no reaching into the server's own network).
export function publicHttpsUrl(raw) {
  let u;
  try {
    u = new URL(String(raw ?? '').trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || !h.includes('.') && !net.isIP(h)) return null;
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224) return null;
  }
  if (net.isIPv6(h) && (h === '::1' || h === '::' || /^(fc|fd|fe8|fe9|fea|feb)/.test(h) || h.startsWith('::ffff:'))) return null;
  return u.toString().replace(/\/+$/, '');
}

export class UserBots {
  constructor(dataDir, bots) {
    this.bots = bots;
    this.dir = path.join(dataDir, 'userbots');
    this.file = path.join(dataDir, 'userbots.json');
    this.keyFile = path.join(dataDir, 'userbots.key');
    this.state = { bots: [], settings: { memberCodex: false }, hubShares: {} };
    try {
      this.state = { ...this.state, ...JSON.parse(fs.readFileSync(this.file, 'utf8')) };
    } catch {
      /* none yet */
    }
  }

  #key() {
    if (!this.secret) {
      if (!fs.existsSync(this.keyFile)) fs.writeFileSync(this.keyFile, crypto.randomBytes(32).toString('base64'), { mode: 0o600 });
      this.secret = Buffer.from(fs.readFileSync(this.keyFile, 'utf8').trim(), 'base64');
    }
    return this.secret;
  }

  #seal(text) {
    if (!text) return '';
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.#key(), iv);
    const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
    return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
  }

  #open(sealed) {
    if (!sealed) return '';
    try {
      const [iv, tag, enc] = sealed.split('.').map((s) => Buffer.from(s, 'base64'));
      const d = crypto.createDecipheriv('aes-256-gcm', this.#key(), iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
    } catch {
      return '';
    }
  }

  #save() {
    fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2), { mode: 0o600 });
  }

  #raw(e) {
    // Gemini agents fall back to the other Flash models when theirs is busy or gone (older saved ones name
    // gemini-2.5-flash, which Google closed to new keys).
    const k = KINDS[e.kind];
    const fallbackModels = k?.fallbackModels ? [...(e.model === 'gemini-2.5-flash' ? [k.model] : []), ...k.fallbackModels].filter((m) => m !== e.model) : undefined;
    return { ...e, ...(fallbackModels?.length ? { fallbackModels } : {}), shared: [...(e.shared ?? [])], apiKey: this.#open(e.key), home: path.join(this.dir, e.owner) };
  }

  // Start everyone's saved agents (at hub start).
  async loadAll() {
    for (const e of this.state.bots) {
      try {
        await this.bots.addPrivate(this.#raw(e));
      } catch (err) {
        console.warn(`[userbots] @${e.name}: ${err.message}`);
      }
    }
  }

  get settings() {
    return { memberCodex: Boolean(this.state.settings?.memberCodex) };
  }

  setSettings(patch) {
    this.state.settings = { ...this.settings, ...(typeof patch.memberCodex === 'boolean' ? { memberCodex: patch.memberCodex } : {}) };
    this.#save();
    return this.settings;
  }

  // The AI behind an agent, for "@k's Claude" labels.
  brandOf(name) {
    const e = this.state.bots.find((b) => b.name === name);
    return e ? KINDS[e.kind]?.brand ?? null : null;
  }

  ownerOf(name) {
    return this.state.bots.find((b) => b.name === name)?.owner ?? null;
  }

  list(owner) {
    const live = new Map(this.bots.privateOf(owner).map((b) => [b.name, b]));
    return this.state.bots
      .filter((e) => e.owner === owner)
      .map((e) => ({ name: e.name, kind: e.kind, label: KINDS[e.kind]?.label ?? e.kind, model: e.model || '', baseUrl: e.baseUrl || '', persona: e.persona || '', hasKey: Boolean(e.key), shared: e.shared ?? [], guestPc: e.guestPc ?? [], status: live.get(e.name)?.status ?? 'stopped' }));
  }

  // People an agent is shared with (they can see it and talk to it in their own DM with it, on its owner's plan).
  sharedWith(name) {
    return this.state.bots.find((b) => b.name === name)?.shared ?? [];
  }

  // The hub's own bots (@claude, @gpt) run on the hub owner's sign-ins, so they are the owner's: only the owner
  // and the people listed here see them and can use them. { botName: [usernames] }
  hubShared(name) {
    return this.state.hubShares?.[name] ?? [];
  }

  shareHub(owner, name, people, isPerson) {
    const list = [...new Set((Array.isArray(people) ? people : []).map((p) => cleanName(p)).filter(Boolean))].filter((p) => p !== owner);
    if (list.length > 50) throw new Error('Share with up to 50 people');
    const bad = list.find((p) => !isPerson(p));
    if (bad) throw new Error(`There is no @${bad} on this hub`);
    this.state.hubShares = { ...(this.state.hubShares ?? {}) };
    if (list.length) this.state.hubShares[name] = list;
    else delete this.state.hubShares[name];
    this.#save();
    return list;
  }

  // isPerson(n): n is an account on this hub. pcTools: the owner's PC connectors (Crosstalk Desktop → PC
  // tools) those people may use through it, in their own DM with it; undefined keeps the current list.
  share(owner, name, people, isPerson, pcTools) {
    const e = this.state.bots.find((b) => b.name === name && b.owner === owner);
    if (!e) throw new Error(`You have no AI agent named @${name}`);
    const list = [...new Set((Array.isArray(people) ? people : []).map((p) => cleanName(p)).filter(Boolean))].filter((p) => p !== owner);
    if (list.length > 50) throw new Error('Share with up to 50 people');
    const bad = list.find((p) => !isPerson(p));
    if (bad) throw new Error(`There is no @${bad} on this hub`);
    if (pcTools !== undefined && !KINDS[e.kind]?.cli && (Array.isArray(pcTools) ? pcTools : []).length) throw new Error('Only Claude Code and Codex agents can use PC tools');
    const pc = pcTools === undefined ? e.guestPc ?? [] : cleanConnectors(pcTools);
    e.shared = list;
    e.guestPc = list.length ? pc : []; // not shared with anyone: no guest PC tools either
    this.#save();
    const live = this.bots.bots.get(name);
    if (live) {
      live.shared = [...list];
      live.guestPc = [...e.guestPc];
    }
    return list;
  }

  // Someone's account is gone or renamed: fix the share lists that name them.
  #renameShared(from, to) {
    let n = 0;
    for (const b of this.state.bots) {
      if (!b.shared?.includes(from)) continue;
      b.shared = [...new Set(b.shared.map((p) => (p === from ? to : p)).filter((p) => p && p !== b.owner))];
      const live = this.bots.bots.get(b.name);
      if (live) live.shared = [...b.shared];
      n++;
    }
    for (const [bot, list] of Object.entries(this.state.hubShares ?? {})) {
      if (!list.includes(from)) continue;
      this.state.hubShares[bot] = [...new Set(list.map((p) => (p === from ? to : p)).filter(Boolean))];
      n++;
    }
    return n;
  }

  // body: { name, kind, model, baseUrl, apiKey, persona }. taken(name) says whether the @name is in use.
  async add(owner, body, { taken, isOwner = false } = {}) {
    const kind = KINDS[body.kind] ? body.kind : null;
    if (!kind) throw new Error('Pick what kind of AI to add');
    const k = KINDS[kind];
    if (k.risky && !isOwner && !this.settings.memberCodex) throw new Error('The hub owner has not turned on Codex agents for members');
    if (this.state.bots.filter((b) => b.owner === owner).length >= MAX_PER_USER) throw new Error(`You can have up to ${MAX_PER_USER} AI agents`);
    const base = cleanName(body.name);
    if (!base || base.length > 30) throw new Error('Give it a name: letters, digits, - _ . (up to 30)');
    // Your agents carry your name (claude-kiet), so two people's "claude" never collide.
    const name = base.endsWith(`-${owner}`) ? base : cleanName(`${base}-${owner}`);
    if (!name || taken(name)) throw new Error(`@${name} is taken, pick another name`);
    const apiKey = k.pc ? '' : String(body.apiKey ?? '').trim();
    // Claude Code / Codex can run on your own sign-ins instead (Settings → AI agents → Sign-ins).
    if (!apiKey && !k.cli && !k.pc) throw new Error('Paste your API key');
    if (apiKey.length > 400 || /\s/.test(apiKey)) throw new Error('That does not look like an API key');
    let baseUrl = k.baseUrl ?? '';
    if (k.custom) {
      baseUrl = publicHttpsUrl(body.baseUrl);
      if (!baseUrl) throw new Error('Give the API address as a public https:// URL (for example https://api.example.com/v1)');
    }
    const model = String(body.model ?? '').trim().slice(0, 120) || k.model;
    if (k.provider === 'openai' && !model) throw new Error('Say which model to use');
    const entry = {
      name,
      owner,
      kind,
      provider: k.provider,
      model,
      baseUrl,
      persona: String(body.persona ?? '').trim().slice(0, 600),
      key: this.#seal(apiKey),
      added: Date.now(),
    };
    this.state.bots.push(entry);
    this.#save();
    const status = await this.bots.addPrivate(this.#raw(entry));
    return { name, status };
  }

  remove(owner, name) {
    const i = this.state.bots.findIndex((b) => b.name === name && b.owner === owner);
    if (i < 0) throw new Error(`You have no AI agent named @${name}`);
    this.state.bots.splice(i, 1);
    this.#save();
    this.bots.removePrivate(name);
  }

  // An account was deleted: its agents go with it.
  removeOwner(owner) {
    if (this.#renameShared(owner, null)) this.#save();
    const mine = this.state.bots.filter((b) => b.owner === owner);
    if (!mine.length) return;
    this.state.bots = this.state.bots.filter((b) => b.owner !== owner);
    this.#save();
    for (const b of mine) this.bots.removePrivate(b.name);
  }

  // A username changed: move the agents (their names keep the old suffix; they stay working).
  renameOwner(from, to) {
    let n = this.#renameShared(from, to);
    for (const b of this.state.bots) if (b.owner === from) (b.owner = to), n++;
    if (!n) return;
    this.#save();
    for (const bot of this.bots.bots.values()) if (bot.owner === from) (bot.owner = to), (bot.home = path.join(this.dir, to));
  }
}
