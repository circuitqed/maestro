/**
 * Phone push when something on the lab app server (lithium) breaks.
 *
 * Each moved app has exactly one live copy (Dave, 2026-11-30: whatever wasn't migrated
 * should error and alert us, not write to a second copy), so a failure has to reach him.
 * Every 5 min this runs `lab-health` on lithium, which asks each app directly (a site
 * behind Cloudflare Access shows its sign-in page even when the app is down) and checks
 * backup age, the NAS mount and the container firewall. Two public URLs whose answer
 * comes from the app itself also cover the Cloudflare tunnel.
 *
 * A problem alerts after two checks in a row, then at most every 12 h; its recovery
 * alerts once. What has been alerted lives in the `lab_watch_state` setting, so a
 * Maestro restart doesn't announce the same problem again. Maestro runs on oracle: if
 * oracle is down, nothing alerts.
 *
 * Off switch: setting `lab_watch` = `off`. Host name: setting `lab_watch_host`.
 */
import { getHosts, getSetting, setSetting } from './db.js';
import { execOnHost } from './hosts.js';
import { sendToAll } from './push.js';

const EVERY_MS = 5 * 60 * 1000;
const REPEAT_MS = 12 * 60 * 60 * 1000;
const KEY = 'lab_watch_state';
const PUBLIC = [
  ['https://cryostat.lazybrains.com/', 401],
  ['https://yap.circuitqed.com/help', 200],
];

/** Parse lab-health's output. Without its END line the check didn't finish. */
export function parseHealth(out) {
  const lines = String(out || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines[lines.length - 1] !== 'END') return null;
  const problems = {};
  for (const l of lines.slice(0, -1)) {
    const i = l.indexOf('|');
    if (i > 0) problems[l.slice(0, i)] = l.slice(i + 1);
  }
  return problems;
}

/**
 * Pure step: previous state + current problems -> next state and what to send.
 * `unknown`: lab-health didn't run, so its earlier problems are neither confirmed nor cleared.
 */
export function step(prev, problems, now, { unknown = false } = {}) {
  const next = {};
  const alerts = [];
  const recovered = [];
  for (const [k, text] of Object.entries(problems)) {
    const p = prev[k] || { count: 0, at: 0 };
    const e = { count: p.count + 1, at: p.at, text };
    if (e.count >= 2 && (!e.at || now - e.at >= REPEAT_MS)) { e.at = now; alerts.push(text); }
    next[k] = e;
  }
  for (const [k, p] of Object.entries(prev)) {
    if (next[k]) continue;
    if (unknown && k !== 'lithium' && !k.startsWith('public:')) next[k] = p;
    else if (p.at) recovered.push(p.text);
  }
  return { next, alerts, recovered };
}

async function publicProblems() {
  const out = {};
  await Promise.all(PUBLIC.map(async ([url, want]) => {
    let got;
    try {
      got = (await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000) })).status;
    } catch (err) { got = err.cause?.code || err.name; }
    if (got !== want) out[`public:${url}`] = `${new URL(url).hostname} answered ${got} (expected ${want})`;
  }));
  return out;
}

export async function checkLab() {
  if (getSetting('lab_watch') === 'off') return null;
  const name = getSetting('lab_watch_host') || 'lithium';
  const host = getHosts().find((h) => h.name === name);
  if (!host) return null;
  let health = null;
  let why = '';
  try {
    const { stdout } = await execOnHost(host, 'sudo -n /usr/local/sbin/lab-health', { timeout: 90000 });
    health = parseHealth(stdout);
    if (!health) why = 'health check did not finish';
  } catch (err) { why = err.killed ? 'health check timed out' : 'could not run the health check'; }
  const problems = { ...(health || { lithium: `${name}: ${why}` }), ...(await publicProblems()) };

  let prev = {};
  try { prev = JSON.parse(getSetting(KEY) || '{}'); } catch { /* start clean */ }
  const { next, alerts, recovered } = step(prev, problems, Date.now(), { unknown: !health });
  setSetting(KEY, JSON.stringify(next));

  const send = (title, items, tag) => sendToAll({ title, body: items.slice(0, 4).join('\n') + (items.length > 4 ? `\n+${items.length - 4} more` : ''), tag, url: '/' }, { admins: true })
    .catch((err) => console.error('labWatch: push failed', err.message));
  if (alerts.length) { console.error('labWatch: PROBLEM', alerts.join('; ')); await send(`Lab server: ${alerts.length > 1 ? `${alerts.length} problems` : 'problem'}`, alerts, 'lab-problem'); }
  if (recovered.length) { console.log('labWatch: recovered', recovered.join('; ')); await send('Lab server: fixed', recovered.map((t) => `Was: ${t}`), 'lab-fixed'); }
  return { problems, alerts, recovered };
}

let running = false;
export function startLabWatch() {
  const run = async () => {
    if (running) return;
    running = true;
    try { await checkLab(); } catch (err) { console.error('labWatch', err.message); } finally { running = false; }
  };
  setTimeout(run, 90 * 1000);
  setInterval(run, EVERY_MS);
}
