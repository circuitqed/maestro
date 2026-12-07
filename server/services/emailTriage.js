/**
 * Email triage board: an agent sorts the inbox into cards, Dave decides on each card
 * with one click, and the agent carries the decisions out. Drafts only: nothing here
 * or in the agent's tools sends mail.
 *
 * Why a board and not a chat. The old EmailAssistant waited to be asked, then every
 * decision was a typed back-and-forth inside one enormous conversation. Here the work
 * is done before Dave looks: each new thread becomes a card with a recommendation (and,
 * for a reply, the draft itself), so deciding is choosing, not composing.
 *
 *   Reply   the agent has written a draft; approve (optionally edited) to save it
 *   Decide  a choice is needed; the agent proposes options with a default
 *   FYI     worth knowing, nothing to do
 *   Clear   safe to archive; one button clears the column
 *
 * The state lives HERE, not in the agent: the agent's context is cleared before every
 * pass (selfClear with at:0), and it asks `maestro-email known` which threads already
 * have cards. A thread already decided reappears only if a newer message arrives.
 *
 * The agent-facing side (routes/agentApi.js, /email/*) returns thread ids and Dave's
 * decisions, never summaries: the shared agent token plus a free-form session header
 * means another agent running as dave could ask, so the agent side carries only what
 * the triage agent needs to act. The card text is browser-side and admin-only.
 */
import { getDb, getAgents, getHost, getSetting, setSetting, logActivity, parseAgentConfig } from './db.js';
import { deliverWhenSafe } from './inject.js';
import { capturePane } from './tmux.js';
import { turnState, hasDraft } from './cacheKeepalive.js';
import { isQuestionWidget } from './agentMonitor.js';
import { requestClear, clearPending } from './selfClear.js';

export const KINDS = ['reply', 'decide', 'fyi', 'clear'];
export const ACCOUNTS = ['gmail', 'stanford'];
const DECISIONS = ['draft', 'option', 'archive', 'instruct', 'dismiss', 'snooze'];
// Decisions the agent must carry out in the mailbox; the rest are board-only.
const AGENT_DECISIONS = new Set(['draft', 'option', 'archive', 'instruct']);
const RENOTIFY_MS = 15 * 60 * 1000;
const TZ = 'America/Los_Angeles';

export const PASS_PROMPT =
  '[maestro email] Time for a triage pass. Follow PASS.md in this directory from the top; ' +
  'finish with `maestro-email pass-done`.';

export function initEmailTables() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS email_cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL UNIQUE,
      account TEXT NOT NULL DEFAULT 'gmail',
      from_name TEXT,
      from_addr TEXT,
      subject TEXT,
      received_at TEXT,
      kind TEXT NOT NULL,
      urgency TEXT,
      summary TEXT,
      recommendation TEXT,
      options TEXT,
      draft TEXT,
      link TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      decision TEXT,
      decided_at TEXT,
      snooze_until TEXT,
      result TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_email_status ON email_cards(status);
  `);
}

const clip = (v, n) => (v == null ? null : String(v).slice(0, n));
const now = () => new Date().toISOString();

function rowOut(r) {
  if (!r) return r;
  let options = [];
  let decision = null;
  try { options = JSON.parse(r.options || '[]'); } catch { /* keep [] */ }
  try { decision = r.decision ? JSON.parse(r.decision) : null; } catch { /* keep null */ }
  const snoozed = r.status === 'snoozed' && r.snooze_until && r.snooze_until > now();
  return { ...r, options, decision, status: r.status === 'snoozed' && !snoozed ? 'open' : r.status };
}

// ---------------------------------------------------------------- agent side

export function triageAgent() {
  for (const a of getAgents()) {
    const cfg = parseAgentConfig(a).config || {};
    if (cfg.emailTriage === true) return parseAgentConfig(a);
  }
  return null;
}

export function isTriageAgent(agent) {
  return !!(agent && agent.config && agent.config.emailTriage === true);
}

/** Validate and upsert cards from the agent. Returns counts and per-card errors. */
export function upsertCards(cards) {
  if (!Array.isArray(cards)) throw Object.assign(new Error('body must be {cards:[...]}'), { code: 'EMPTY' });
  const db = getDb();
  const out = { created: 0, updated: 0, reopened: 0, unchanged: 0, errors: [] };
  const get = db.prepare('SELECT * FROM email_cards WHERE thread_id = ?');
  for (const [i, c] of cards.slice(0, 200).entries()) {
    if (!c || !c.thread_id) { out.errors.push(`#${i}: thread_id missing`); continue; }
    if (!KINDS.includes(c.kind)) { out.errors.push(`#${i}: kind must be one of ${KINDS.join('/')}`); continue; }
    const account = ACCOUNTS.includes(c.account) ? c.account : 'gmail';
    const options = Array.isArray(c.options)
      ? c.options.slice(0, 5).map((o) => (typeof o === 'string' ? { label: clip(o, 120) } : { label: clip(o.label, 120), detail: clip(o.detail, 400), default: !!o.default }))
        .filter((o) => o.label)
      : [];
    const fields = {
      account,
      from_name: clip(c.from_name, 120),
      from_addr: clip(c.from_addr, 200),
      subject: clip(c.subject, 300),
      received_at: clip(c.received_at, 40),
      kind: c.kind,
      urgency: ['today', 'week'].includes(c.urgency) ? c.urgency : null,
      summary: clip(c.summary, 1200),
      recommendation: clip(c.recommendation, 600),
      options: JSON.stringify(options),
      draft: clip(c.draft, 8000),
      link: clip(c.link, 500),
    };
    const old = get.get(String(c.thread_id));
    if (!old) {
      const cols = Object.keys(fields);
      db.prepare(`INSERT INTO email_cards (thread_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`)
        .run(String(c.thread_id), ...cols.map((k) => fields[k]));
      out.created++;
      continue;
    }
    const newer = fields.received_at && (!old.received_at || fields.received_at > old.received_at);
    if (old.status === 'open' || (old.status === 'snoozed' && !newer)) {
      const cols = Object.keys(fields);
      db.prepare(`UPDATE email_cards SET ${cols.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
        .run(...cols.map((k) => fields[k]), now(), old.id);
      out.updated++;
    } else if (newer && old.status !== 'queued') {
      // A new message in a thread already handled: it is a new card.
      const cols = Object.keys(fields);
      db.prepare(`UPDATE email_cards SET ${cols.map((k) => `${k} = ?`).join(', ')}, status = 'open', decision = NULL,
        decided_at = NULL, snooze_until = NULL, result = NULL, updated_at = ? WHERE id = ?`)
        .run(...cols.map((k) => fields[k]), now(), old.id);
      out.reopened++;
    } else {
      out.unchanged++;
    }
  }
  return out;
}

/** What the agent needs to skip threads it has already carded: ids and states only. */
export function knownThreads() {
  return getDb().prepare(
    `SELECT thread_id, status, received_at FROM email_cards
     WHERE updated_at > datetime('now', '-45 days') ORDER BY updated_at DESC`
  ).all();
}

/** Decisions waiting for the agent: ids, thread, and what Dave chose. */
export function pendingActions() {
  return getDb().prepare(
    "SELECT id, thread_id, account, kind, subject, from_addr, decision, options FROM email_cards WHERE status = 'queued' ORDER BY decided_at"
  ).all().map((r) => {
    const o = rowOut(r);
    return { id: o.id, thread_id: o.thread_id, account: o.account, kind: o.kind, subject: o.subject, from_addr: o.from_addr, decision: o.decision };
  });
}

export function finishAction(id, { ok, note, draftId, draft }) {
  const r = getDb().prepare('SELECT * FROM email_cards WHERE id = ?').get(id);
  if (!r) throw Object.assign(new Error(`no card ${id}`), { code: 'NO_TASK' });
  if (r.status !== 'queued') throw Object.assign(new Error(`card ${id} is ${r.status}, not waiting for you`), { code: 'FINISHED' });
  // Two passes: a decision that needs a reply comes back as a Reply card holding the
  // draft, for Dave to read and edit before anything lands in Gmail.
  if (draft) {
    let chosen = null;
    try { const d = JSON.parse(r.decision || '{}'); chosen = d.option || d.text || null; } catch { /* none */ }
    getDb().prepare(`UPDATE email_cards SET kind = 'reply', draft = ?, status = 'open', decision = NULL, decided_at = NULL,
      result = ?, updated_at = ? WHERE id = ?`)
      .run(clip(draft, 8000), JSON.stringify({ ok: true, chosen: clip(chosen, 300), note: clip(note, 500), at: now() }), now(), id);
    return { id, status: 'open', kind: 'reply' };
  }
  const result = JSON.stringify({ ok: !!ok, note: clip(note, 500), draftId: clip(draftId, 200), at: now() });
  // A failure goes back on the board with the reason, rather than vanishing.
  getDb().prepare('UPDATE email_cards SET status = ?, result = ?, updated_at = ? WHERE id = ?')
    .run(ok ? 'done' : 'open', result, now(), id);
  return { id, status: ok ? 'done' : 'open' };
}

export function passDone({ scanned, carded, note } = {}) {
  setSetting('email_triage_last_pass', JSON.stringify({ at: now(), scanned: Number(scanned) || null, carded: Number(carded) || null, note: clip(note, 300) }));
  return { ok: true };
}

// ---------------------------------------------------------------- browser side

export function listCards() {
  const rows = getDb().prepare(
    `SELECT * FROM email_cards
     WHERE status IN ('open', 'queued', 'snoozed')
        OR (status IN ('done', 'dismissed') AND updated_at > ?)
     ORDER BY COALESCE(received_at, created_at) DESC`
  ).all(new Date(Date.now() - 24 * 3600 * 1000).toISOString());
  return rows.map(rowOut);
}

export function decide(id, body = {}) {
  const r = getDb().prepare('SELECT * FROM email_cards WHERE id = ?').get(id);
  if (!r) throw Object.assign(new Error(`no card ${id}`), { status: 404 });
  const type = body.type;
  if (!DECISIONS.includes(type)) throw Object.assign(new Error(`type must be one of ${DECISIONS.join(', ')}`), { status: 400 });
  const decision = { type };
  if (body.text != null) decision.text = clip(body.text, 8000);
  if (body.option != null) decision.option = clip(body.option, 200);
  if ((type === 'instruct') && !decision.text) throw Object.assign(new Error('say what to do'), { status: 400 });
  if (type === 'option' && !decision.option) throw Object.assign(new Error('pick an option'), { status: 400 });
  let status = AGENT_DECISIONS.has(type) ? 'queued' : type === 'snooze' ? 'snoozed' : 'dismissed';
  let snooze = null;
  if (type === 'snooze') {
    snooze = body.until && !Number.isNaN(Date.parse(body.until)) ? new Date(body.until).toISOString() : tomorrowMorning();
  }
  getDb().prepare('UPDATE email_cards SET status = ?, decision = ?, decided_at = ?, snooze_until = ?, result = NULL, updated_at = ? WHERE id = ?')
    .run(status, JSON.stringify(decision), now(), snooze, now(), id);
  if (status === 'queued') wakeSoon();
  return rowOut(getDb().prepare('SELECT * FROM email_cards WHERE id = ?').get(id));
}

/** Put a card back on the board (undo a dismiss/snooze, or a queued decision not yet taken). */
export function reopen(id) {
  const r = getDb().prepare('SELECT status FROM email_cards WHERE id = ?').get(id);
  if (!r) throw Object.assign(new Error(`no card ${id}`), { status: 404 });
  if (r.status === 'done') throw Object.assign(new Error('already carried out in the mailbox'), { status: 409 });
  getDb().prepare("UPDATE email_cards SET status = 'open', decision = NULL, decided_at = NULL, snooze_until = NULL, updated_at = ? WHERE id = ?").run(now(), id);
  return rowOut(getDb().prepare('SELECT * FROM email_cards WHERE id = ?').get(id));
}

function tomorrowMorning() {
  // 8:00 Pacific tomorrow, computed without a tz library: find today's Pacific date,
  // add a day, then step 8 h past Pacific midnight via the offset.
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  const today = fmt.format(new Date());
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  const offH = pacificOffsetHours(d);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8 - offH)).toISOString();
}
function pacificOffsetHours(d) {
  const s = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'shortOffset' }).formatToParts(d)
    .find((p) => p.type === 'timeZoneName').value; // "GMT-8"
  return Number((s.match(/GMT([+-]\d+)/) || [0, -8])[1]);
}
function pacificHour() {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
}

export function status() {
  const a = triageAgent();
  const parse = (k) => { try { return JSON.parse(getSetting(k) || 'null'); } catch { return null; } };
  return {
    agent: a ? { id: a.id, name: a.name, status: a.status, session: a.screen_session } : null,
    lastPass: parse('email_triage_last_pass'),
    lastRequestedAt: getSetting('email_triage_requested_at') || null,
    intervalMin: intervalMin(),
    hours: hours(),
    enabled: getSetting('email_triage') !== 'off',
  };
}

// ---------------------------------------------------------------- scheduler

const intervalMin = () => Math.max(15, Number(getSetting('email_triage_interval_min')) || 60);
function hours() {
  const m = String(getSetting('email_triage_hours') || '6-22').match(/^(\d+)-(\d+)$/);
  return m ? [Number(m[1]), Number(m[2])] : [6, 22];
}

let forceRun = false;
let wakeFlag = false;
const notified = new Map(); // card id -> ms
export function runNow() { forceRun = true; return { queued: true }; }
function wakeSoon() { wakeFlag = true; }

async function agentFree(agent) {
  const host = agent.host_id ? getHost(agent.host_id) : null;
  if (host && host.status === 'offline') return null;
  const t = await turnState(agent, host);
  if (t && t.pending) return null;
  if (await hasDraft(agent, host)) return null;
  const pane = await capturePane(agent.screen_session, host).catch(() => '');
  if (isQuestionWidget(pane)) return null;
  // No transcript yet = a fresh session: free only once its composer is up.
  if (!t && !/^\s*❯(\s|$)/m.test(pane)) return null;
  return { host: host || null, fresh: !t };
}

async function tick() {
  if (getSetting('email_triage') === 'off') return;
  const agent = triageAgent();
  if (!agent || agent.status === 'stopped' || !agent.screen_session) return;
  if (clearPending(agent.id)) return; // a pass is about to start

  // 1. Decisions waiting: tell the agent (again after 15 min if still untouched).
  const queued = pendingActions();
  const due = queued.filter((q) => !notified.has(q.id) || Date.now() - notified.get(q.id) > RENOTIFY_MS);
  if (due.length && (wakeFlag || due.some((q) => !notified.has(q.id)) || queued.length)) {
    const free = await agentFree(agent);
    if (!free) return;
    const { host } = free;
    const text = `[maestro email] Dave decided on ${queued.length} card${queued.length === 1 ? '' : 's'}. ` +
      'Run `maestro-email actions`, carry each out as ACTIONS.md says, and report each with `maestro-email done` or `maestro-email failed`.';
    const out = await deliverWhenSafe(agent, text, { host, scope: 'email-triage', settled: true });
    if (out.sent) { for (const q of queued) notified.set(q.id, Date.now()); wakeFlag = false; }
    return;
  }
  for (const id of notified.keys()) if (!queued.some((q) => q.id === id)) notified.delete(id);

  // 2. A pass, hourly in waking hours (Pacific), or now if Dave pressed Run.
  const [h0, h1] = hours();
  const h = pacificHour();
  const last = Date.parse(getSetting('email_triage_requested_at') || 0) || 0;
  const dueByClock = h >= h0 && h < h1 && Date.now() - last >= intervalMin() * 60 * 1000;
  if (!forceRun && !dueByClock) return;
  const free = await agentFree(agent);
  if (!free) return;
  if (free.fresh) {
    // Nothing to clear in a brand-new session; selfClear would wait for a turn that never was.
    const out = await deliverWhenSafe(agent, PASS_PROMPT, { host: free.host, scope: 'email-triage', settled: true });
    if (!out.sent) return;
  } else {
    requestClear(agent.id, PASS_PROMPT, { at: 0 });
  }
  setSetting('email_triage_requested_at', now());
  forceRun = false;
  try { logActivity('email_triage_pass', agent.project_id, agent.id, `${agent.name}: triage pass requested`); } catch { /* best effort */ }
}

let timer = null;
let running = false;
export function startEmailTriage(intervalMs = 30000) {
  if (timer) return;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await tick(); } catch (err) { console.error('email-triage:', err.message); } finally { running = false; }
  }, intervalMs);
  timer.unref?.();
}
