/**
 * Host guard: pause the biggest agent job before a machine runs out of memory or disk.
 *
 * Why (2026-12-13): the mac mini (16 GB) ran mtg-deckbuilder's Rust builds (rustc at
 * 5.7 GB), a 3D reconstruction writing GBs, Chrome and whisper at once, with its disk at
 * 99%. macOS killed things three times in 35 minutes, then hung; the watchdog restarted
 * it and FileVault kept it at the unlock screen all night. diskWatch had pushed "99%"
 * two minutes before, but a push only helps if someone acts on it within minutes.
 *
 * Every minute, per POSIX host: memory headroom and disk free, and the processes under
 * that login's tmux panes (agent work), grouped by process group. When a machine is
 * critical twice in a row, the largest agent job (>= 1 GB resident) is paused with
 * SIGSTOP on its whole process group: nothing is lost, it just stops growing and
 * writing. One more job may be paused per 2 minutes while it stays critical (max 3 per
 * host). Once the machine has been clear for two checks every paused job gets SIGCONT.
 * The owning agent is told both times (safe delivery), admins get a push, and both are
 * in the activity log (`host_guard`).
 *
 * Never touched: anything outside a tmux pane (Chrome, system, whisper-server, Docker),
 * other users' processes, and the agent CLIs and shells themselves.
 *
 * Thresholds. Memory: Linux MemAvailable below 5% of RAM with swap under 25% free (or
 * none) is critical, above 15% is clear; macOS kern.memorystatus_level (percent of
 * memory available, what Activity Monitor's pressure graph uses) below 12 is critical,
 * above 30 clear. Disk: under 2% or 3 GB free is critical, over 5% and 8 GB clear.
 * Setting `host_guard` = `off` stops it; `observe` measures and logs without pausing.
 */
import { getHosts, getHost, getAgents, getSetting, setSetting, logActivity } from './db.js';
import { turnState, hasDraft } from './cacheKeepalive.js';
import { execOnHostWithInput, isRemote, isWindows } from './hosts.js';
import { sendToAll } from './push.js';
import { deliverWhenSafe } from './inject.js';

const EVERY_MS = 60 * 1000;
const MIN_JOB_BYTES = 1e9;
const MAX_PAUSED = 3;
const NEXT_PAUSE_MS = 2 * 60 * 1000;
const NOTICE_TTL_MS = 30 * 60 * 1000;

const SCRIPT = String.raw`
R="$1"
OS=$(uname -s)
echo "os=$OS"
if [ "$OS" = Linux ]; then
  awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} /^SwapTotal:/{st=$2} /^SwapFree:/{sf=$2}
       END{printf "mem=%.1f\n", 100*a/t; if(st>0) printf "swapfree=%.1f\n", 100*sf/st; else print "swapfree=-1"}' /proc/meminfo
else
  echo "mem=$(sysctl -n kern.memorystatus_level 2>/dev/null)"
  echo "swapfree=-1"
fi
df -Pk / $R 2>/dev/null | awk 'NR>1 && !seen[$2 " " $4]++ {printf "disk=%s|%.0f|%.0f\n", $6, $2*1024, $4*1024}'
tmux list-panes -a -F 'pane=#{session_name} #{pane_pid}' 2>/dev/null
ps -U "$(id -u)" -o pid=,ppid=,pgid=,rss=,comm= 2>/dev/null | awk '{printf "p=%s", $1; for(i=2;i<=NF;i++) printf " %s", $i; print ""}'
`;

export function parseGuard(stdout) {
  const out = { mem: null, swapFree: null, disks: [], panes: [], procs: [] };
  for (const line of String(stdout).split('\n')) {
    const i = line.indexOf('=');
    if (i < 0) continue;
    const k = line.slice(0, i), v = line.slice(i + 1);
    if (k === 'os') out.os = v;
    else if (k === 'mem') out.mem = v === '' ? null : Number(v);
    else if (k === 'swapfree') out.swapFree = Number(v);
    else if (k === 'disk') {
      const [mount, size, avail] = v.split('|');
      out.disks.push({ mount, size: Number(size), avail: Number(avail) });
    } else if (k === 'pane') {
      const j = v.lastIndexOf(' ');
      out.panes.push({ session: v.slice(0, j), pid: Number(v.slice(j + 1)) });
    } else if (k === 'p') {
      const [pid, ppid, pgid, rss, ...rest] = v.trim().split(/\s+/);
      out.procs.push({ pid: +pid, ppid: +ppid, pgid: +pgid, rss: +rss * 1024, comm: rest.join(' ') });
    }
  }
  return out;
}

/** 'critical' | 'clear' | 'between', plus why. */
export function classify(g) {
  const why = [];
  let critical = false, clear = true;
  if (Number.isFinite(g.mem)) {
    if (g.os === 'Darwin') {
      if (g.mem < 12) { critical = true; why.push(`memory ${g.mem}% available`); }
      if (g.mem <= 30) clear = false;
    } else {
      const swapLow = !(g.swapFree > 25); // no swap (-1) counts as low
      if (g.mem < 5 && swapLow) { critical = true; why.push(`memory ${g.mem}% available`); }
      if (g.mem <= 15) clear = false;
    }
  }
  for (const d of g.disks) {
    if (!d.size) continue;
    const pct = (100 * d.avail) / d.size;
    if (pct < 2 || d.avail < 3e9) { critical = true; why.push(`disk ${d.mount} ${(d.avail / 1e9).toFixed(1)} GB free`); }
    if (pct <= 5 || d.avail <= 8e9) clear = false;
  }
  return { state: critical ? 'critical' : clear ? 'clear' : 'between', why };
}

const AGENT_CLI = /(^|\/)(claude|codex|agy|antigravity)$/; // the agent itself; its tool shells are jobs

/**
 * Agent jobs on this host: process groups below a tmux pane, excluding the groups the
 * pane's own shell and agent CLI live in. Largest first.
 */
export function agentJobs(g) {
  const byPid = new Map(g.procs.map((p) => [p.pid, p]));
  const children = new Map();
  for (const p of g.procs) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p);
  }
  const jobs = new Map(); // pgid -> job
  for (const pane of g.panes) {
    const root = byPid.get(pane.pid);
    if (!root) continue;
    // Groups that hold the pane shell or an agent CLI are the agent itself.
    const own = new Set([root.pgid]);
    const stack = [root];
    const under = [];
    while (stack.length) {
      const p = stack.pop();
      under.push(p);
      if (AGENT_CLI.test(p.comm) && p !== root) own.add(p.pgid);
      for (const c of children.get(p.pid) || []) stack.push(c);
    }
    for (const p of under) {
      if (own.has(p.pgid) || p.pgid <= 1) continue;
      const j = jobs.get(p.pgid) || { pgid: p.pgid, session: pane.session, rss: 0, top: null, procs: 0 };
      j.rss += p.rss;
      j.procs += 1;
      if (!j.top || p.rss > j.top.rss) j.top = p;
      jobs.set(p.pgid, j);
    }
  }
  return [...jobs.values()].sort((a, b) => b.rss - a.rss);
}

const state = new Map(); // hostId -> { critical, clear, paused: Map<pgid, job>, lastPauseAt }

// Paused jobs survive a Maestro restart: a redeploy must never leave a job stopped
// forever. Kept in setting host_guard_paused as {hostId: [job, ...]}.
function savePaused() {
  const out = {};
  for (const [id, s] of state) if (s.paused.size) out[id] = [...s.paused.values()];
  try { setSetting('host_guard_paused', JSON.stringify(out)); } catch { /* best effort */ }
}
function loadPaused() {
  try {
    const saved = JSON.parse(getSetting('host_guard_paused') || '{}');
    for (const [id, jobs] of Object.entries(saved)) {
      state.set(Number(id), { critical: 0, clear: 0, paused: new Map(jobs.map((j) => [j.pgid, j])), lastPauseAt: 0 });
    }
  } catch { /* nothing saved */ }
}
const notices = []; // { agentId, host, text, until }
let timer = null;

const gb = (n) => `${(n / 1e9).toFixed(1)} GB`;

async function signal(host, sig, pgid) {
  const cmd = `kill -${sig} -- -${Number(pgid)}`;
  await execOnHostWithInput(host, 'sh -s', cmd + '\n', { timeout: 15000 });
}

function agentFor(host, session) {
  return getAgents().find((a) => a.screen_session === session && (a.host_id || 1) === (host.id || 1)) || null;
}

function notify(host, job, text) {
  const agent = agentFor(host, job.session);
  if (agent) notices.push({ agent, host, text, until: Date.now() + NOTICE_TTL_MS });
}

async function flushNotices() {
  for (let i = notices.length - 1; i >= 0; i--) {
    const n = notices[i];
    if (Date.now() > n.until) { notices.splice(i, 1); continue; }
    try {
      // Same safe moment as yap push: its own turn has ended, no draft, no question.
      const host = n.agent.host_id ? getHost(n.agent.host_id) : null;
      const t = await turnState(n.agent, host).catch(() => null);
      if (t && t.pending) continue;
      if (await hasDraft(n.agent, host).catch(() => true)) continue;
      const r = await deliverWhenSafe(n.agent, n.text, { host, scope: 'hostguard', settled: t ? true : null });
      if (r.sent) notices.splice(i, 1);
    } catch { /* retried next tick */ }
  }
}

async function checkHost(host, mode) {
  const root = isRemote(host) ? host.default_root || '' : process.env.HOME || '/home/dave';
  let g;
  try {
    const { stdout } = await execOnHostWithInput(host, `sh -s -- '${String(root).replace(/'/g, `'\\''`)}'`, SCRIPT, { timeout: 20000 });
    g = parseGuard(stdout);
  } catch {
    return; // unreachable: nothing to judge
  }
  const s = state.get(host.id) || { critical: 0, clear: 0, paused: new Map(), lastPauseAt: 0 };
  state.set(host.id, s);
  const { state: st, why } = classify(g);
  s.critical = st === 'critical' ? s.critical + 1 : 0;
  s.clear = st === 'clear' ? s.clear + 1 : 0;

  // Paused jobs that ended on their own (killed by the agent) are forgotten.
  const live = new Set(g.procs.map((p) => p.pgid));
  const before = s.paused.size;
  for (const pgid of [...s.paused.keys()]) if (!live.has(pgid)) s.paused.delete(pgid);
  if (s.paused.size !== before) savePaused();

  if (s.critical >= 2 && mode !== 'observe' && s.paused.size < MAX_PAUSED && Date.now() - s.lastPauseAt > NEXT_PAUSE_MS) {
    const job = agentJobs(g).find((j) => j.rss >= MIN_JOB_BYTES && !s.paused.has(j.pgid));
    if (job) {
      try {
        await signal(host, 'STOP', job.pgid);
        s.paused.set(job.pgid, job);
        s.lastPauseAt = Date.now();
        savePaused();
        const what = `${job.top.comm.split('/').pop()} (pid ${job.top.pid}, group ${job.pgid}, ${job.procs} processes, ${gb(job.rss)})`;
        console.log(`hostGuard: ${host.name} critical (${why.join(', ')}): paused ${job.session}'s ${what}`);
        logActivity('host_guard', null, agentFor(host, job.session)?.id || null,
          `${host.name}: ${why.join(', ')}. Paused ${job.session}'s job ${what} with SIGSTOP; resumes when the machine recovers.`);
        sendToAll({
          title: `${host.name} almost out of ${why.some((w) => w.startsWith('memory')) ? 'memory' : 'disk'}`,
          body: `Paused ${job.session}'s ${job.top.comm.split('/').pop()} (${gb(job.rss)}) so the machine doesn't hang. ${why.join(', ')}.`,
          tag: `hostguard-${host.id}`,
        }, { admins: true }).catch(() => {});
        notify(host, job, `[maestro host guard] ${host.name} is about to run out (${why.join(', ')}). To keep the machine from hanging I paused your job ${what} with SIGSTOP. Nothing is lost: it resumes by itself when the machine recovers, and I'll tell you. Meanwhile don't start other heavy jobs on ${host.name}. If it can run elsewhere (\`maestro-usage\` and the Hosts tab show idle machines), kill it instead (\`kill -CONT -- -${job.pgid}; kill -TERM -- -${job.pgid}\`) and move it, or make it lighter (fewer parallel jobs). Note it in your status.`);
      } catch (err) {
        console.error(`hostGuard: ${host.name}: pause failed:`, err.message);
      }
    }
  }

  if (s.clear >= 2 && s.paused.size) {
    for (const [pgid, job] of s.paused) {
      try {
        await signal(host, 'CONT', pgid);
        logActivity('host_guard', null, agentFor(host, job.session)?.id || null, `${host.name}: recovered; resumed ${job.session}'s job (group ${pgid}).`);
        notify(host, job, `[maestro host guard] ${host.name} has recovered, so your paused job (group ${pgid}, ${job.top.comm.split('/').pop()}) is running again.`);
      } catch (err) {
        console.error(`hostGuard: ${host.name}: resume failed:`, err.message);
      }
    }
    s.paused.clear();
    savePaused();
  }
}

export async function guardTick() {
  const mode = getSetting('host_guard');
  if (mode === 'off') return;
  const hosts = getHosts().filter((h) => !isWindows(h) && !(h.ssh_target && h.status === 'offline'));
  await Promise.all(hosts.map((h) => checkHost(h, mode).catch((err) => console.error('hostGuard:', h.name, err.message))));
  await flushNotices();
}

export function startHostGuard() {
  if (timer) return;
  loadPaused();
  timer = setInterval(() => { guardTick().catch(() => {}); }, EVERY_MS);
}

export const _internals = { state, notices };
