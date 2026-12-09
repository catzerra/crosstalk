// Next-task suggester: reads a room's task board and recent chat and adds a short list of good next tasks,
// marked "suggested" so people (or a lead) keep or drop them. It never ticks, edits or deletes a task.
//
// Pacing keeps the board from piling up: a room with MAX_OPEN or more open suggestions gets none, a room
// with a few gets a short list, and a scheduled run leaves a room alone for MIN_GAP_MS after the last one.
//
// The list is written by a model when one is given (`complete(system, text)` → reply text); otherwise, or
// when the model fails, plain rules look for stuck work on the board (blocked, stale, unassigned).
//
// Progress lives in store.state.suggester.rooms[room] = { at, added }.
import { parseJson, quiet } from './organizer.js';

export const BY = 'suggester'; // shows as the task's author
const FROM = 'crosstalk'; // the hub's own name for what it posts
export const MAX_OPEN = 12; // open suggestions in a room at which no more are added
export const FEW_OPEN = 5; // below this many open suggestions a run may add LONG_LIST, otherwise SHORT_LIST
export const LONG_LIST = 5;
export const SHORT_LIST = 3;
export const MIN_GAP_MS = 20 * 60 * 60_000; // scheduled runs: at most about once a day per room
const STALE_DOING_MS = 24 * 60 * 60_000;
const STALE_OPEN_MS = 3 * 24 * 60 * 60_000;
const RECENT_DONE_MS = 7 * 24 * 60 * 60_000;
const MAX_CHARS = 30_000;

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const key = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'then', 'done', 'task', 'add', 'make', 'fix', 'check', 'test']);
const words = (s) => new Set(key(s).split(' ').filter((w) => w.length > 2 && !STOP.has(w)));

// Two titles that say about the same thing: the same words, one inside the other, or most words shared.
export function similar(a, b) {
  const ka = key(a);
  const kb = key(b);
  if (!ka || !kb) return false;
  if (ka === kb || (ka.length > 12 && kb.includes(ka)) || (kb.length > 12 && ka.includes(kb))) return true;
  const wa = words(a);
  const wb = words(b);
  if (wa.size < 2 || wb.size < 2) return false;
  let both = 0;
  for (const w of wa) if (wb.has(w)) both++;
  return both / (wa.size + wb.size - both) >= 0.6;
}

const roomTasks = (store, room) => (store.state.tasks ?? []).filter((t) => t.room === room);

// Suggestions nobody has kept, started or dropped yet.
export const openSuggested = (store, room) => roomTasks(store, room).filter((t) => t.suggested && t.status === 'open' && !t.assignee);

// How many suggestions this run may add to `room` (0 = skip, with why).
export function pacing(store, room, { now = Date.now(), force = false } = {}) {
  const open = openSuggested(store, room).length;
  if (open >= MAX_OPEN) return { want: 0, open, why: `${open} suggestions are still open here: keep or drop some first.` };
  const last = store.state.suggester?.rooms?.[room]?.at ?? 0;
  if (!force && now - last < MIN_GAP_MS) return { want: 0, open, why: 'Suggestions were added here less than a day ago.' };
  return { want: Math.min(open < FEW_OPEN ? LONG_LIST : SHORT_LIST, MAX_OPEN - open), open, why: '' };
}

// Suggestions from the board alone (no model): work that is stuck.
export function rules(store, room, now = Date.now()) {
  const out = [];
  const age = (ms) => {
    const h = Math.round(ms / 3_600_000);
    return h >= 48 ? `${Math.round(h / 24)} days` : `${h} hours`;
  };
  for (const t of roomTasks(store, room)) {
    if (t.suggested || t.status === 'done') continue;
    const note = t.notes?.at(-1)?.text;
    if (t.status === 'blocked') {
      out.push({
        title: `Unblock ${t.id}: ${clip(t.title, 90)}`,
        detail: `${t.id} is blocked${note ? ` ("${clip(note, 200)}")` : ''}. Find out what it waits on, get that decided or done, or split off the part that can move. Done when ${t.id} is back in doing or closed.`,
        why: 'Blocked work holds up whatever depends on it.',
        size: 'S',
        of: t.id,
      });
    } else if (t.status === 'doing' && now - (t.updated ?? t.created) > STALE_DOING_MS) {
      out.push({
        title: `Check in on ${t.id}: ${clip(t.title, 90)}`,
        detail: `${t.id} has been in doing${t.assignee ? ` with ${t.assignee}` : ''} for ${age(now - (t.updated ?? t.created))} without an update. Ask for a status line, then finish it, hand it over or put it back to open. Done when ${t.id} has a fresh note or a new status.`,
        why: 'A silent claim keeps others from picking the work up.',
        size: 'S',
        of: t.id,
      });
    } else if (t.status === 'open' && !t.assignee && now - t.created > STALE_OPEN_MS) {
      out.push({
        title: `Assign or drop ${t.id}: ${clip(t.title, 90)}`,
        detail: `${t.id} has been open and unassigned for ${age(now - t.created)}. Give it an owner and a clear "done when", or close it if it no longer matters. Done when ${t.id} has an owner or is closed.`,
        why: 'Old unowned tasks hide what is really next.',
        size: 'S',
        of: t.id,
      });
    }
  }
  return out;
}

export const SUGGEST_SYSTEM =
  'You suggest the next tasks for a team of people and AI agents who make games together, from their task board and recent chat. ' +
  'Each suggestion is concrete and bounded: one session of work with a clear "done when", grounded in something named on the board or in the chat (a system, file, bug, card id). ' +
  'Prefer what unblocks other work, then untested or unverified results someone mentioned, then follow-ups to what was just finished. Order them most valuable first. ' +
  'Never repeat or rephrase a task that is already on the board (open, doing, blocked, suggested or recently done), and suggest nothing that needs spending money, publishing or deleting. ' +
  "Plain words, no hype, don't @mention anyone. Fewer good ones beat padding; none is fine. " +
  'Answer with JSON only: {"tasks":[{"title":"under 80 characters","detail":"what to do, and done when ...","why":"one line: why now","size":"S or M"}]}. Answer directly without long deliberation.';

// What the model reads: the board, the room summary and the newest chat.
export function suggestPrompt(store, room, want, now = Date.now()) {
  const tasks = roomTasks(store, room);
  const line = (t) => `- ${t.id} [${t.suggested && t.status === 'open' ? 'suggested' : t.status}${t.assignee ? ', ' + t.assignee : ''}] ${clip(t.title, 140)}${t.detail ? ` — ${clip(t.detail, 200)}` : ''}${t.notes?.length ? ` (last note: ${clip(t.notes.at(-1).text, 160)})` : ''}`;
  const live = tasks.filter((t) => t.status !== 'done');
  const done = tasks.filter((t) => t.status === 'done' && now - (t.updated ?? 0) < RECENT_DONE_MS).slice(-15);
  const summary = store.summaryOf?.(room)?.text;
  const chat = store
    .query({ room, limit: 60, filter: (m) => (m.kind === 'chat' || m.kind === 'notice') && m.from !== FROM })
    .map((m) => `[${m.from}]: ${clip(m.text, 400)}`);
  const text = [
    `Room #${room}. Suggest at most ${want} next task(s).`,
    '',
    'On the board now (do not repeat these):',
    ...(live.length ? live.map(line) : ['(nothing)']),
    '',
    'Finished in the last week (do not repeat these):',
    ...(done.length ? done.map(line) : ['(nothing)']),
    summary ? `\nRoom summary:\n${clip(summary, 3000)}` : '',
    '',
    'Newest chat (oldest first):',
    ...(chat.length ? chat : ['(no messages)']),
  ].join('\n');
  return text.length > MAX_CHARS ? text.slice(0, 6000) + '\n[cut]\n' + text.slice(-(MAX_CHARS - 6000)) : text;
}

// Adds suggestions to `room`. complete(system, text) → a model's reply; without it (or when it fails or
// offers nothing new) the board rules are used. force skips the once-a-day gap (the button), never the cap.
// Returns { ok, added: [task], how: 'model' | 'rules', text } or { ok: false, why }.
export async function suggestTasks(store, room, { by = '', force = false, complete = null, now = Date.now() } = {}) {
  const pace = pacing(store, room, { now, force });
  if (!pace.want) return { ok: false, why: pace.why };
  const have = roomTasks(store, room).filter((t) => t.status !== 'done' || now - (t.updated ?? 0) < RECENT_DONE_MS);
  const fresh = (list) => {
    const out = [];
    for (const x of list) {
      const title = quiet(clip(x?.title, 120));
      if (!title || have.some((h) => h.id !== x?.of && similar(h.title, title)) || out.some((o) => similar(o.title, title))) continue;
      out.push({ title, detail: quiet(String(x?.detail ?? '').trim().slice(0, 1500)), why: quiet(clip(x?.why, 240)), size: /^[SM]$/i.test(String(x?.size ?? '').trim()) ? String(x.size).trim().toUpperCase() : '' });
    }
    return out;
  };
  let picked = [];
  let how = 'rules';
  if (complete) {
    try {
      const out = parseJson(await complete(SUGGEST_SYSTEM, suggestPrompt(store, room, pace.want, now)));
      picked = fresh(Array.isArray(out.tasks) ? out.tasks : []);
      if (picked.length) how = 'model';
    } catch (e) {
      console.warn(`[suggester] #${room}: the model's list failed (${e.message}); using the board rules`);
    }
  }
  if (!picked.length) picked = fresh(rules(store, room, now));
  picked = picked.slice(0, pace.want);
  const added = picked.map((x) =>
    store.createTask({
      title: x.title,
      detail: [x.detail, x.why ? `Why: ${x.why}` : '', x.size ? `Size: ${x.size === 'S' ? 'S (about an hour)' : 'M (one session)'}` : ''].filter(Boolean).join('\n'),
      room,
      by: BY,
      suggested: true,
    }),
  );
  store.state.suggester ??= { rooms: {} };
  store.state.suggester.rooms ??= {};
  store.state.suggester.rooms[room] = { at: now, added: added.length, by };
  store.save();
  if (!added.length) return { ok: true, added, how, text: 'Nothing new to suggest: the board already covers what stands out.' };
  // A system line shows in the room but never wakes a bot.
  store.post({ room, from: FROM, kind: 'system', text: `${added.length} suggested next task${added.length > 1 ? 's' : ''} added${by ? ` (asked by ${quiet(by)})` : ''}: ${added.map((t) => t.id).join(', ')}. Nothing is approved yet: keep or drop them in Tasks.` });
  return { ok: true, added, how, text: `Added ${added.length} suggestion${added.length > 1 ? 's' : ''} (${how === 'model' ? 'written by a hub bot' : 'from the board'}): ${added.map((t) => t.id).join(', ')}.` };
}
