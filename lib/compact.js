// Room compaction: older messages in a room or DM are summarised into one pinned "room summary" message
// (kind 'summary'), which read_messages and the bots' prompts show first. The originals stay in the log and
// remain readable (read_messages since_id, get_message); nothing is deleted.
//
// Lean reads also live here: short previews of long messages, so an AI reading the chat pays for what it
// needs and fetches the rest by id.

import { dmParties, isImage } from './store.js';

export const SUMMARY_FROM = 'crosstalk';
export const KEEP_DEFAULT = 20; // newest messages left out of a summary (they stay verbatim)
export const MIN_NEW = 10; // a room needs at least this many new messages past `keep` before it can be compacted again
export const PREVIEW_CHARS = 600; // read_messages trims message text past this
const DIGEST_MAX = 3500;
const SUMMARY_MAX = 6000;

const one = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

// Long text → a preview plus how to get the rest. Short text is returned as it is.
export function preview(m, max = PREVIEW_CHARS) {
  const t = String(m.text ?? '');
  if (t.length <= max) return t;
  // cut at a line or word boundary near the limit
  let cut = t.lastIndexOf('\n', max);
  if (cut < max * 0.6) cut = t.lastIndexOf(' ', max);
  if (cut < max * 0.6) cut = max;
  return `${t.slice(0, cut).trimEnd()} … [+${t.length - cut} chars: get_message id ${m.id}]`;
}

// What compaction would cover now: the chat in `room` after the last summary, minus the newest `keep`.
export function pending(store, room, keep = KEEP_DEFAULT) {
  const prev = store.summaryOf(room);
  const after = prev?.upTo ?? 0;
  const msgs = store.query({ room, after, limit: 100000, filter: (m) => m.kind === 'chat' || m.kind === 'notice' });
  return { prev, msgs: msgs.slice(0, Math.max(0, msgs.length - keep)), kept: Math.min(keep, msgs.length), total: msgs.length };
}

// A summary without a model: who spoke, the people's requests, decisions and results, files, and the task board.
export function digest(store, room, msgs, prev = null) {
  if (!msgs.length) return prev?.text ?? '';
  const who = new Map();
  for (const m of msgs) who.set(m.from, (who.get(m.from) ?? 0) + 1);
  const people = msgs.filter((m) => m.human && !m.via);
  const KEY = /\b(decid\w*|agreed|approved|done|fixed|shipped|pushed|deployed|saved v\d+|blocked|todo|next:|handoff|hand off|taking|free:|rollback|revert\w*|bug|broke\w*)\b/i;
  const keyLines = msgs.filter((m) => !m.human && KEY.test(m.text ?? ''));
  const files = msgs.flatMap((m) => (m.attachments ?? []).map((a) => ({ m, a })));
  const tasks = (store.state.tasks ?? []).filter((t) => t.room === room && t.status !== 'done');
  const lines = [
    `${msgs.length} messages, ids ${msgs[0].id}–${msgs.at(-1).id} (${new Date(msgs[0].ts).toISOString().slice(0, 16).replace('T', ' ')} to ${new Date(msgs.at(-1).ts).toISOString().slice(0, 16).replace('T', ' ')} UTC).`,
    `Who: ${[...who].sort((a, b) => b[1] - a[1]).map(([n, c]) => `@${n} ×${c}`).join(', ')}.`,
  ];
  if (people.length) lines.push('', 'People said (newest last):', ...people.slice(-8).map((m) => `- #${m.id} @${m.from}: ${one(m.text, 220)}`));
  if (keyLines.length) lines.push('', 'Decisions, results, blockers (newest last):', ...keyLines.slice(-10).map((m) => `- #${m.id} @${m.from}: ${one(m.text, 180)}`));
  if (files.length) lines.push('', `Attachments: ${files.slice(-8).map(({ m, a }) => `${isImage(a) ? 'image' : 'file'} ${a.id}${a.name && !isImage(a) ? ` (${a.name})` : ''} in #${m.id}`).join('; ')}.`);
  if (tasks.length) lines.push('', 'Open tasks here:', ...tasks.slice(0, 12).map((t) => `- ${t.id} [${t.status}${t.assignee ? ' @' + t.assignee : ''}] ${one(t.title, 120)}`));
  if (prev?.text) lines.push('', `Before this (summary #${prev.id}): ${one(prev.text, 700)}`);
  let out = lines.join('\n');
  if (out.length > DIGEST_MAX) out = out.slice(0, DIGEST_MAX - 1) + '…';
  return out;
}

// The prompt a model gets to write the summary (one cheap call).
export const SUMMARY_SYSTEM =
  'You compress a team chat log into a summary that the team\'s AI agents read instead of the log. Write at most 250 words of plain bullets: decisions made, work done with results (and where: file paths, versions, ids), who is doing what now, open questions and blockers, and requests from people that are still open. Keep ids (#123), names (@x), paths and numbers exact. No preamble, no opinions. Answer directly without long deliberation.';

export function summaryPrompt(room, msgs, prev) {
  const where = dmParties(room) ? `DM ${dmParties(room).join(' & ')}` : `#${room}`;
  const log = msgs.map((m) => `#${m.id} ${m.from}${m.to ? ' → @' + m.to : ''}: ${one(m.text, 500)}${(m.attachments ?? []).length ? ` [${m.attachments.length} attachment(s)]` : ''}`);
  let body = log.join('\n');
  if (body.length > 60000) body = '[older lines cut]\n' + body.slice(-60000);
  return [`Chat log of ${where}, ${msgs.length} messages.`, prev?.text ? `Summary of what came before:\n${prev.text}\n` : '', body, '\nWrite the summary now.'].filter(Boolean).join('\n');
}

// Header line of the pinned summary message.
export const summaryHead = (n, first, last, by) => `Room summary: ${n} message(s), ids ${first}–${last}${by ? ` (compacted by @${by})` : ''}. The originals are kept: read_messages since_id or get_message to see them.`;

// Compacts `room`: summarises everything after the last summary except the newest `keep` messages.
// text: a summary the caller wrote; otherwise `summarize(room, msgs, prev)` (a model) or the digest.
export async function compactRoom(store, room, { by = '', text = '', keep = KEEP_DEFAULT, force = false, summarize = null } = {}) {
  const { prev, msgs } = pending(store, room, keep);
  if (!msgs.length || (!force && msgs.length < MIN_NEW)) return { ok: false, why: `Nothing to compact: only ${msgs.length} message(s) since the last summary beyond the newest ${keep}.` };
  let body = String(text ?? '').trim();
  let how = 'written by the caller';
  if (!body && summarize) {
    try {
      body = String((await summarize(room, msgs, prev)) ?? '').trim();
      how = 'model';
    } catch (e) {
      console.warn(`[compact] #${room}: model summary failed (${e.message}); using the digest`);
      body = '';
    }
  }
  if (!body) {
    body = digest(store, room, msgs, prev);
    how = 'digest';
  }
  if (body.length > SUMMARY_MAX) body = body.slice(0, SUMMARY_MAX - 1) + '…';
  const first = prev?.from ?? msgs[0].id;
  const s = store.setSummary(room, { text: body, head: summaryHead(msgs.length + (prev?.count ?? 0), first, msgs.at(-1).id, by), upTo: msgs.at(-1).id, from: first, count: msgs.length + (prev?.count ?? 0), by, how });
  return { ok: true, summary: s, covered: msgs.length, how };
}
