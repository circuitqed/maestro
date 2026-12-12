/**
 * Sign-in requests: an agent needs Dave to finish a login in a browser.
 *
 * A fresh Claude config dir's `/login`, a Google OAuth code for an Antigravity agent,
 * a Cloudflare Access or app sign-in, a service's device code: the agent can do
 * everything but click through it, said so mid-reply ("still waiting on you: sign in
 * at ..."), and it sat 10+ hours because nothing surfaced it. "Needs you" only caught
 * agents stopped on a numbered prompt widget.
 *
 * `maestro-signin request "WHAT" [--url URL] [--code CODE] [--note ...]` puts a card in
 * the dashboard's Needs-you area, pushes to admins' phones (again once after 2 h if it
 * is still pending), and logs it. Dave opens the URL, types the code, and marks it
 * Done (or Dismiss); the agent is told in its pane. The agent can also close it itself
 * (`maestro-signin done|cancel ID`) when it sees the login worked.
 *
 * NOT for secrets. The `code` is the short one-time code a device/OAuth flow shows
 * the user to type ("ABCD-EFGH"), which is fine for the admin to see; passwords,
 * tokens and keys go through maestro-secret. The url must be https.
 */
import { getDb, getAgent, getHost, logActivity } from './db.js';
import { sendToAll } from './push.js';
import { deliverWhenSafe } from './inject.js';
import { turnState, hasDraft } from './cacheKeepalive.js';

const REMIND_AFTER_MS = 2 * 60 * 60 * 1000;
const SWEEP_MS = 5 * 60 * 1000;
const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:\-]{0,39}$/;

export function initSigninTables() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS signin_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER,
      host_id INTEGER,
      what TEXT NOT NULL,
      url TEXT,
      code TEXT,
      note TEXT,
      status TEXT NOT NULL DEFAULT 'pending',   -- pending | done | cancelled
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      done_at TEXT,
      done_by TEXT,                              -- 'agent' | 'dave'
      reminded_at TEXT
    );
  `);
}

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

export function validUrl(u) {
  if (u == null || u === '') return null;
  const s = String(u).trim();
  let p;
  try { p = new URL(s); } catch { throw err('url must be a full https:// address'); }
  if (p.protocol !== 'https:') throw err('url must be https');
  if (p.username || p.password) throw err('url must not carry a username or password');
  if (s.length > 2000) throw err('url too long (2000 max)');
  return p.toString();
}

export function validCode(c) {
  if (c == null || c === '') return null;
  const s = String(c).trim();
  if (!CODE_RE.test(s)) throw err('code must be a short one-time login code (letters, digits, - . : space; 40 max). Secrets go through maestro-secret.');
  return s;
}

function row(id) {
  return getDb().prepare(`
    SELECT s.*, a.name AS agent_name, h.name AS host_name FROM signin_requests s
    LEFT JOIN agents a ON a.id = s.agent_id LEFT JOIN hosts h ON h.id = s.host_id
    WHERE s.id = ?`).get(id);
}

export function requestSignin(agent, { what, url, code, note }) {
  const w = String(what || '').trim().slice(0, 200);
  if (!w) throw err('say what to sign in to');
  const u = validUrl(url);
  const c = validCode(code);
  const n = String(note || '').trim().slice(0, 600) || null;
  if (!u && !c && !n) throw err('give a --url, a --code or a --note: Dave needs to know where to sign in');
  // Re-asking for the same thing updates the open card (a new code replaces an expired one).
  const open = getDb().prepare("SELECT id FROM signin_requests WHERE agent_id = ? AND what = ? AND status = 'pending'").get(agent.id, w);
  if (open) {
    getDb().prepare('UPDATE signin_requests SET url = ?, code = ?, note = ? WHERE id = ?').run(u, c, n, open.id);
    try { logActivity('signin_updated', agent.project_id, agent.id, `${agent.name} updated sign-in #${open.id}: ${w}`); } catch { /* best effort */ }
    return { id: open.id, status: 'pending', existing: true };
  }
  const r = getDb().prepare('INSERT INTO signin_requests (agent_id, host_id, what, url, code, note) VALUES (?, ?, ?, ?, ?, ?)')
    .run(agent.id, agent.host_id ?? null, w, u, c, n);
  const id = Number(r.lastInsertRowid);
  try { logActivity('signin_requested', agent.project_id, agent.id, `${agent.name} needs a sign-in (#${id}): ${w}${u ? ` at ${u}` : ''}`); } catch { /* best effort */ }
  pushFor(row(id), false);
  return { id, status: 'pending' };
}

export function signinStatus(agent, id) {
  const r = getDb().prepare('SELECT id, what, url, code, status, created_at, done_at, done_by FROM signin_requests WHERE id = ? AND agent_id = ?').get(id, agent.id);
  if (!r) throw err('no such sign-in request', 404);
  return r;
}

/** The agent closes its own request: it saw the login work, or no longer needs it. */
export function closeByAgent(agent, id, status) {
  const r = getDb().prepare('SELECT * FROM signin_requests WHERE id = ? AND agent_id = ?').get(id, agent.id);
  if (!r) throw err('no such sign-in request', 404);
  if (r.status !== 'pending') return { id, status: r.status };
  getDb().prepare("UPDATE signin_requests SET status = ?, done_at = datetime('now'), done_by = 'agent' WHERE id = ?").run(status, id);
  try { logActivity(`signin_${status}`, agent.project_id, agent.id, `${agent.name} marked sign-in #${id} ${status}: ${r.what}`); } catch { /* best effort */ }
  return { id, status };
}

/** Dave marks one done or dismisses it from the card; the agent is told in its pane. */
export function closeByDave(id, status, user) {
  if (!['done', 'cancelled'].includes(status)) throw err('bad status');
  const r = getDb().prepare('SELECT * FROM signin_requests WHERE id = ?').get(id);
  if (!r) throw err('no such sign-in request', 404);
  if (r.status !== 'pending') throw err(`request is already ${r.status}`, 409);
  getDb().prepare("UPDATE signin_requests SET status = ?, done_at = datetime('now'), done_by = 'dave' WHERE id = ?").run(status, id);
  const agent = r.agent_id ? getAgent(r.agent_id) : null;
  const who = (user && (user.username || user.name)) || 'Dave';
  try {
    logActivity(`signin_${status}`, agent ? agent.project_id : null, r.agent_id, `${who} marked sign-in #${id} ${status === 'done' ? 'done' : 'dismissed'}: ${r.what}`, user ? user.id : null);
  } catch { /* best effort */ }
  if (agent) {
    const host = agent.host_id ? getHost(agent.host_id) : null;
    notify(agent, host, status === 'done'
      ? `[maestro] Dave marked sign-in #${id} done (${r.what}): check it worked, and ask again with maestro-signin request if it did not.`
      : `[maestro] Dave dismissed sign-in #${id} (${r.what}): it will not be done for now; carry on without it or say why it is needed.`);
  }
  return { id, status };
}

/** Admin view: pending first (oldest first), then the last week's closed ones. */
export function listSignins() {
  return getDb().prepare(`
    SELECT s.*, a.name AS agent_name, h.name AS host_name FROM signin_requests s
    LEFT JOIN agents a ON a.id = s.agent_id LEFT JOIN hosts h ON h.id = s.host_id
    WHERE s.status = 'pending' OR s.created_at > datetime('now', '-7 days')
    ORDER BY (s.status = 'pending') DESC, s.id ASC`).all();
}

function pushFor(r, reminder) {
  if (!r) return;
  const name = r.agent_name || 'An agent';
  sendToAll({
    title: reminder ? `${name} still needs a sign-in` : `${name} needs a sign-in`,
    body: `${r.what}${r.code ? ` (code ${r.code})` : ''}. Tap to open.`,
    tag: `signin-${r.id}`,
    agentId: r.agent_id ?? null,
    url: r.agent_id ? `/?agent=${encodeURIComponent(r.agent_id)}` : '/',
  }, { admins: true }).catch((e) => console.error('signins: push failed', e.message));
}

/** One reminder per request, 2 h after it was made, if still pending. */
export function sweepReminders(now = Date.now()) {
  const cutoff = new Date(now - REMIND_AFTER_MS).toISOString().replace('T', ' ').slice(0, 19);
  const due = getDb().prepare("SELECT id FROM signin_requests WHERE status = 'pending' AND reminded_at IS NULL AND created_at <= ?").all(cutoff);
  for (const { id } of due) {
    getDb().prepare("UPDATE signin_requests SET reminded_at = datetime('now') WHERE id = ?").run(id);
    pushFor(row(id), true);
  }
  return due.length;
}

let sweepTimer = null;
export function startSigninReminders() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => { try { sweepReminders(); } catch (e) { console.error('signins: sweep', e.message); } }, SWEEP_MS);
  sweepTimer.unref?.();
}

// Same delivery as the secrets flow: only once the agent's turn has ended, nothing is
// typed, and no question widget is up; retry for ~10 minutes, then give up (the card
// and `maestro-signin status` still say what happened).
function notify(agent, host, text, tries = 40) {
  const again = () => { if (tries > 0) setTimeout(() => notify(agent, host, text, tries - 1), 15000).unref?.(); };
  (async () => {
    const t = await turnState(agent, host).catch(() => null);
    if (t && t.pending) return again();
    if (await hasDraft(agent, host).catch(() => true)) return again();
    const out = await deliverWhenSafe(agent, text, { host, scope: 'signin', settled: true });
    if (!out.sent) again();
  })().catch(again);
}
