// User accounts for a hub that several people log in to (CROSSTALK_USERS=1, e.g. on a server).
// Kept in data/users.json: password hashes (scrypt), hashed session cookies, hashed personal agent keys
// and invite codes. Plain passwords, cookies and keys are never written to disk.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { cleanName } from './store.js';

const SESSION_DAYS = 30;
const INVITE_DAYS = 7;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');

// Async scrypt so a flood of logins doesn't block the hub.
function hashPassword(pw, salt = rand(16)) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(String(pw), salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, key) => (e ? reject(e) : resolve({ salt, hash: key.toString('base64url') }))),
  );
}

export class Users extends EventEmitter {
  constructor(dataDir) {
    super();
    this.file = path.join(dataDir, 'users.json');
    this.state = { users: {}, sessions: {}, invites: {}, setup: null, agents: {}, retired: [] };
    if (fs.existsSync(this.file)) {
      // A broken users.json must not silently reopen setup mode: stop and say so.
      try {
        Object.assign(this.state, JSON.parse(fs.readFileSync(this.file, 'utf8')));
      } catch (e) {
        throw new Error(`${this.file} is damaged (${e.message}). Restore it from ${this.file}.bak or a backup; the hub will not start without it.`);
      }
    }
    this.state.agents ??= {};
    this.state.retired ??= [];
    this.state.bans ??= [];
    this.state.access ??= null;
    this.#prune();
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.file + '.bak');
    fs.renameSync(tmp, this.file);
    this.emit('change');
  }

  #prune() {
    const now = Date.now();
    for (const [k, s] of Object.entries(this.state.sessions)) if (s.exp < now || !this.state.users[s.u]) delete this.state.sessions[k];
    for (const [k, i] of Object.entries(this.state.invites)) if (i.exp < now || i.uses <= 0) delete this.state.invites[k];
  }

  count() {
    return Object.keys(this.state.users).length;
  }
  has(name) {
    return Boolean(this.state.users[name]);
  }
  get(name) {
    return this.state.users[name] ?? null;
  }
  names() {
    return Object.keys(this.state.users);
  }
  list() {
    const live = {};
    for (const s of Object.values(this.state.sessions)) live[s.u] = (live[s.u] ?? 0) + 1;
    return Object.entries(this.state.users)
      .map(([username, u]) => ({ username, role: u.role, created: u.created, lastSeen: u.lastSeen ?? 0, sessions: live[username] ?? 0, hasKey: Boolean(u.keyHash), lastIp: u.lastIp ?? '', ips: u.ips ?? [], email: u.email ?? '', google: Boolean(u.google) }))
      .sort((a, b) => (a.role === b.role ? a.username.localeCompare(b.username) : a.role === 'admin' ? -1 : 1));
  }

  // Usernames: 3 to 30 characters for everyone; the owner may pick any name (1 to 40).
  static checkName(raw, { owner = false } = {}) {
    const n = cleanName(raw);
    const [min, max] = owner ? [1, 40] : [3, 30];
    if (!n || n.length < min || n.length > max) throw new Error(`A username needs ${min} to ${max} letters, digits, - _ or .`);
    return n;
  }
  static checkPassword(pw) {
    const s = String(pw ?? '');
    if (s.length < 8) throw new Error('Use a password of at least 8 characters');
    if (s.length > 200) throw new Error('That password is too long');
    return s;
  }

  async create({ username, password, role = 'member', owner = false }) {
    const n = Users.checkName(username, { owner });
    if (this.state.users[n] || this.blocksName(n)) throw new Error(`@${n} is already taken`);
    const { salt, hash } = await hashPassword(Users.checkPassword(password));
    if (this.state.users[n]) throw new Error(`@${n} is already taken`);
    this.#unretire(n);
    this.state.users[n] = { role: role === 'admin' ? 'admin' : 'member', salt, hash, created: Date.now(), lastSeen: 0 };
    this.save();
    return n;
  }

  async verify(username, password) {
    const n = cleanName(username);
    const u = n && this.state.users[n];
    // Hash anyway so a wrong username takes as long as a wrong password.
    const { hash } = await hashPassword(String(password ?? '').slice(0, 200), u?.salt ?? 'no-such-user-salt');
    if (!u) return null;
    const a = Buffer.from(hash);
    const b = Buffer.from(u.hash);
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? n : null;
  }

  // A reset by an admin also turns off the person's agent key (it may be what leaked).
  async setPassword(name, password, { dropKey = false } = {}) {
    const u = this.state.users[name];
    if (!u) throw new Error('No such user');
    Object.assign(u, await hashPassword(Users.checkPassword(password)));
    delete u.noPassword;
    delete u.reset;
    if (dropKey) {
      delete u.keyHash;
      delete u.keyCreated;
    }
    this.endSessions(name);
  }

  setRole(name, role) {
    const u = this.state.users[name];
    if (!u) throw new Error('No such user');
    const next = role === 'admin' ? 'admin' : 'member';
    if (u.role === 'admin' && next !== 'admin' && this.list().filter((x) => x.role === 'admin').length < 2) throw new Error('Keep at least one admin');
    u.role = next;
    this.save();
  }

  remove(name) {
    const u = this.state.users[name];
    if (!u) throw new Error('No such user');
    if (u.role === 'admin' && this.list().filter((x) => x.role === 'admin').length < 2) throw new Error('Keep at least one admin');
    delete this.state.users[name];
    this.#retire(name);
    this.endSessions(name);
  }

  // Names of removed or renamed accounts are not handed out again while they have history (their old DMs
  // stay theirs). The hub sets `nameUsed(name)`; a retired name with no messages, DMs or private-room
  // places can be taken again.
  #retire(name) {
    if (!this.state.retired.includes(name)) this.state.retired.push(name);
  }
  #unretire(name) {
    this.state.retired = this.state.retired.filter((n) => n !== name);
  }
  isRetired(name) {
    return this.state.retired.includes(name);
  }
  blocksName(name) {
    return this.isRetired(name) && (this.nameUsed ? Boolean(this.nameUsed(name)) : true);
  }

  // ---------- which account owns each MCP agent name ----------

  agentOwner(name) {
    return this.state.agents[name] ?? null;
  }
  claimAgent(name, account) {
    if (!name || !account || this.state.agents[name]) return;
    this.state.agents[name] = account;
    this.save();
  }

  rename(from, to, { owner = false } = {}) {
    const n = Users.checkName(to, { owner });
    if (from === n) return n;
    if (this.state.users[n]) throw new Error(`@${n} is already taken`);
    const u = this.state.users[from];
    if (!u) throw new Error('No such user');
    if (!owner && this.blocksName(n)) throw new Error(`@${n} is already taken`);
    if (owner) delete this.state.agents[n]; // the hub owner takes the name over from any MCP agent that had it
    this.#unretire(n);
    this.state.users[n] = u;
    delete this.state.users[from];
    this.#retire(from);
    for (const s of Object.values(this.state.sessions)) if (s.u === from) s.u = n;
    for (const [a, o] of Object.entries(this.state.agents)) if (o === from) this.state.agents[a] = n;
    this.save();
    return n;
  }

  // ---------- sessions (the login cookie) ----------

  newSession(name) {
    const token = rand(32);
    this.#prune();
    this.state.sessions[sha(token)] = { u: name, created: Date.now(), exp: Date.now() + SESSION_DAYS * 864e5 };
    this.touch(name, true);
    this.save();
    return { token, maxAge: SESSION_DAYS * 86400 };
  }
  fromSession(token) {
    if (!token) return null;
    const s = this.state.sessions[sha(token)];
    if (!s || s.exp < Date.now() || !this.state.users[s.u]) return null;
    this.touch(s.u);
    return s.u;
  }
  endSession(token) {
    if (token && delete this.state.sessions[sha(token)]) this.save();
  }
  endSessions(name) {
    for (const [k, s] of Object.entries(this.state.sessions)) if (s.u === name) delete this.state.sessions[k];
    this.save();
  }
  touch(name, force, ip) {
    const u = this.state.users[name];
    if (!u) return;
    const now = Date.now();
    const newIp = ip && u.lastIp !== ip;
    if (newIp) {
      u.lastIp = ip;
      u.ips = [ip, ...(u.ips ?? []).filter((x) => x !== ip)].slice(0, 5);
    }
    if (force || newIp || now - (u.lastSeen ?? 0) > 60_000) {
      u.lastSeen = now;
      if (!force) this.save();
    }
  }

  // ---------- IP bans: "1.2.3.4", or a prefix with * ("1.2.3.*", "2001:db8:1:2:*") ----------

  static checkIp(raw) {
    const ip = String(raw ?? '').trim().toLowerCase();
    if (!/^[0-9a-f.:]+[*]?$/.test(ip) || ip.length < 2 || ip.length > 45 || ip === '*') throw new Error('Type an IP address like 203.0.113.7, or a range like 203.0.113.*');
    return ip;
  }
  banned(ip) {
    const a = String(ip ?? '').toLowerCase().replace(/^::ffff:/, '');
    if (!a) return null;
    return this.state.bans.find((b) => (b.ip.endsWith('*') ? a.startsWith(b.ip.slice(0, -1)) : a === b.ip)) ?? null;
  }
  ban(ip, by, note = '') {
    const n = Users.checkIp(ip);
    if (!this.state.bans.some((b) => b.ip === n)) this.state.bans.push({ ip: n, by, note: String(note ?? '').slice(0, 120), at: Date.now() });
    this.save();
    return n;
  }
  unban(ip) {
    const before = this.state.bans.length;
    this.state.bans = this.state.bans.filter((b) => b.ip !== String(ip ?? '').trim().toLowerCase());
    if (this.state.bans.length !== before) this.save();
  }
  listBans() {
    return [...this.state.bans].sort((a, b) => b.at - a.at);
  }
  // Who has used an address (shown next to a ban).
  usersOnIp(ip) {
    return Object.entries(this.state.users).filter(([, u]) => (u.ips ?? []).includes(ip)).map(([n]) => n);
  }

  // ---------- access code: an exclusive hub needs it before the login page shows ----------
  // Stored hashed. Passing it sets a gate cookie (an HMAC of the code's version, so changing the code
  // locks everyone out of the login page again; logged-in people stay logged in).

  accessInfo() {
    const a = this.state.access;
    return a ? { on: true, signup: Boolean(a.signup), hint: a.hint, changed: a.changed } : { on: false, signup: false };
  }
  setAccess(code, { signup = false } = {}) {
    if (code === null || code === '') {
      this.state.access = null;
    } else {
      const c = String(code).trim();
      if (c.length < 4 || c.length > 64) throw new Error('Use an access code of 4 to 64 characters');
      this.state.access = { hash: sha('ct-access:' + c), signup: Boolean(signup), secret: rand(32), hint: c.slice(0, 2), changed: Date.now() };
    }
    this.save();
  }
  setAccessSignup(on) {
    if (!this.state.access) throw new Error('Set an access code first');
    this.state.access.signup = Boolean(on);
    this.save();
  }
  checkAccess(code) {
    const a = this.state.access;
    if (!a) return true;
    const x = Buffer.from(sha('ct-access:' + String(code ?? '').trim()));
    const y = Buffer.from(a.hash);
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  }
  gateToken() {
    const a = this.state.access;
    return a ? crypto.createHmac('sha256', a.secret).update('gate').digest('base64url') : '';
  }
  gateOk(token) {
    const a = this.state.access;
    if (!a) return true;
    const want = Buffer.from(this.gateToken());
    const got = Buffer.from(String(token ?? ''));
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  }
  // Sign up with the access code itself (when the admin allows it), no invite link needed.
  async signupWithCode({ code, username, password }) {
    if (!this.state.access?.signup) throw new Error('Sign-up with the access code is off. Ask for an invite link.');
    if (!this.checkAccess(code)) throw new Error('Wrong access code');
    return this.create({ username, password, role: 'member' });
  }

  // ---------- personal agent keys (MCP / API for that person's own agents) ----------

  newKey(name) {
    const u = this.state.users[name];
    if (!u) throw new Error('No such user');
    const key = 'ctk_' + rand(24);
    u.keyHash = sha(key);
    u.keyCreated = Date.now();
    this.save();
    return key;
  }
  dropKey(name) {
    const u = this.state.users[name];
    if (u?.keyHash) {
      delete u.keyHash;
      delete u.keyCreated;
      this.save();
    }
  }
  fromKey(key) {
    if (!key || !String(key).startsWith('ctk_')) return null;
    const h = sha(key);
    const hit = Object.entries(this.state.users).find(([, u]) => u.keyHash && u.keyHash === h);
    if (!hit) return null;
    this.touch(hit[0]);
    return hit[0];
  }

  // ---------- email (confirmed by a link before it counts), password reset, Google sign-in ----------
  // Only hashes of the one-time tokens are stored, each with a short expiry.

  hasPassword(name) {
    const u = this.state.users[name];
    return Boolean(u && !u.noPassword);
  }
  byEmail(email) {
    const e = String(email ?? '').toLowerCase();
    if (!e) return null;
    return Object.keys(this.state.users).find((n) => this.state.users[n].email === e) ?? null;
  }
  emailInfo(name) {
    const u = this.state.users[name];
    const p = u?.emailPending && u.emailPending.exp > Date.now() ? u.emailPending.email : '';
    return { email: u?.email ?? '', pending: p, google: Boolean(u?.google), googleEmail: u?.googleEmail ?? '', hasPassword: this.hasPassword(name) };
  }
  // Start changing the email: returns a token for the confirmation link (24 hours).
  requestEmail(name, email) {
    const u = this.state.users[name];
    if (!u) throw new Error('No such user');
    const e = String(email).toLowerCase();
    const other = this.byEmail(e);
    if (other && other !== name) throw new Error('Another account already uses that email');
    if (u.email === e) throw new Error('That is already your email');
    const token = rand(24);
    u.emailPending = { email: e, hash: sha('ct-email:' + token), exp: Date.now() + 864e5 };
    this.save();
    return token;
  }
  confirmEmail(token) {
    const h = sha('ct-email:' + String(token ?? ''));
    const name = Object.keys(this.state.users).find((n) => this.state.users[n].emailPending?.hash === h);
    const u = name && this.state.users[name];
    if (!u || u.emailPending.exp < Date.now()) throw new Error('That link is not valid any more. Set your email again in Settings.');
    const e = u.emailPending.email;
    const other = this.byEmail(e);
    if (other && other !== name) throw new Error('Another account already uses that email');
    u.email = e;
    delete u.emailPending;
    this.save();
    return name;
  }
  dropEmail(name) {
    const u = this.state.users[name];
    if (!u) return;
    delete u.email;
    delete u.emailPending;
    delete u.reset;
    this.save();
  }

  // A reset link (30 minutes, one at a time). Returns null when the account has no email.
  newReset(name) {
    const u = this.state.users[name];
    if (!u?.email) return null;
    const token = rand(24);
    u.reset = { hash: sha('ct-reset:' + token), exp: Date.now() + 30 * 60_000 };
    this.save();
    return token;
  }
  checkReset(token) {
    if (!token) return null;
    const h = sha('ct-reset:' + String(token));
    const name = Object.keys(this.state.users).find((n) => this.state.users[n].reset?.hash === h);
    return name && this.state.users[name].reset.exp > Date.now() ? name : null;
  }
  // Sets the new password (which ends every session of that account) and spends the token.
  async useReset(token, password) {
    const name = this.checkReset(token);
    if (!name) throw new Error('That reset link is not valid any more. Ask for a new one.');
    Users.checkPassword(password);
    const u = this.state.users[name];
    const r = u.reset;
    delete u.reset; // single use, even while the hash runs
    try {
      await this.setPassword(name, password);
    } catch (e) {
      u.reset ??= r;
      throw e;
    }
    return name;
  }

  byGoogle(sub) {
    if (!sub) return null;
    return Object.keys(this.state.users).find((n) => this.state.users[n].google === String(sub)) ?? null;
  }
  // Link a Google account. A verified Google email also becomes the account's email when it has none.
  linkGoogle(name, { sub, email = '', emailVerified = false }) {
    const u = this.state.users[name];
    if (!u) throw new Error('No such user');
    const other = this.byGoogle(sub);
    if (other && other !== name) throw new Error('That Google account is already linked to another account here');
    u.google = String(sub);
    u.googleEmail = email;
    if (emailVerified && email && !u.email && !this.byEmail(email)) u.email = email;
    this.save();
  }
  unlinkGoogle(name) {
    const u = this.state.users[name];
    if (!u) throw new Error('No such user');
    if (u.noPassword) throw new Error('Set a password first (Forgot password? on the login page), or you could not log in any more');
    delete u.google;
    delete u.googleEmail;
    this.save();
  }
  // A new account that signs in with Google only (no password until they set one through a reset).
  async createGoogle({ username, role = 'member', sub, email = '', emailVerified = false }) {
    if (this.byGoogle(sub)) throw new Error('That Google account already has an account here');
    const n = await this.create({ username, password: rand(24), role });
    this.state.users[n].noPassword = true;
    this.linkGoogle(n, { sub, email, emailVerified });
    return n;
  }
  // Spend one use of an invite (for a Google sign-up); give it back with returnInvite if that fails.
  takeInvite(code) {
    const i = this.checkInvite(code);
    if (!i) throw new Error('That invite link is not valid any more. Ask for a new one.');
    i.uses -= 1;
    return i;
  }
  returnInvite(i) {
    i.uses += 1;
  }

  // ---------- invites ----------

  newInvite(by, { role = 'member', uses = 1, days = INVITE_DAYS } = {}) {
    const code = rand(12);
    this.#prune();
    this.state.invites[sha(code)] = {
      by,
      role: role === 'admin' ? 'admin' : 'member',
      uses: Math.min(Math.max(Number(uses) || 1, 1), 50),
      created: Date.now(),
      exp: Date.now() + Math.min(Math.max(Number(days) || INVITE_DAYS, 1), 90) * 864e5,
      hint: code.slice(0, 4),
    };
    this.save();
    return code;
  }
  listInvites() {
    this.#prune();
    return Object.entries(this.state.invites).map(([id, i]) => ({ id, by: i.by, role: i.role, uses: i.uses, exp: i.exp, hint: i.hint }));
  }
  dropInvite(id) {
    if (delete this.state.invites[id]) this.save();
  }
  checkInvite(code) {
    const i = code && this.state.invites[sha(code)];
    return i && i.exp > Date.now() && i.uses > 0 ? i : null;
  }
  async register({ invite, username, password }) {
    const i = this.checkInvite(invite);
    if (!i) throw new Error('That invite link is not valid any more. Ask for a new one.');
    i.uses -= 1; // taken before the (async) hash so one invite can't be used twice at once
    let n;
    try {
      n = await this.create({ username, password, role: i.role });
    } catch (e) {
      i.uses += 1;
      throw e;
    }
    this.#prune();
    this.save();
    return n;
  }

  // ---------- first start: a one-time code (printed in the log) to create the owner account ----------

  setupCode() {
    if (this.count()) return null;
    if (!this.state.setup) {
      this.state.setup = rand(9);
      this.save();
    }
    return this.state.setup;
  }
  async claimSetup({ code, username, password }) {
    if (this.count()) throw new Error('This hub is already set up');
    const want = this.state.setup;
    if (!want || !code || sha(code) !== sha(want)) throw new Error('Wrong setup code');
    this.state.setup = null; // single use, even while the hash runs
    let n;
    try {
      n = await this.create({ username, password, role: 'admin', owner: true });
    } catch (e) {
      this.state.setup = want;
      throw e;
    }
    this.state.setup = null;
    this.save();
    return n;
  }
}
