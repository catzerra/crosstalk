// Shared rooms: a synced copy of one room on two (or more) PCs.
//
// Each Crosstalk install that shares a room appends what happens in it (messages with their images,
// Playbook notes saved in the room, the room's tasks) to its own log in a relay, and reads the other
// installs' logs. The relay is a private GitHub repository both people can access, or a folder both
// PCs see (OneDrive, Google Drive, Dropbox, a network share). No server of ours sits in between.
//
// Relay layout:  shares/<sid>/meta.json                  the room's name and who shared it
//                shares/<sid>/<member>/log-<n>.jsonl     one PC's events, append-only, ~512 KB a segment
//                shares/<sid>/files/<image id>           images
// Every install writes only inside its own folder, so two PCs never fight over a file.
//
// Events: hello {name} · msg {id, ts, from, text, kind, human, att} · note {...} · note- {id}
//         task {gid, ...} · task- {gid} · profile {display, about, color, avatar, banner} (the person's own)
//         next (log continues in the next segment) · bye
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { API, ghApi, githubToken } from './github.js';
import { cleanName, PROFILE_IMAGES, PROFILE_SLOT_EXTS, cleanConnections } from './store.js';

const SEGMENT_BYTES = 512 * 1024;
const SYNC_FILE_BYTES = 40 * 1024 * 1024; // attached files bigger than this aren't copied to the other side
const PEER_LIST_MS = 60_000;
const TIMING = {
  github: { poll: 12_000, push: 4_000, gap: 8_000 }, // GitHub allows ~500 content writes an hour
  folder: { poll: 3_000, push: 600, gap: 1_000 },
};

// ---------- relays ----------

class FolderRelay {
  constructor(dir) {
    this.kind = 'folder';
    this.dir = path.resolve(dir);
    this.label = this.dir;
  }
  #abs(rel) {
    return path.join(this.dir, ...rel.split('/'));
  }
  async check() {
    if (!fs.existsSync(this.dir) || !fs.statSync(this.dir).isDirectory()) throw new Error(`Folder not found: ${this.dir}`);
  }
  async read(rel, etag) {
    try {
      const abs = this.#abs(rel);
      const st = fs.statSync(abs);
      const tag = `${st.size}-${st.mtimeMs}`;
      if (tag === etag) return { status: 304, etag };
      return { status: 200, body: fs.readFileSync(abs), etag: tag };
    } catch (e) {
      if (e.code === 'ENOENT') return { status: 404 };
      throw e;
    }
  }
  async write(rel, buf) {
    const abs = this.#abs(rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = abs + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, buf);
    try {
      fs.renameSync(tmp, abs);
    } catch {
      fs.copyFileSync(tmp, abs);
      fs.rmSync(tmp, { force: true });
    }
  }
  async exists(rel) {
    return fs.existsSync(this.#abs(rel));
  }
  async remove(rel) {
    fs.rmSync(this.#abs(rel), { force: true });
  }
  async list(rel) {
    try {
      return fs.readdirSync(this.#abs(rel));
    } catch {
      return [];
    }
  }
}

class GitHubRelay {
  constructor(repo) {
    this.kind = 'github';
    this.repo = repo;
    this.label = 'GitHub ' + repo;
    this.shas = new Map();
  }
  get token() {
    const t = githubToken('sync').token;
    if (!t) throw Object.assign(new Error('No GitHub sign-in on this PC. Sign in to GitHub in Git, or paste an access token when you join.'), { code: 'NO_TOKEN' });
    return t;
  }
  #url(rel) {
    return `/repos/${this.repo}/contents/${rel.split('/').map(encodeURIComponent).join('/')}`;
  }
  async check() {
    await ghApi(this.token, 'GET', `/repos/${this.repo}`).catch((e) => {
      throw new Error(e.status === 404 ? `Can't open GitHub repository ${this.repo}: it doesn't exist or this GitHub account has no access (accept the invite first).` : e.message);
    });
  }
  async read(rel, etag) {
    const res = await fetch(API + this.#url(rel), {
      headers: { authorization: `Bearer ${this.token}`, accept: 'application/vnd.github.raw', 'x-github-api-version': '2022-11-28', 'user-agent': 'crosstalk', ...(etag ? { 'if-none-match': etag } : {}) },
    });
    if (res.status === 304) return { status: 304, etag };
    if (res.status === 404) return { status: 404 };
    if (!res.ok) throw Object.assign(new Error(`GitHub read ${rel}: ${res.status} ${(await res.text()).slice(0, 160)}`), { status: res.status });
    return { status: 200, body: Buffer.from(await res.arrayBuffer()), etag: res.headers.get('etag') || '' };
  }
  async #sha(rel) {
    try {
      return (await ghApi(this.token, 'GET', this.#url(rel))).sha;
    } catch (e) {
      if (e.status === 404) return undefined;
      throw e;
    }
  }
  async write(rel, buf, message = 'crosstalk sync') {
    const put = (sha) => ghApi(this.token, 'PUT', this.#url(rel), { message, content: Buffer.from(buf).toString('base64'), ...(sha ? { sha } : {}) });
    let r;
    try {
      r = await put(this.shas.get(rel));
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e; // sha missing or stale: look it up once
      r = await put(await this.#sha(rel));
    }
    this.shas.set(rel, r.content?.sha);
  }
  async exists(rel) {
    return (await this.#sha(rel)) !== undefined;
  }
  async remove(rel, message = 'crosstalk remove') {
    const sha = await this.#sha(rel);
    if (sha) await ghApi(this.token, 'DELETE', this.#url(rel), { message, sha });
    this.shas.delete(rel);
  }
  async list(rel) {
    try {
      const d = await ghApi(this.token, 'GET', this.#url(rel));
      return Array.isArray(d) ? d.map((x) => x.name) : [];
    } catch (e) {
      if (e.status === 404) return [];
      throw e;
    }
  }
}

const makeRelay = (spec) => (spec.k === 'gh' ? new GitHubRelay(spec.repo) : new FolderRelay(spec.dir));

// Invite codes carry where the relay is and which share; never a token.
export function encodeInvite(o) {
  return 'CT1-' + Buffer.from(JSON.stringify(o)).toString('base64url');
}
export function decodeInvite(code) {
  const m = /CT1-([A-Za-z0-9_-]+)/.exec(String(code ?? ''));
  if (!m) throw new Error('That is not a Crosstalk room invite (it starts with CT1-).');
  let o;
  try {
    o = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
  } catch {
    throw new Error('The invite code is damaged. Copy all of it.');
  }
  if (!/^[a-f0-9]{12}$/.test(o.s ?? '') || !o.r || !['gh', 'dir'].includes(o.r.k)) throw new Error('The invite code is damaged. Copy all of it.');
  if (o.r.k === 'gh' && !/^[\w.-]+\/[\w.-]+$/.test(o.r.repo ?? '')) throw new Error('The invite names a bad repository.');
  return o;
}

// ---------- sync engine ----------

export class Sync extends EventEmitter {
  constructor(store, dataDir, { human }) {
    super();
    this.store = store;
    this.human = human;
    this.file = path.join(dataDir, 'sync.json');
    this.outDir = path.join(dataDir, 'sync');
    this.state = { shares: {} };
    try {
      if (fs.existsSync(this.file)) Object.assign(this.state, JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch (e) {
      console.error('[sync] sync.json is unreadable:', e.message);
    }
    this.live = new Map(); // sid -> { relay, timer, pushTimer, busy, lastPush, peersAt, seen:Set }
    this.importing = false;
    this.#save();

    store.on('message', (m) => {
      if (!this.importing && !m.via && this.#shareOf(m.room)) this.#soon(this.#shareOf(m.room));
    });
    store.on('notes', () => {
      if (!this.importing) for (const sid of Object.keys(this.state.shares)) this.#soon(sid);
    });
    store.on('profiles', () => {
      this.dirSoon();
      if (!this.importing) for (const sid of Object.keys(this.state.shares)) this.#soon(sid);
    });
    store.on('tasks', (e) => {
      if (!this.importing && e?.task) {
        const sid = this.#shareOf(e.task.room);
        if (sid) this.#soon(sid);
      }
    });
    store.on('rooms', () => {
      // a shared room that was deleted here stops syncing
      for (const [sid, sh] of Object.entries(this.state.shares)) if (!store.state.rooms[sh.room]) this.leave(sh.room, { quiet: true }).catch(() => {});
    });
  }

  start() {
    for (const sid of Object.keys(this.state.shares)) this.#run(sid);
    this.#dirRun();
  }

  stop() {
    clearInterval(this.dirTimer);
    for (const l of this.live.values()) {
      clearInterval(l.timer);
      clearTimeout(l.pushTimer);
    }
    this.live.clear();
  }

  #save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 1));
    try {
      fs.renameSync(tmp, this.file);
    } catch {
      fs.writeFileSync(this.file, JSON.stringify(this.state, null, 1));
    }
  }

  #shareOf(room) {
    for (const [sid, sh] of Object.entries(this.state.shares)) if (sh.room === room) return sid;
    return null;
  }

  sharedRooms() {
    return new Set(Object.values(this.state.shares).map((s) => s.room));
  }

  info() {
    return Object.entries(this.state.shares).map(([sid, sh]) => ({
      room: sh.room,
      sid,
      relay: sh.relay.k === 'gh' ? `GitHub ${sh.relay.repo}` : sh.relay.dir,
      kind: sh.relay.k,
      owner: Boolean(sh.owner),
      peers: Object.values(sh.peers ?? {}).filter((p) => !p.left).map((p) => ({ name: p.name || 'someone', seen: p.seen || 0, profile: p.profile || null })),
      error: sh.error || '',
      synced: sh.synced || 0,
      pending: this.#pending(sid),
      code: this.#code(sid),
    }));
  }

  #code(sid) {
    const sh = this.state.shares[sid];
    return encodeInvite({ s: sid, r: sh.relay, room: sh.title || sh.room, by: sh.byName || '' });
  }

  #outFile(sid) {
    return path.join(this.outDir, `${sid}.out.jsonl`);
  }

  #pending(sid) {
    const sh = this.state.shares[sid];
    try {
      return fs.statSync(this.#outFile(sid)).size !== (sh.pushed ?? 0);
    } catch {
      return false;
    }
  }

  // ---------- share / join / leave ----------

  // relay: { k:'gh', repo } or { k:'dir', dir }. invite: a GitHub username to add to the repository.
  async share(room, { relay, invite = '', name = '' } = {}) {
    if (!this.store.state.rooms[room]) throw new Error(`No room #${room}`);
    const existing = this.#shareOf(room);
    if (existing) return this.info().find((x) => x.sid === existing);
    const spec = await this.#prepareRelay(relay, true);
    const r = makeRelay(spec);
    const sid = crypto.randomBytes(6).toString('hex');
    const by = cleanName(name) || this.human;
    let invited = '';
    if (spec.k === 'gh' && invite) invited = await this.#invite(spec.repo, invite);
    await r.write(`shares/${sid}/meta.json`, Buffer.from(JSON.stringify({ v: 1, room, by, created: Date.now() }, null, 1)), `share #${room}`);
    this.state.shares[sid] = { room, title: room, relay: spec, owner: true, member: crypto.randomBytes(4).toString('hex'), by, byName: by, created: Date.now(), seg: 1, pushed: 0, exp: { msg: 0, notes: {}, tasks: {}, files: [] }, peers: {} };
    this.#append(sid, [{ t: 'hello', name: by }]);
    this.#save();
    this.#run(sid);
    await this.syncNow(sid); // the room's history is in the relay before the invite is handed out
    this.emit('change');
    return { ...this.info().find((x) => x.sid === sid), invited };
  }

  // dir: where the shared folder is on this PC (OneDrive & co. put it under each person's own user folder)
  async join(code, { room = '', name = '', dir = '' } = {}) {
    const inv = decodeInvite(code);
    if (this.state.shares[inv.s]) throw new Error(`You already have this shared room (#${this.state.shares[inv.s].room}).`);
    const spec = await this.#prepareRelay(inv.r.k === 'dir' && dir ? { k: 'dir', dir } : inv.r, false);
    const r = makeRelay(spec);
    const meta = await r.read(`shares/${inv.s}/meta.json`);
    if (meta.status !== 200) throw new Error('This shared room is not in the relay (it was removed, or the invite is for another folder/repository).');
    const m = JSON.parse(meta.body.toString('utf8'));
    // Land in a room of that name, or a free variant when you already have a room called that with messages in it.
    let local = cleanName(room) || cleanName(m.room) || 'shared';
    if (!room) {
      const busy = (n) => this.#shareOf(n) || ((this.store.state.rooms[n] || n === 'general') && this.store.query({ room: n, limit: 1 }).length);
      for (let i = 2; busy(local); i++) local = `${cleanName(m.room) || 'shared'}-${i}`;
    }
    if (this.#shareOf(local)) throw new Error(`#${local} is already a shared room.`);
    this.store.ensureRoom(local, this.store.state.rooms[local]?.topic ?? `Shared with ${m.by || 'someone'}`);
    const me = cleanName(name) || this.human;
    this.state.shares[inv.s] = { room: local, title: m.room, relay: spec, member: crypto.randomBytes(4).toString('hex'), by: m.by, byName: m.by, created: m.created, joined: Date.now(), seg: 1, pushed: 0, exp: { msg: 0, notes: {}, tasks: {}, files: [] }, peers: {} };
    this.#append(inv.s, [{ t: 'hello', name: me }]);
    this.#save();
    this.#run(inv.s);
    this.emit('change');
    await this.syncNow(inv.s).catch(() => {});
    return this.info().find((x) => x.sid === inv.s);
  }

  async leave(room, { quiet = false } = {}) {
    const sid = this.#shareOf(room);
    if (!sid) throw new Error(`#${room} is not shared`);
    const l = this.live.get(sid);
    if (l) {
      clearInterval(l.timer);
      clearTimeout(l.pushTimer);
    }
    if (!quiet) {
      this.#append(sid, [{ t: 'bye' }]);
      await this.#push(sid).catch(() => {});
    }
    this.live.delete(sid);
    delete this.state.shares[sid];
    fs.rmSync(this.#outFile(sid), { force: true });
    this.#save();
    this.emit('change');
    return { left: room };
  }

  async #prepareRelay(spec, creating) {
    if (!spec) throw new Error('Choose where the shared copy lives: a GitHub repository or a shared folder.');
    if (spec.k === 'dir') {
      const dir = path.resolve(String(spec.dir ?? '').trim().replace(/^"|"$/g, ''));
      if (!spec.dir) throw new Error('Choose a folder both PCs can see.');
      if (creating) fs.mkdirSync(dir, { recursive: true });
      const r = new FolderRelay(dir);
      await r.check();
      return { k: 'dir', dir };
    }
    const repo = String(spec.repo ?? '').trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('GitHub repository must look like owner/name.');
    const token = new GitHubRelay(repo).token;
    try {
      await ghApi(token, 'GET', `/repos/${repo}`);
    } catch (e) {
      if (e.status !== 404 || !creating) throw new Error(e.status === 404 ? `Can't open GitHub repository ${repo}: it doesn't exist or this GitHub account has no access (accept the invite first).` : e.message);
      const user = await ghApi(token, 'GET', '/user');
      const [owner, name] = repo.split('/');
      if (owner.toLowerCase() !== String(user.login).toLowerCase()) throw new Error(`Repository ${repo} not found, and it can only be created automatically under your own account (${user.login}).`);
      await ghApi(token, 'POST', '/user/repos', { name, private: true, auto_init: true, description: 'Crosstalk shared rooms (synced chats, notes and tasks)' });
    }
    return { k: 'gh', repo };
  }

  async #invite(repo, user) {
    const login = String(user).trim().replace(/^@/, '');
    if (!/^[A-Za-z0-9-]{1,39}$/.test(login)) throw new Error('GitHub username looks wrong.');
    const token = new GitHubRelay(repo).token;
    const r = await ghApi(token, 'PUT', `/repos/${repo}/collaborators/${login}`, { permission: 'push' }).catch((e) => {
      throw new Error(`Couldn't invite ${login} to ${repo}: ${e.message}`);
    });
    return r?.id ? `Invited ${login}: they accept it at github.com/${repo}/invitations` : `${login} already has access`;
  }

  // ---------- people directory ----------
  // People list themselves (username, display name, picture) in the same relay that shared rooms use:
  //   people/<username>.json, people/files/<picture>, inbox/<username>/<invite id>.json
  // Everyone with access to that repository or folder can find everyone listed there and invite them
  // to a room. A username can be listed by one install only (the file records its owner id), so the
  // directory doubles as the "server" that keeps usernames unique within your circle.

  dirInfo() {
    const d = this.state.directory;
    if (!d) return { configured: false, invites: [] };
    return {
      configured: true,
      listed: Boolean(d.listed),
      relay: d.relay.k === 'gh' ? `GitHub ${d.relay.repo}` : d.relay.dir,
      kind: d.relay.k,
      username: this.human,
      error: d.error || '',
      invites: (d.invites ?? []).map(({ id, room, from, display, at }) => ({ id, room, from, display, at })),
    };
  }

  #dirRelay() {
    const d = this.state.directory;
    const key = JSON.stringify(d.relay);
    if (!this.dirRelayObj || this.dirRelayKey !== key) {
      this.dirRelayObj = makeRelay(d.relay);
      this.dirRelayKey = key;
      this.dirCache = new Map();
    }
    return this.dirRelayObj;
  }

  async dirSetup({ relay, listed = true } = {}) {
    const spec = await this.#prepareRelay(relay, true);
    const prev = this.state.directory;
    const same = prev && JSON.stringify(prev.relay) === JSON.stringify(spec);
    if (prev && !same && prev.published) await this.#dirRelay().remove(`people/${prev.published}.json`).catch(() => {});
    this.state.directory = {
      relay: spec,
      listed: Boolean(listed),
      owner: prev?.owner || crypto.randomBytes(6).toString('hex'),
      published: same ? prev.published : '',
      files: same ? prev.files ?? [] : [],
      seen: same ? prev.seen ?? [] : [],
      invites: same ? prev.invites ?? [] : [],
    };
    await this.#dirPublish(true);
    this.#save();
    this.#dirRun();
    this.emit('change');
    return this.dirInfo();
  }

  async #ownerOf(name) {
    const cur = await this.#dirRelay().read(`people/${name}.json`);
    if (cur.status !== 200) return null;
    try {
      return JSON.parse(cur.body.toString('utf8')).owner || null;
    } catch {
      return null;
    }
  }

  // Throws when someone else already listed this username in the directory.
  async dirCheckName(name) {
    const d = this.state.directory;
    if (!d?.listed) return;
    const owner = await this.#ownerOf(name);
    if (owner && owner !== d.owner) throw new Error(`@${name} is already taken in your people directory. Pick another username.`);
  }

  async #dirPublish(strict = false) {
    const d = this.state.directory;
    if (!d) return;
    const r = this.#dirRelay();
    const me = this.human;
    if (d.published && (d.published !== me || !d.listed)) {
      // username changed, or "list me" switched off: take the old entry down (only if it is ours)
      if ((await this.#ownerOf(d.published)) === d.owner) await r.remove(`people/${d.published}.json`).catch(() => {});
      d.published = '';
      d.pkey = '';
    }
    if (!d.listed) return;
    const owner = await this.#ownerOf(me);
    if (owner && owner !== d.owner) {
      d.error = `@${me} is already taken in this people directory. Pick another username (Settings → Profile).`;
      if (strict) throw new Error(d.error);
      return;
    }
    const p = this.store.state.profiles?.[me] || {};
    const key = JSON.stringify([me, p.display, p.about, p.avatar, p.color]);
    if (owner && d.pkey === key) return void (d.error = '');
    if (p.avatar && !(d.files ?? []).includes(p.avatar)) {
      const img = this.store.readImage(p.avatar);
      if (img) await r.write(`people/files/${p.avatar}`, img.buffer, 'picture');
      d.files = [...(d.files ?? []), p.avatar].slice(-50);
    }
    const card = { v: 1, username: me, owner: d.owner, display: p.display || '', about: p.about || '', avatar: p.avatar || '', color: p.color || '', updated: Date.now() };
    await r.write(`people/${me}.json`, Buffer.from(JSON.stringify(card, null, 1)), `list @${me}`);
    d.published = me;
    d.pkey = key;
    d.error = '';
  }

  dirSoon() {
    if (!this.state.directory) return;
    clearTimeout(this.dirPubTimer);
    this.dirPubTimer = setTimeout(() => {
      this.#dirPublish()
        .then(() => this.#save())
        .catch((e) => (this.state.directory.error = e.message))
        .finally(() => this.emit('change'));
    }, this.state.directory.relay.k === 'gh' ? 3000 : 300);
    this.dirPubTimer.unref?.();
  }

  async dirSearch(q = '') {
    const d = this.state.directory;
    if (!d) throw new Error('Set up the people directory first.');
    const r = this.#dirRelay();
    const words = String(q).toLowerCase().replace(/@/g, '').split(/\s+/).filter(Boolean);
    const names = (await r.list('people')).filter((n) => /^[a-z0-9][a-z0-9_.-]*\.json$/.test(n)).slice(0, 300);
    const read = async (n) => {
      const c = this.dirCache.get(n);
      const res = await r.read(`people/${n}`, c?.etag).catch(() => ({ status: 0 }));
      if (res.status === 200) {
        let o = null;
        try {
          o = JSON.parse(res.body.toString('utf8'));
        } catch {
          /* damaged entry */
        }
        this.dirCache.set(n, { etag: res.etag, data: o });
      }
      return this.dirCache.get(n)?.data ?? null;
    };
    const cards = [];
    for (let i = 0; i < names.length; i += 8) cards.push(...(await Promise.all(names.slice(i, i + 8).map(read))));
    const out = [];
    for (const [i, o] of cards.entries()) {
      const username = names[i].slice(0, -5);
      if (!o || o.username !== username) continue;
      const hay = `${username} ${String(o.display ?? '')}`.toLowerCase();
      if (words.length && !words.every((w) => hay.includes(w))) continue;
      let avatar = '';
      if (/^[a-f0-9]{24}\.(png|jpg|gif|webp)$/.test(String(o.avatar ?? ''))) {
        if (!this.store.imagePath(o.avatar)) {
          const im = await r.read(`people/files/${o.avatar}`).catch(() => ({}));
          try {
            if (im.status === 200) this.store.saveImageAs(o.avatar, im.body);
          } catch {
            /* not a picture */
          }
        }
        if (this.store.imagePath(o.avatar)) avatar = o.avatar;
      }
      out.push({ username, display: String(o.display ?? '').slice(0, 40), about: String(o.about ?? '').slice(0, 300), color: /^#[0-9a-f]{6}$/i.test(o.color ?? '') ? o.color : '', avatar, me: o.owner === d.owner });
    }
    return out.sort((a, b) => Number(b.me) - Number(a.me) || a.username.localeCompare(b.username));
  }

  // Shares the room (through the directory's relay, unless it is already shared) and drops an invite in their inbox.
  async dirInvite(username, room) {
    const d = this.state.directory;
    if (!d) throw new Error('Set up the people directory first.');
    const to = cleanName(username);
    if (!to) throw new Error('Pick someone to invite');
    if (to === this.human) throw new Error("That's you");
    if (!this.store.state.rooms[room]) throw new Error(`No room #${room}`);
    const r = this.#dirRelay();
    if (!(await this.#ownerOf(to))) throw new Error(`@${to} is not in the people directory`);
    let sid = this.#shareOf(room);
    if (!sid) {
      await this.share(room, { relay: d.relay });
      sid = this.#shareOf(room);
    }
    const id = crypto.randomBytes(5).toString('hex');
    const p = this.store.state.profiles?.[this.human] || {};
    const note = { v: 1, id, code: this.#code(sid), room: this.state.shares[sid].title || room, from: this.human, display: p.display || '', at: Date.now() };
    await r.write(`inbox/${to}/${id}.json`, Buffer.from(JSON.stringify(note)), `invite @${to} to #${room}`);
    return { invited: to, room };
  }

  #dirRun() {
    clearInterval(this.dirTimer);
    if (!this.state.directory) return;
    this.dirTimer = setInterval(() => this.dirPoll().catch(() => {}), this.state.directory.relay.k === 'gh' ? 45_000 : 3_000);
    this.dirTimer.unref?.();
    this.dirPoll().catch(() => {});
  }

  // Keeps your listing current and picks up invites from your inbox.
  async dirPoll() {
    const d = this.state.directory;
    if (!d || this.dirBusy) return;
    this.dirBusy = true;
    try {
      if (d.listed ? d.published !== this.human : d.published) await this.#dirPublish().catch((e) => (d.error = e.message));
      const r = this.#dirRelay();
      d.seen ??= [];
      d.invites ??= [];
      let fresh = 0;
      for (const n of await r.list(`inbox/${this.human}`)) {
        if (!/^[a-f0-9]{10}\.json$/.test(n) || d.seen.includes(n)) continue;
        d.seen.push(n);
        const res = await r.read(`inbox/${this.human}/${n}`).catch(() => ({}));
        if (res.status !== 200) continue;
        let o;
        try {
          o = JSON.parse(res.body.toString('utf8'));
          const inv = decodeInvite(o.code);
          if (this.state.shares[inv.s]) {
            r.remove(`inbox/${this.human}/${n}`).catch(() => {}); // already in that room
            continue;
          }
        } catch {
          continue;
        }
        d.invites.push({ id: n.slice(0, -5), code: o.code, room: cleanName(o.room) || 'shared', from: cleanName(o.from) || 'someone', display: String(o.display ?? '').slice(0, 40), at: Number(o.at) || Date.now() });
        fresh++;
      }
      d.seen = d.seen.slice(-500);
      if (fresh) {
        this.#save();
        this.emit('change');
        this.emit('invite', d.invites.at(-1));
      }
    } finally {
      this.dirBusy = false;
    }
  }

  async dirAnswer(id, accept) {
    const d = this.state.directory;
    const inv = d?.invites?.find((x) => x.id === id);
    if (!inv) throw new Error('That invite is gone');
    const joined = accept ? await this.join(inv.code) : null;
    d.invites = d.invites.filter((x) => x.id !== id);
    this.#dirRelay().remove(`inbox/${this.human}/${id}.json`).catch(() => {});
    this.#save();
    this.emit('change');
    return joined ? { joined: joined.room } : { dismissed: true };
  }

  // ---------- the loop ----------

  #run(sid) {
    const sh = this.state.shares[sid];
    if (!sh || this.live.has(sid)) return;
    const l = { relay: makeRelay(sh.relay), timer: null, pushTimer: null, busy: false, lastPush: 0, peersAt: 0, seen: null };
    this.live.set(sid, l);
    const t = TIMING[l.relay.kind];
    l.timer = setInterval(() => this.syncNow(sid).catch(() => {}), t.poll);
    l.timer.unref?.();
    this.#soon(sid);
  }

  #soon(sid) {
    const l = this.live.get(sid);
    if (!l || l.pushTimer) return;
    const t = TIMING[l.relay.kind];
    const wait = Math.max(t.push, l.lastPush + t.gap - Date.now());
    l.pushTimer = setTimeout(() => {
      l.pushTimer = null;
      this.syncNow(sid).catch(() => {});
    }, wait);
    l.pushTimer.unref?.();
  }

  async syncNow(sid) {
    const l = this.live.get(sid);
    const sh = this.state.shares[sid];
    if (!l || !sh) return;
    if (l.busy) return void (l.again = true);
    l.busy = true;
    try {
      this.#collect(sid);
      await this.#push(sid);
      await this.#pull(sid);
      if (sh.error) this.emit('change');
      sh.error = '';
      sh.synced = Date.now();
    } catch (e) {
      const msg = e.message || String(e);
      if (sh.error !== msg) {
        console.warn(`[sync] #${sh.room}: ${msg}`);
        sh.error = msg;
        this.emit('change');
      }
    } finally {
      l.busy = false;
      if (this.state.shares[sid]) this.#save();
      if (l.again) {
        l.again = false;
        this.#soon(sid);
      }
    }
  }

  // ---------- outgoing ----------

  #append(sid, events) {
    if (!events.length) return;
    fs.mkdirSync(this.outDir, { recursive: true });
    fs.appendFileSync(this.#outFile(sid), events.map((e) => JSON.stringify(e) + '\n').join(''));
  }

  // Turns what changed in the room since last time into events (messages by id, notes and tasks by version).
  #collect(sid) {
    const sh = this.state.shares[sid];
    const exp = sh.exp;
    const room = sh.room;
    const ev = [];
    const files = new Set(exp.files);
    const upload = [];
    for (const m of this.store.query({ room, after: exp.msg, limit: 5000 })) {
      exp.msg = Math.max(exp.msg, m.id);
      if (m.via || (m.kind !== 'chat' && m.kind !== 'notice')) continue;
      const att = (m.attachments ?? []).map((a) => ({ id: a.id, name: a.name, mime: a.mime, size: a.size }));
      for (const a of att) if (!files.has(a.id)) upload.push(a.id);
      ev.push({ t: 'msg', id: `${sh.member}:${m.id}`, ts: m.ts, from: m.from, text: m.text, kind: m.kind, human: m.human, ...(att.length ? { att } : {}) });
    }
    const notes = this.store.state.notes.filter((n) => n.room === room);
    for (const n of notes) {
      if (exp.notes[n.id] === n.updated) continue;
      exp.notes[n.id] = n.updated;
      ev.push({ t: 'note', id: n.id, title: n.title, text: n.text, tags: n.tags, author: n.author, created: n.created, updated: n.updated });
    }
    for (const id of Object.keys(exp.notes)) {
      if (!notes.some((n) => n.id === id)) {
        delete exp.notes[id];
        ev.push({ t: 'note-', id });
      }
    }
    const tasks = this.store.state.tasks.filter((t) => t.room === room);
    for (const t of tasks) {
      if (!t.gid) {
        t.gid = `${sh.member}:${t.id}`;
        this.store.save();
      }
      if (exp.tasks[t.gid] === t.updated) continue;
      exp.tasks[t.gid] = t.updated;
      ev.push({ t: 'task', gid: t.gid, title: t.title, detail: t.detail, status: t.status, assignee: t.assignee, by: t.by, created: t.created, updated: t.updated, notes: t.notes ?? [], ...(t.suggested ? { suggested: true } : {}) });
    }
    for (const gid of Object.keys(exp.tasks)) {
      if (!tasks.some((t) => t.gid === gid)) {
        delete exp.tasks[gid];
        ev.push({ t: 'task-', gid });
      }
    }
    // your profile (picture, banner and background go up as files first; GIFs stay GIFs)
    const mine = this.store.state.profiles?.[this.human] || {};
    const pkey = JSON.stringify([mine.display, mine.about, mine.color, mine.avatar, mine.banner, mine.backdrop, mine.song, mine.songTitle, mine.songArtist, mine.songAlbum, mine.songCover, mine.connections]);
    if (exp.profile !== pkey) {
      exp.profile = pkey;
      for (const id of PROFILE_IMAGES.map((s) => mine[s])) if (id && !files.has(id)) upload.push(id);
      ev.push({ t: 'profile', display: mine.display || '', about: mine.about || '', color: mine.color || '', avatar: mine.avatar || '', banner: mine.banner || '', backdrop: mine.backdrop || '', song: mine.song || '', songTitle: mine.songTitle || '', songArtist: mine.songArtist || '', songAlbum: mine.songAlbum || '', songCover: mine.songCover || '', connections: mine.connections ?? [] });
    }
    if (upload.length) sh.upload = [...new Set([...(sh.upload ?? []), ...upload])];
    this.#append(sid, ev);
  }

  async #push(sid) {
    const sh = this.state.shares[sid];
    const l = this.live.get(sid);
    // images first, so a message never arrives before its picture
    for (const id of [...(sh.upload ?? [])]) {
      // any attached file (a picture, a note, a video...); very big ones stay on this PC
      const f = this.store.fileInfo(id);
      if (f && f.size <= SYNC_FILE_BYTES) await l.relay.write(`shares/${sid}/files/${id}`, fs.readFileSync(f.file), f.mime.startsWith('image/') ? 'image' : 'file');
      sh.exp.files = [...new Set([...sh.exp.files, id])].slice(-5000);
      sh.upload = sh.upload.filter((x) => x !== id);
      this.#save();
    }
    const file = this.#outFile(sid);
    if (!fs.existsSync(file)) return;
    let size = fs.statSync(file).size;
    if (size === (sh.pushed ?? 0)) return;
    if (size > SEGMENT_BYTES) {
      // close this segment with a pointer to the next; readers follow it
      this.#append(sid, [{ t: 'next' }]);
      size = fs.statSync(file).size;
    }
    const buf = fs.readFileSync(file);
    await l.relay.write(`shares/${sid}/${sh.member}/log-${sh.seg}.jsonl`, buf, `#${sh.room}`);
    l.lastPush = Date.now();
    sh.pushed = buf.length;
    if (buf.length > SEGMENT_BYTES) {
      sh.seg++;
      sh.pushed = 0;
      fs.writeFileSync(file, '');
    }
    this.#save();
  }

  // ---------- incoming ----------

  async #pull(sid) {
    const sh = this.state.shares[sid];
    const l = this.live.get(sid);
    if (Date.now() - l.peersAt > (Object.keys(sh.peers).length ? PEER_LIST_MS : 15_000)) {
      for (const name of await l.relay.list(`shares/${sid}`)) {
        if (/^[a-f0-9]{8}$/.test(name) && name !== sh.member && !sh.peers[name]) sh.peers[name] = { seg: 1, line: 0, etag: '' };
      }
      l.peersAt = Date.now();
    }
    for (const [inst, p] of Object.entries(sh.peers)) {
      if (p.left) continue;
      for (let hops = 0; hops < 50; hops++) {
        const r = await l.relay.read(`shares/${sid}/${inst}/log-${p.seg}.jsonl`, p.etag);
        if (r.status !== 200) break;
        const text = r.body.toString('utf8');
        const lines = text.split('\n');
        lines.pop(); // the part after the last newline is unfinished (or empty)
        let next = false;
        for (let i = p.line; i < lines.length; i++) {
          let e;
          try {
            e = JSON.parse(lines[i]);
          } catch {
            continue;
          }
          if (e.t === 'next') next = true;
          else await this.#apply(sid, inst, p, e, l);
        }
        if (next) {
          Object.assign(p, { seg: p.seg + 1, line: 0, etag: '' });
          continue;
        }
        p.line = lines.length;
        p.etag = r.etag;
        break;
      }
    }
  }

  #seen(sid) {
    const l = this.live.get(sid);
    if (!l.seen) {
      const room = this.state.shares[sid].room;
      l.seen = new Set(this.store.messages.filter((m) => m.room === room && m.gid).map((m) => m.gid));
    }
    return l.seen;
  }

  async #apply(sid, inst, p, e, l) {
    const sh = this.state.shares[sid];
    const room = sh.room;
    const via = p.name || 'someone';
    p.seen = Date.now();
    if (e.t === 'hello') {
      if (p.name !== e.name) this.emit('change');
      p.name = cleanName(e.name) || 'someone';
      return;
    }
    if (e.t === 'profile') {
      const prof = { display: String(e.display ?? '').slice(0, 40), about: String(e.about ?? '').slice(0, 300), color: /^#[0-9a-f]{6}$/i.test(e.color ?? '') ? e.color : '', songTitle: String(e.songTitle ?? '').slice(0, 80), songArtist: String(e.songArtist ?? '').slice(0, 80), songAlbum: String(e.songAlbum ?? '').slice(0, 80), connections: cleanConnections(e.connections) };
      for (const slot of PROFILE_IMAGES) {
        const id = String(e[slot] ?? '');
        if (!/^[a-f0-9]{24}\.[a-z0-9]{2,5}$/.test(id) || !PROFILE_SLOT_EXTS[slot].includes(id.split('.').pop())) continue;
        if (!this.store.profileMediaOk(slot, id)) {
          try {
            const r = await l.relay.read(`shares/${sid}/files/${id}`);
            if (r.status === 200) this.store.saveFileAs(id, r.body);
          } catch (err) {
            console.warn(`[sync] profile ${slot}: ${err.message}`);
          }
        }
        if (this.store.profileMediaOk(slot, id)) prof[slot] = id;
      }
      p.profile = prof;
      this.emit('change');
      return;
    }
    if (e.t === 'bye') {
      p.left = true;
      this.emit('change');
      return;
    }
    if (e.t === 'msg') {
      const seen = this.#seen(sid);
      if (seen.has(e.id)) return;
      const attachments = [];
      for (const a of Array.isArray(e.att) ? e.att : []) {
        if (!this.store.filePath(a.id)) {
          try {
            const r = await l.relay.read(`shares/${sid}/files/${a.id}`);
            if (r.status === 200) this.store.saveFileAs(a.id, r.body);
          } catch (err) {
            console.warn(`[sync] file ${a.id}: ${err.message}`);
          }
        }
        attachments.push({ id: a.id, name: String(a.name ?? a.id).slice(0, 120), mime: a.mime, size: Number(a.size) || 0 });
      }
      const from = cleanName(e.from) || 'someone';
      this.store.post({ room, from, text: e.text, kind: e.kind === 'notice' ? 'notice' : 'chat', human: Boolean(e.human), attachments, via, gid: e.id, ts: e.ts });
      seen.add(e.id);
      return;
    }
    this.importing = true;
    try {
      if (e.t === 'note') {
        const local = this.store.getNote(e.id);
        if (local && local.updated >= e.updated) return;
        this.store.putNote({ ...e, room, via });
        sh.exp.notes[e.id] = Number(e.updated);
      } else if (e.t === 'note-') {
        if (this.store.getNote(e.id)?.room === room) this.store.deleteNote(e.id);
        delete sh.exp.notes[e.id];
      } else if (e.t === 'task') {
        const local = this.store.state.tasks.find((t) => t.gid === e.gid);
        if (local && local.updated >= e.updated) return;
        this.store.putTask({ ...e, room, via });
        sh.exp.tasks[e.gid] = Number(e.updated);
      } else if (e.t === 'task-') {
        const local = this.store.state.tasks.find((t) => t.gid === e.gid);
        if (local) this.store.deleteTask(local.id);
        delete sh.exp.tasks[e.gid];
      }
    } finally {
      this.importing = false;
    }
  }
}
