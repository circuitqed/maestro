/**
 * Secret submitter: Dave pastes a secret into Maestro and it is written straight to a
 * file on a host, mode 600. It never enters a chat, a pane, argv, Maestro's database
 * or its logs.
 *
 * Two ways in:
 *   - an agent asks (`maestro-secret request NAME FILE "what it is for"`): a card
 *     appears on the dashboard with a password box; when Dave stores it, the agent is
 *     told the path and a short fingerprint, never the value;
 *   - Dave stores one unasked (header menu -> Store a secret), choosing host and path.
 *
 * What is kept: who asked, the path, the time and an 8-hex sha256 prefix (so "is this
 * the key I pasted?" can be answered). The value exists only in the request body, the
 * ssh stdin pipe, and the file.
 *
 * Paths: absolute after ~ expansion, under the target user's home, no "..", plain
 * characters only. An existing file is not overwritten unless the request said
 * replace (shown on the card).
 */
import crypto from 'crypto';
import { getDb, getAgent, getHost, getHosts, logActivity, getSetting } from './db.js';
import { execOnHostWithInput, isRemote, shellQuote } from './hosts.js';
import { deliverWhenSafe } from './inject.js';
import { turnState, hasDraft } from './cacheKeepalive.js';

const MAX_VALUE = 64 * 1024;
const PATH_RE = /^~\/[A-Za-z0-9._\-/]+$/;

export function initSecretTables() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS secret_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER,
      host_id INTEGER,
      name TEXT NOT NULL,
      about TEXT,
      file_path TEXT NOT NULL,
      replace_ok INTEGER DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      fingerprint TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      stored_at TEXT
    );
  `);
}

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** "~/x/y" only: relative to the target user's home, no traversal. */
export function validPath(p) {
  const s = String(p || '').trim();
  if (!PATH_RE.test(s)) return null;
  if (s.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  if (s.endsWith('/')) return null;
  // Never over the things that grant access to everything else.
  if (/^~\/\.ssh\//.test(s) || /^~\/\.(bashrc|profile|bash_profile|zshrc)$/.test(s)) return null;
  return s;
}

export function requestSecret(agent, { name, file, about, replace }) {
  const path = validPath(file);
  if (!path) throw err('file must look like ~/.config/<service>/<name> (under your home, no .., not ~/.ssh)');
  const nm = String(name || '').trim().slice(0, 80);
  if (!nm) throw err('name the secret');
  const open = getDb().prepare("SELECT id FROM secret_requests WHERE agent_id = ? AND file_path = ? AND status = 'pending'").get(agent.id, path);
  if (open) return { id: open.id, status: 'pending', existing: true };
  const r = getDb().prepare('INSERT INTO secret_requests (agent_id, host_id, name, about, file_path, replace_ok) VALUES (?, ?, ?, ?, ?, ?)')
    .run(agent.id, agent.host_id ?? null, nm, String(about || '').slice(0, 600), path, replace ? 1 : 0);
  try { logActivity('secret_requested', agent.project_id, agent.id, `${agent.name} asked for a secret: ${nm} -> ${path}`); } catch { /* best effort */ }
  return { id: r.lastInsertRowid, status: 'pending' };
}

export function requestStatus(agent, id) {
  const r = getDb().prepare('SELECT id, name, file_path, status, fingerprint, stored_at FROM secret_requests WHERE id = ? AND agent_id = ?').get(id, agent.id);
  if (!r) throw err('no such request', 404);
  return r;
}

export function listRequests() {
  return getDb().prepare(`
    SELECT s.*, a.name AS agent_name, h.name AS host_name FROM secret_requests s
    LEFT JOIN agents a ON a.id = s.agent_id LEFT JOIN hosts h ON h.id = s.host_id
    WHERE s.status = 'pending' OR s.created_at > datetime('now', '-7 days')
    ORDER BY s.id DESC`).all();
}

// --- The issuer: one agent (maestro-admin, Linux user maestro) may fill pending cards ---
// It mints narrow credentials (a Tailscale auth key, a scoped Cloudflare token) and hands
// them to the agent that asked, the same way Dave's paste would. Two checks, because the
// shared agent token plus X-Maestro-Session is spoofable by any agent running as dave:
// config.secretsIssuer on the agent AND a second token (setting secrets_issuer_token)
// that lives only in the issuer's own home (~/.maestro/issuer-token, mode 600).
export function isIssuer(agent, presented) {
  if (!agent || !agent.config || agent.config.secretsIssuer !== true) return false;
  const want = getSetting('secrets_issuer_token');
  if (!want || typeof presented !== 'string' || presented.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(want));
}

/** Pending cards, for the issuer: who asked, where it goes, what for. Never values. */
export function pendingForIssuer() {
  return getDb().prepare(`
    SELECT s.id, s.name, s.about, s.file_path, s.created_at, a.name AS agent_name, h.name AS host_name
    FROM secret_requests s LEFT JOIN agents a ON a.id = s.agent_id LEFT JOIN hosts h ON h.id = s.host_id
    WHERE s.status = 'pending' ORDER BY s.id`).all();
}

export async function fulfilByIssuer(issuer, id, value) {
  const out = await fulfil(id, value);
  logActivity('secret_issued', null, issuer.id, `${issuer.name} filled secret request #${id}`);
  return out;
}

export function cancelRequest(id) {
  getDb().prepare("UPDATE secret_requests SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(id);
  return { ok: true };
}

const fingerprint = (v) => crypto.createHash('sha256').update(v).digest('hex').slice(0, 8);

async function writeOnHost(host, path, value, replace) {
  // $HOME expands on the target; the path itself is quoted. umask before anything is
  // created; temp file + mv so a reader never sees half a secret.
  const rel = path.slice(2);
  const cmd = `set -e; umask 077; f="$HOME"/${shellQuote(rel)}; d=$(dirname "$f"); mkdir -p "$d"; ` +
    (replace ? '' : `if [ -e "$f" ]; then echo EXISTS; exit 3; fi; `) +
    `t=$(mktemp "$d/.secret.XXXXXX"); cat > "$t"; chmod 600 "$t"; mv -f "$t" "$f"; echo OK`;
  try {
    await execOnHostWithInput(host, cmd, value, { timeout: 20000 });
  } catch (e) {
    if (e.code === 3) throw err(`${path} already exists on that host; ask again with replace, or pick another path`, 409);
    throw err(`could not write on the host: ${(e.stderr || e.message || '').toString().slice(0, 200)}`, 502);
  }
}

function cleanValue(v) {
  if (typeof v !== 'string' || !v.length) throw err('paste the secret');
  if (v.length > MAX_VALUE) throw err('too long (64 KB max)');
  // A pasted single line gets one trailing newline; multi-line (PEM, env files) as-is.
  return /\n/.test(v.trim()) ? (v.endsWith('\n') ? v : v + '\n') : v.trim() + '\n';
}

/** Dave answers an agent's request. */
export async function fulfil(id, value) {
  const r = getDb().prepare('SELECT * FROM secret_requests WHERE id = ?').get(id);
  if (!r) throw err('no such request', 404);
  if (r.status !== 'pending') throw err(`request is ${r.status}`, 409);
  const v = cleanValue(value);
  const host = r.host_id ? getHost(r.host_id) : null;
  await writeOnHost(host, r.file_path, v, !!r.replace_ok);
  const fp = fingerprint(v);
  getDb().prepare("UPDATE secret_requests SET status = 'stored', fingerprint = ?, stored_at = datetime('now') WHERE id = ?").run(fp, id);
  const agent = r.agent_id ? getAgent(r.agent_id) : null;
  if (agent) {
    try { logActivity('secret_stored', agent.project_id, agent.id, `secret ${r.name} stored at ${r.file_path} (sha256 ${fp})`); } catch { /* best effort */ }
    notify(agent, host, `[maestro secret] Dave stored "${r.name}" at ${r.file_path} (mode 600, sha256 ${fp}). ` +
      'Read it from that file in your code or config; never print it, echo it, or put it in argv.');
  }
  return { id, status: 'stored', fingerprint: fp, file: r.file_path };
}

/** Dave stores one unasked. */
export async function storeDirect({ hostId, file, value, name, agentId, replace }) {
  const path = validPath(file);
  if (!path) throw err('path must look like ~/.config/<service>/<name> (no .., not ~/.ssh)');
  const hosts = getHosts();
  const host = hostId ? hosts.find((h) => h.id === Number(hostId)) : hosts.find((h) => !isRemote(h));
  if (!host) throw err('no such host', 404);
  const v = cleanValue(value);
  await writeOnHost(isRemote(host) ? host : null, path, v, !!replace);
  const fp = fingerprint(v);
  const agent = agentId ? getAgent(Number(agentId)) : null;
  getDb().prepare("INSERT INTO secret_requests (agent_id, host_id, name, about, file_path, replace_ok, status, fingerprint, stored_at) VALUES (?, ?, ?, 'stored by Dave', ?, ?, 'stored', ?, datetime('now'))")
    .run(agent ? agent.id : null, isRemote(host) ? host.id : null, String(name || path).slice(0, 80), path, replace ? 1 : 0, fp);
  if (agent) {
    notify(agent, agent.host_id ? getHost(agent.host_id) : null,
      `[maestro secret] Dave stored "${name || path}" at ${path} on ${host.name} (mode 600, sha256 ${fp}). Read it from that file; never print it.`);
  }
  return { status: 'stored', fingerprint: fp, file: path, host: host.name };
}

// The notice may hit a busy agent; retry for a few minutes, then give up (the card
// and `maestro-secret status` still say it is stored).
function notify(agent, host, text, tries = 40) {
  const again = () => { if (tries > 0) setTimeout(() => notify(agent, host, text, tries - 1), 15000).unref?.(); };
  (async () => {
    // Turn ended (transcript) and nothing typed; deliverWhenSafe still refuses a question widget.
    const t = await turnState(agent, host).catch(() => null);
    if (t && t.pending) return again();
    if (await hasDraft(agent, host).catch(() => true)) return again();
    const out = await deliverWhenSafe(agent, text, { host, scope: 'secret', settled: true });
    if (!out.sent) again();
  })().catch(again);
}
