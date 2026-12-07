// Auto organizer: keeps a hub tidy with one of the hub's own AI bots.
//
//   rooms   files rooms that are in no channel into a channel (an existing one, or a new one it names)
//   tasks   reads what was said since its last run and turns to-dos into task-board tasks and decisions
//           or lessons into Playbook notes
//   digest  once a day posts a short summary of every busy room in #digest
//
// The hub owner (or an admin) switches each job on in Settings → Organizer and picks the bot that does
// them. Only public rooms are read: never DMs, private rooms or rooms in a private channel. Rooms a person
// took out of the channel the organizer chose are left alone after that.
//
// Settings and progress live in store.state.organizer. complete(bot, system, text) is bots.complete().
import { EventEmitter } from 'node:events';
import { cleanName, normRoom } from './store.js';

export const DIGEST_ROOM = 'digest';
const BY = 'organizer'; // shows as "@organizer added task ..." and as the note author
const FROM = 'crosstalk'; // the hub's own name (SYSTEM_NAME) for what it posts
const TICK_MS = 5 * 60_000;
const ROOMS_EVERY_MS = 30 * 60_000;
const TASKS_EVERY_MS = 60 * 60_000;
const FIRST_LOOK_MS = 24 * 60 * 60_000; // the first run reads at most the last day
const MAX_CHARS = 40_000; // per job prompt
const MAX_TASKS = 8;
const MAX_NOTES = 4;
const JOBS = ['rooms', 'tasks', 'digest'];

// AI text that ends up in the chat must not @mention anyone (that would wake bots and ping people).
export const quiet = (s) => String(s ?? '').replace(/@(?=[a-z0-9])/gi, '@⁠');
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const key = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// The first JSON object in a reply (models like to wrap it in ```json fences or add a sentence).
export function parseJson(text) {
  const s = String(text ?? '');
  const start = s.indexOf('{');
  if (start < 0) throw new Error('The AI did not answer with JSON');
  let depth = 0;
  let inStr = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return JSON.parse(s.slice(start, i + 1));
  }
  throw new Error('The AI answered with broken JSON');
}

// Day and hour now in a time zone ("2026-12-07", 21).
function localNow(tz, now = Date.now()) {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', hourCycle: 'h23' })
        .formatToParts(new Date(now))
        .map((p) => [p.type, p.value]),
    );
    return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
  } catch {
    return localNow('UTC', now);
  }
}

export class Organizer extends EventEmitter {
  // complete(botName, system, text) → reply text. bots() → [{ name, status, owner }] (hub bots that can do the work).
  constructor({ store, complete, bots = () => [], tickMs = TICK_MS, now = () => Date.now() }) {
    super();
    this.store = store;
    this.complete = complete;
    this.botList = bots;
    this.now = now;
    this.running = new Set();
    store.state.organizer ??= {};
    const o = store.state.organizer;
    o.jobs ??= { rooms: false, tasks: false, digest: false };
    o.digestHour ??= 9;
    o.tz ??= 'Europe/Oslo';
    o.bot ??= '';
    o.seen ??= {}; // room → last message id the tasks job read
    o.filed ??= {}; // room → channel id the rooms job put it in
    o.last ??= {}; // job → { at, ok, text }
    if (tickMs > 0) {
      this.timer = setInterval(() => this.tick().catch((e) => console.warn('[organizer]', e.message)), tickMs);
      this.timer.unref?.();
    }
  }

  get cfg() {
    return this.store.state.organizer;
  }

  // What the page shows (Settings → Organizer).
  view() {
    const o = this.cfg;
    return {
      jobs: { ...o.jobs },
      bot: o.bot,
      digestHour: o.digestHour,
      tz: o.tz,
      last: structuredClone(o.last),
      running: [...this.running],
      bots: this.#candidates().map((b) => b.name),
    };
  }

  set(patch = {}) {
    const o = this.cfg;
    for (const j of JOBS) if (patch.jobs && typeof patch.jobs[j] === 'boolean') o.jobs[j] = patch.jobs[j];
    if (patch.bot !== undefined) {
      const b = cleanName(patch.bot);
      if (b && !this.#candidates().some((x) => x.name === b)) throw new Error(`@${b} is not a ready hub bot`);
      o.bot = b || '';
    }
    if (patch.digestHour !== undefined) {
      const h = Number(patch.digestHour);
      if (!Number.isInteger(h) || h < 0 || h > 23) throw new Error('The digest hour is 0 to 23');
      o.digestHour = h;
    }
    if (patch.tz !== undefined) {
      try {
        new Intl.DateTimeFormat('en', { timeZone: String(patch.tz) });
        o.tz = String(patch.tz);
      } catch {
        throw new Error(`Unknown time zone: ${patch.tz}`);
      }
    }
    // Switching the tasks job on starts it at the last day, not the whole history.
    if (patch.jobs?.tasks === true) for (const r of this.#rooms()) o.seen[r.name] ??= this.#idAt(this.now() - FIRST_LOOK_MS, r.name);
    this.store.save();
    this.emit('change');
    return this.view();
  }

  // Runs every few minutes: whatever is switched on and due.
  async tick() {
    const o = this.cfg;
    const t = this.now();
    if (o.jobs.rooms && t - (o.last.rooms?.at ?? 0) >= ROOMS_EVERY_MS && this.#unfiled().length) await this.run('rooms').catch(() => {});
    if (o.jobs.tasks && t - (o.last.tasks?.at ?? 0) >= TASKS_EVERY_MS && this.#fresh().length) await this.run('tasks').catch(() => {});
    if (o.jobs.digest) {
      const { day, hour } = localNow(o.tz, t);
      const d = o.last.digest;
      // Once a day; a failed digest is retried after an hour.
      if (hour >= o.digestHour && (d?.day !== day || (d.ok === false && t - d.at >= 60 * 60e3))) await this.run('digest').catch(() => {});
    }
  }

  // Runs one job now. Returns { ok, text } (text = what it did, for the page).
  async run(job) {
    if (!JOBS.includes(job)) throw new Error(`No organizer job called ${job}`);
    if (this.running.has(job)) throw new Error(`The ${job} job is already running`);
    const bot = this.#bot();
    this.running.add(job);
    this.emit('change');
    let result;
    try {
      const text = await (job === 'rooms' ? this.#runRooms(bot) : job === 'tasks' ? this.#runTasks(bot) : this.#runDigest(bot));
      result = { at: this.now(), ok: true, text };
    } catch (e) {
      result = { at: this.now(), ok: false, text: clip(e.message, 300) };
    } finally {
      this.running.delete(job);
    }
    if (job === 'digest') result.day = localNow(this.cfg.tz, result.at).day;
    this.cfg.last[job] = result;
    this.store.save();
    this.emit('change');
    if (!result.ok) throw Object.assign(new Error(result.text), { status: 502 });
    return result;
  }

  close() {
    clearInterval(this.timer);
  }

  // ---------- inside ----------

  #candidates() {
    return this.botList().filter((b) => b.status === 'ready' && !b.owner);
  }

  #bot() {
    const list = this.#candidates();
    const b = list.find((x) => x.name === this.cfg.bot) ?? list[0];
    if (!b) throw Object.assign(new Error('No hub bot is ready to do the work (Settings → Organizer → AI)'), { status: 400 });
    return b.name;
  }

  // Public rooms the organizer may read (no DMs, no private rooms or channels, not #digest).
  #rooms() {
    return this.store.listRooms().filter((r) => !r.dm && r.name !== DIGEST_ROOM && !this.store.isPrivate(r.name));
  }

  #idAt(ts, room) {
    const [m] = this.store.query({ room, limit: 1, filter: (x) => x.ts < ts });
    return m?.id ?? 0;
  }

  #lines(room, { after = 0, since = 0, limit = 200 } = {}) {
    const list = this.store.query({ room, after, limit, filter: (m) => (m.kind === 'chat' || m.kind === 'notice') && m.ts >= since && m.from !== FROM });
    return list.map((m) => {
      const files = (m.attachments ?? []).map((a) => a.name).join(', ');
      return { id: m.id, line: `[${m.from}]: ${clip(m.text, 1200)}${files ? ` (attached: ${files})` : ''}` };
    });
  }

  // Rooms in no channel (except #general), with a few messages, that no person took out of the organizer's channel.
  #unfiled() {
    const o = this.cfg;
    return this.#rooms().filter((r) => !r.channel && r.name !== 'general' && r.count >= 3 && !o.filed[r.name]);
  }

  #fresh() {
    const o = this.cfg;
    return this.#rooms().filter((r) => r.lastId > (o.seen[r.name] ?? 0));
  }

  async #ask(bot, system, text) {
    return parseJson(await this.complete(bot, system, text.slice(0, MAX_CHARS)));
  }

  async #runRooms(bot) {
    const o = this.cfg;
    const rooms = this.#unfiled();
    if (!rooms.length) return 'Every room is already in a channel.';
    const chans = this.store.listChannels().filter((c) => !c.private);
    const text = [
      `Channels now: ${chans.length ? chans.map((c) => JSON.stringify(c.name)).join(', ') : '(none yet)'}`,
      '',
      'Rooms to file:',
      ...rooms.map((r) => {
        const lines = this.#lines(r.name, { limit: 400 }).slice(-8).map((x) => '  ' + clip(x.line, 200));
        return `- #${r.name}${r.topic ? ` (topic: ${clip(r.topic, 120)})` : ''}\n${lines.join('\n')}`;
      }),
    ].join('\n');
    const system =
      'You organize the rooms of a team chat (people and AI agents making games) into channels, like folders in a sidebar. ' +
      'Put each room listed into the best existing channel, or into a new channel when none fits; group rooms about the same project, game or topic. ' +
      'Channel names are short (1-3 words, Title Case, at most 30 characters). Reuse an existing channel name exactly when it fits. Prefer few channels. ' +
      'Answer with JSON only: {"assign":[{"room":"<room name without #>","channel":"<channel name>"}]}. Leave out a room you cannot place.';
    const out = await this.#ask(bot, system, text);
    const want = new Map(rooms.map((r) => [r.name, r]));
    const done = [];
    for (const a of Array.isArray(out.assign) ? out.assign : []) {
      const room = normRoom(String(a?.room ?? '').replace(/^#/, ''));
      const name = clip(a?.channel, 30);
      if (!want.has(room) || !name) continue;
      // An existing public channel with that name, or a new one. A private channel is never picked.
      let ch = this.store.listChannels().find((c) => c.name.toLowerCase() === name.toLowerCase());
      if (ch?.private) continue;
      if (!ch) ch = this.store.createChannel(name);
      this.store.setRoomChannel(room, ch.id);
      o.filed[room] = ch.id;
      want.delete(room);
      done.push(`#${room} → ${ch.name}`);
    }
    return done.length ? `Filed ${done.length} room${done.length > 1 ? 's' : ''}: ${done.join(', ')}` : 'Nothing to file: the AI placed no room.';
  }

  async #runTasks(bot) {
    const o = this.cfg;
    const t = this.now();
    const parts = [];
    const upTo = new Map();
    let size = 0;
    for (const r of this.#fresh()) {
      const after = o.seen[r.name] ?? this.#idAt(t - FIRST_LOOK_MS, r.name);
      const lines = this.#lines(r.name, { after, since: t - 7 * FIRST_LOOK_MS });
      if (!lines.length) {
        o.seen[r.name] = r.lastId;
        continue;
      }
      const block = `### #${r.name}\n${lines.map((x) => x.line).join('\n')}`;
      if (size + block.length > MAX_CHARS - 4000 && parts.length) break; // the rest waits for the next run
      parts.push(block);
      size += block.length;
      upTo.set(r.name, lines.at(-1).id);
    }
    if (!parts.length) {
      this.store.save();
      return 'Nothing new to read.';
    }
    const openTasks = this.store.listTasks().filter((x) => x.status !== 'done');
    const notes = this.store.listNotes();
    const text = [
      `Open tasks already on the board (don't add these again): ${openTasks.map((x) => JSON.stringify(x.title)).join(', ') || '(none)'}`,
      `Playbook notes that exist (don't add these again): ${notes.slice(0, 80).map((n) => JSON.stringify(n.title)).join(', ') || '(none)'}`,
      '',
      'New messages per room (oldest first):',
      ...parts,
    ].join('\n');
    const system =
      'You read a team chat (people and AI agents making games together) and keep its task board and Playbook up to date. ' +
      'Tasks: concrete work someone said should be done and that is not done yet ("we need to...", "can someone...", "TODO", a bug to fix). Not chit-chat, not things already finished in the chat. ' +
      'Notes: a decision the team made, or a lesson or how-to worth keeping (a fix that worked, a setting, a rule). Write each note so it makes sense on its own, 1-5 sentences. ' +
      `Return at most ${MAX_TASKS} tasks and ${MAX_NOTES} notes, fewer is fine, none is fine. Titles are short and plain (under 80 characters). Don't @mention anyone. ` +
      'Answer with JSON only: {"tasks":[{"room":"<room>","title":"...","detail":"..."}],"notes":[{"room":"<room>","title":"...","text":"...","tags":["..."]}]}';
    const out = await this.#ask(bot, system, text);
    const rooms = new Set(upTo.keys());
    const haveTask = new Set(openTasks.map((x) => key(x.title)));
    const haveNote = new Set(notes.map((n) => key(n.title)));
    const roomOf = (x) => {
      const r = normRoom(String(x?.room ?? '').replace(/^#/, ''));
      return rooms.has(r) ? r : null;
    };
    let nTasks = 0;
    let nNotes = 0;
    const noted = new Map(); // room → note titles
    for (const x of (Array.isArray(out.tasks) ? out.tasks : []).slice(0, MAX_TASKS)) {
      const room = roomOf(x);
      const title = quiet(clip(x?.title, 120));
      if (!room || !title || haveTask.has(key(title))) continue;
      haveTask.add(key(title));
      this.store.createTask({ title, detail: quiet(String(x?.detail ?? '').trim().slice(0, 1500)), room, by: BY });
      nTasks++;
    }
    for (const x of (Array.isArray(out.notes) ? out.notes : []).slice(0, MAX_NOTES)) {
      const room = roomOf(x);
      const title = quiet(clip(x?.title, 120));
      const body = quiet(String(x?.text ?? '').trim().slice(0, 4000));
      if (!room || !title || !body || haveNote.has(key(title))) continue;
      haveNote.add(key(title));
      this.store.saveNote({ title, text: body, tags: Array.isArray(x?.tags) ? x.tags.slice(0, 5) : [], author: BY, room });
      noted.set(room, [...(noted.get(room) ?? []), title]);
      nNotes++;
    }
    for (const [room, titles] of noted) this.store.post({ room, from: FROM, kind: 'system', text: `Organizer saved to the Playbook: ${titles.map((s) => `"${s}"`).join(', ')}` });
    for (const [room, id] of upTo) o.seen[room] = id;
    this.store.save();
    return `Read ${upTo.size} room${upTo.size > 1 ? 's' : ''}: ${nTasks} new task${nTasks === 1 ? '' : 's'}, ${nNotes} new note${nNotes === 1 ? '' : 's'}.`;
  }

  async #runDigest(bot) {
    const o = this.cfg;
    const t = this.now();
    const since = o.last.digest?.ok ? o.last.digest.at : t - FIRST_LOOK_MS;
    const parts = [];
    let size = 0;
    const busy = this.#rooms()
      .filter((r) => r.lastTs >= since)
      .map((r) => ({ r, lines: this.#lines(r.name, { since, limit: 300 }) }))
      .filter((x) => x.lines.length)
      .sort((a, b) => b.lines.length - a.lines.length);
    for (const { r, lines } of busy) {
      const tail = lines.slice(-80).map((x) => clip(x.line, 400));
      const block = `### #${r.name} (${lines.length} messages)\n${tail.join('\n')}`;
      if (size + block.length > MAX_CHARS - 3000) break;
      parts.push(block);
      size += block.length;
    }
    if (!parts.length) return 'Quiet day: nothing to sum up.';
    const system =
      'You write the daily digest of a team chat (people and AI agents making games). For each room give 1-4 short bullet points: what got done, what was decided, what is still open or blocked. ' +
      'Plain, specific, no filler. Mention people by name without @. Answer with JSON only: {"intro":"one sentence on the day","rooms":[{"room":"<room>","points":["..."]}]}';
    const out = await this.#ask(bot, system, parts.join('\n\n'));
    const known = new Set(busy.map((x) => x.r.name));
    const sections = (Array.isArray(out.rooms) ? out.rooms : [])
      .map((x) => ({ room: normRoom(String(x?.room ?? '').replace(/^#/, '')), points: (Array.isArray(x?.points) ? x.points : []).map((p) => clip(p, 300)).filter(Boolean).slice(0, 5) }))
      .filter((x) => known.has(x.room) && x.points.length);
    if (!sections.length) throw new Error('The AI wrote an empty digest');
    const { day } = localNow(o.tz, t);
    const text = quiet(
      [`**Daily digest · ${day}**`, out.intro ? clip(out.intro, 300) : '', ...sections.map((s) => `**#${s.room}**\n${s.points.map((p) => `- ${p}`).join('\n')}`)]
        .filter(Boolean)
        .join('\n\n'),
    );
    this.store.ensureRoom(DIGEST_ROOM, 'Daily summary of every room, by the organizer');
    // A notice shows like a message but never wakes a bot (even if someone makes #digest an open floor).
    this.store.post({ room: DIGEST_ROOM, from: FROM, kind: 'notice', text });
    return `Posted the digest in #${DIGEST_ROOM} (${sections.length} room${sections.length > 1 ? 's' : ''}).`;
  }
}
