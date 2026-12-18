/**
 * Shepherd: is each agent getting anywhere, and does it need Dave?
 *
 * "Needs you" catches an agent stopped on a select widget, but most stalls look
 * calm: a turn that ends "Want me to…?", "next I'll run X" and then nothing, a
 * question to Dave buried in a long reply, the same error three times and a
 * shrug. Those sat until someone happened to open the pane. (Idea from Dave's
 * friend EJ: an agent that walks the fleet and either prods or flags.)
 *
 * This is the flag half, deliberately without prodding for now (Dave, 2026-11-29):
 * a wrong flag costs a glance, a wrong prod types into someone's agent.
 *
 *   - Every TICK, each running Claude agent whose turn ENDED at least IDLE_MIN ago
 *     and hasn't been reviewed at that point gets one cheap model read of its last
 *     few turns (Sonnet through the Stanford gateway, ~$0.004).
 *   - The model returns a status, a one-line summary, and whether Dave is needed.
 *     A flag shows in "Needs you" and goes to the phone; it clears itself when the
 *     agent's turn moves on, or when Dave dismisses it.
 *   - An agent on a select widget is left to the monitor's own "needs you".
 *
 * The summaries double as a status board: GET /api/shepherd lists them, and
 * POST /api/shepherd/digest has the model write one fleet-wide "what's been
 * happening, what you need to do".
 *
 * Off switches: setting `shepherd`='off'; `config.shepherd: false` per agent.
 */
import { getAgents, getHost, getSetting, getDb } from './db.js';
import { execOnHost, shellQuote } from './hosts.js';
import { resolveTranscriptFile } from './transcript.js';
import { turnState } from './cacheKeepalive.js';
import { spendLast24h } from './tokenSpend.js';
import { getAllWaiting } from './agentMonitor.js';
import { sendToAll } from './push.js';
import fs from 'fs';

const TICK_MS = 5 * 60 * 1000;
const IDLE_MIN = 10; // a turn that just ended may be followed by another; wait a bit
const MODEL = 'claude-sonnet-5-5';
const GATEWAY_SETTINGS = '/home/dave/.claude-accts/stanford-api/settings.json';
const PARALLEL = 3;
const EXCERPT_CHARS = 9000;

let running = false;
const listeners = new Set();
export function onShepherdChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(agentId) {
  for (const fn of listeners) { try { fn({ type: 'shepherd', agentId }); } catch { /* ignore */ } }
}

function ensureTable() {
  getDb().exec(`CREATE TABLE IF NOT EXISTS shepherd (
    agent_id INTEGER PRIMARY KEY,
    reviewed_key TEXT,
    reviewed_at TEXT,
    status TEXT,
    summary TEXT,
    flag INTEGER DEFAULT 0,
    reason TEXT,
    todo TEXT,
    flagged_since TEXT,
    dismissed_key TEXT,
    cost REAL DEFAULT 0
  )`);
  // Evidence for "waiting on a job" (probeLive below); added 2026-12-13.
  for (const col of ['live TEXT', 'live_at TEXT']) {
    try { getDb().exec(`ALTER TABLE shepherd ADD COLUMN ${col}`); } catch { /* already there */ }
  }
}

function gatewayKey() {
  const s = JSON.parse(fs.readFileSync(GATEWAY_SETTINGS, 'utf8'));
  const env = s.env || {};
  if (!env.ANTHROPIC_AUTH_TOKEN || !env.ANTHROPIC_BASE_URL) throw new Error('gateway account is not configured');
  return { key: env.ANTHROPIC_AUTH_TOKEN, base: env.ANTHROPIC_BASE_URL.replace(/\/$/, '') };
}

// maxTokens covers the model's THINKING as well as its answer (claude-sonnet-5-5 thinks
// unasked), so a limit sized for the answer alone can return no text at all: the digest
// came back blank on 2026-12-18 at 1200. Leave plenty; unused tokens cost nothing.
async function ask(system, text, maxTokens = 4000) {
  const { key, base } = gatewayKey();
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, authorization: `Bearer ${key}`, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system, messages: [{ role: 'user', content: text }] }),
    signal: AbortSignal.timeout(90000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || `HTTP ${res.status}`);
  const out = (body.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  const cost = Number(res.headers.get('x-litellm-response-cost')) || 0;
  return { out, cost, truncated: body.stop_reason === 'max_tokens' };
}

// The recent conversation, compacted: who said what, tool calls by name. Python 3.6+
// with no f-string tricks, since this runs on every host (mac mini included).
const EXCERPT_PY = `
import json,sys
items=[]
for l in sys.stdin:
    try: r=json.loads(l)
    except Exception: continue
    t=r.get('type')
    if t not in ('user','assistant') or r.get('isSidechain'): continue
    c=(r.get('message') or {}).get('content')
    if isinstance(c,str): c=[{'type':'text','text':c}]
    if not isinstance(c,list): continue
    for b in c:
        if not isinstance(b,dict): continue
        k=b.get('type')
        if k=='text' and b.get('text','').strip():
            items.append(('DAVE/SYSTEM' if t=='user' else 'AGENT', b['text'].strip(), r.get('timestamp','')))
        elif k=='tool_use':
            inp=b.get('input') or {}
            hint=inp.get('command') or inp.get('file_path') or inp.get('description') or inp.get('pattern') or ''
            items.append(('TOOL', '%s %s' % (b.get('name'), str(hint)[:160]), r.get('timestamp','')))
        elif k=='tool_result' and b.get('is_error'):
            txt=b.get('content')
            if isinstance(txt,list): txt=' '.join(x.get('text','') for x in txt if isinstance(x,dict))
            items.append(('TOOL ERROR', str(txt)[:300], r.get('timestamp','')))
out=[]
for who,txt,ts in items[-60:]:
    lim=3000 if who=='AGENT' else 700
    out.append('[%s %s] %s' % (who, ts[:16], txt[:lim]))
print('\\n'.join(out))
`;

async function excerpt(agent, host) {
  const file = await resolveTranscriptFile(agent, host).catch(() => null);
  if (!file) return null;
  const { stdout } = await execOnHost(host, `tail -n 600 ${shellQuote(file)} | python3 -c ${shellQuote(EXCERPT_PY)}`, { timeout: 20000 });
  const text = String(stdout).trim();
  return text.length > EXCERPT_CHARS ? text.slice(-EXCERPT_CHARS) : text;
}

const REVIEW_SYSTEM = `You review the latest activity of one AI coding agent for its owner, Dave, who runs dozens of them and cannot read them all. Lines marked DAVE/SYSTEM are messages the agent received (from Dave, or automated notices from Maestro/yap). AGENT lines are its replies; TOOL lines are its actions. The agent's turn has ended and it is now idle.

Decide whether Dave needs to look at it. Flag (flag=true) when ANY of these hold:
- it asked Dave a question, offered options, or ended on "want me to…?"/"should I…?" and is waiting for an answer;
- it is blocked on something only a person can do (log in, a password or credential, approve spend, physical action, a decision about goals or other people);
- it looks stuck: the same error repeatedly, gave up, or said it would continue/check back and then stopped with nothing scheduled;
- it reported something broken or risky that Dave should know about.
Do NOT flag: work reported finished with nothing asked; an agent waiting on a background job, a timer, or another agent in a way it set up itself; automated keep-alive replies.

Reply with ONLY a JSON object:
{"status": "done" | "needs_dave" | "stuck" | "waiting_on_job" | "waiting_on_other_agent" | "idle",
 "flag": true|false,
 "reason": "<=10 words, why flagged, empty if not",
 "todo": "what Dave should do, one short sentence, empty if nothing",
 "summary": "1-2 plain sentences, at most 40 words: what it has been working on and where it stands now"}`;

function parse(out) {
  const m = String(out).match(/\{[\s\S]*\}/);
  if (!m) throw new Error(`no JSON in review: ${JSON.stringify(String(out).slice(0, 200))}`);
  const j = JSON.parse(m[0]);
  return {
    status: String(j.status || 'idle').slice(0, 40),
    flag: !!j.flag,
    reason: String(j.reason || '').slice(0, 160),
    todo: String(j.todo || '').slice(0, 300),
    summary: String(j.summary || '').slice(0, 600),
  };
}

function row(agentId) {
  return getDb().prepare('SELECT * FROM shepherd WHERE agent_id = ?').get(agentId) || null;
}

export async function reviewAgent(agent, host, key) {
  const text = await excerpt(agent, host);
  if (!text) return null;
  const { out, cost } = await ask(REVIEW_SYSTEM, `Agent "${agent.name}" on ${host ? host.name : 'oracle'}.\n\n${text}`, 4000);
  let v;
  try { v = parse(out); } catch (err) {
    // Remember the failure at this point in the conversation, or every tick pays
    // for the same unreadable review again. The next turn gets a fresh try.
    getDb().prepare(`INSERT INTO shepherd (agent_id, reviewed_key, reviewed_at, status, cost) VALUES (?, ?, ?, 'unreadable', ?)
      ON CONFLICT(agent_id) DO UPDATE SET reviewed_key=excluded.reviewed_key, reviewed_at=excluded.reviewed_at, cost=shepherd.cost + excluded.cost`)
      .run(agent.id, key, new Date().toISOString(), cost);
    throw err;
  }
  const prev = row(agent.id);
  const now = new Date().toISOString();
  const dismissed = prev && prev.dismissed_key === key;
  const flag = v.flag && !dismissed;
  const since = flag ? (prev && prev.flag ? prev.flagged_since : now) : null;
  getDb().prepare(`INSERT INTO shepherd (agent_id, reviewed_key, reviewed_at, status, summary, flag, reason, todo, flagged_since, dismissed_key, cost)
    VALUES (@id, @key, @now, @status, @summary, @flag, @reason, @todo, @since, @dk, @cost)
    ON CONFLICT(agent_id) DO UPDATE SET reviewed_key=@key, reviewed_at=@now, status=@status, summary=@summary, flag=@flag,
      reason=@reason, todo=@todo, flagged_since=@since, cost=shepherd.cost + @cost`)
    .run({ id: agent.id, key, now, status: v.status, summary: v.summary, flag: flag ? 1 : 0, reason: v.reason, todo: v.todo, since, dk: prev ? prev.dismissed_key : null, cost });
  if (flag && !(prev && prev.flag)) {
    sendToAll({
      title: `${agent.name}: ${v.reason || 'needs you'}`,
      body: v.todo || v.summary,
      tag: `shepherd-${agent.id}`,
      agentId: agent.id,
      url: `/?agent=${encodeURIComponent(agent.id)}`,
    }, { admins: true }).catch((err) => console.error('shepherd: push failed', err.message));
  }
  console.log(`shepherd: ${agent.name} -> ${v.status}${flag ? ` FLAG (${v.reason})` : ''} $${cost.toFixed(4)}`);
  emit(agent.id);
  return v;
}

function clearFlag(agentId) {
  const r = row(agentId);
  if (r && r.flag) {
    getDb().prepare('UPDATE shepherd SET flag = 0, flagged_since = NULL WHERE agent_id = ?').run(agentId);
    emit(agentId);
  }
}

async function considerAgent(agent, waiting) {
  await reviewIfDue(agent, waiting);
  // Every tick, not only after a new turn: the evidence is what goes stale.
  if (agent.status !== 'stopped' && agent.host_status !== 'offline') {
    const host = agent.host_id ? getHost(agent.host_id) : null;
    await refreshLive(agent, host).catch((err) => console.error(`shepherd: live probe ${agent.name}:`, err.message));
  }
}

async function reviewIfDue(agent, waiting) {
  const c = agent.config || {};
  if ((c.provider || 'claude') !== 'claude' || c.shepherd === false) return;
  if (agent.status === 'stopped' || agent.host_status === 'offline') return;
  if (waiting[agent.id]) return; // the monitor's own "needs you" has it
  const host = agent.host_id ? getHost(agent.host_id) : null;
  const t = await turnState(agent, host).catch(() => null);
  if (!t) return;
  if (t.pending) { clearFlag(agent.id); return; } // working again: any flag is stale
  if (t.turnWasPing) return; // a keep-alive reply says nothing new
  if (Date.now() - t.endedAt < IDLE_MIN * 60 * 1000) return;
  const key = `${t.turnTs || ''}|${t.endedAt}`;
  const prev = row(agent.id);
  if (prev && prev.reviewed_key === key) return;
  if (prev && prev.flag && prev.reviewed_key !== key) clearFlag(agent.id); // moved on since the flag
  await reviewAgent(agent, host, key);
}

export async function tick() {
  if (running || getSetting('shepherd') === 'off') return;
  running = true;
  try {
    ensureTable();
    const waiting = getAllWaiting();
    const queue = getAgents().slice();
    const work = async () => {
      while (queue.length) {
        const a = queue.shift();
        try { await considerAgent(a, waiting); } catch (err) { console.error(`shepherd: ${a.name}:`, err.message); }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, work));
  } finally {
    running = false;
  }
}

// --- Is a "waiting" agent actually waiting on anything? -----------------------------
// The review's waiting_on_job is the model's reading of the agent's last real turn
// ("the gate is running, I'll check back"). It stuck for days: keep-alive pings are
// skipped by the review, and an agent answering each ping by re-checking a job that
// reports "nothing new" looks busy forever. em-sim-main sat in "Waiting on a job" from
// 12-08 to 12-13 with nothing running (Dave, 2026-12-13). So the column needs evidence,
// re-probed every tick:
//   - a Bash-tool process still running under the agent's pane (background jobs,
//     Monitor, `sleep N; ssh sherlock …` timers): Claude runs every Bash call as
//     `bash -c source …/shell-snapshots/snapshot-… && eval '<cmd>'`, so that marker
//     separates them from MCP servers and the harness itself;
//   - a background subagent whose transcript was written in the last 10 minutes;
//   - for waiting_on_other_agent, also an open maestro-task it submitted.
// `ps -axo` rather than /proc so the mac mini works too; python 3.6, no f-strings.
const LIVE_PY = `
import sys,subprocess,os,time,glob,json
pane=sys.argv[1] if len(sys.argv)>1 else ''
f=sys.argv[2] if len(sys.argv)>2 else ''
jobs=[]
if pane.isdigit():
    out=subprocess.check_output(['ps','-axo','pid=,ppid=,command=']).decode('utf8','replace')
    kids={};args={}
    for line in out.splitlines():
        p=line.split(None,2)
        if len(p)<2 or not p[0].isdigit() or not p[1].isdigit(): continue
        args[int(p[0])]=p[2] if len(p)>2 else ''
        kids.setdefault(int(p[1]),[]).append(int(p[0]))
    stack=[int(pane)]
    while stack:
        q=stack.pop()
        for c in kids.get(q,[]):
            a=args.get(c,'')
            if 'shell-snapshots/snapshot-' in a:
                i=a.find("eval '")
                cmd=a[i+6:] if i>=0 else a
                j=cmd.find("' \\\\< /dev/null")
                if j>=0: cmd=cmd[:j]
                q=chr(39)+chr(34)+chr(39)+chr(34)+chr(39)
                cmd=cmd.replace(q,chr(39))
                jobs.append(' '.join(cmd.split())[:160])
                continue
            stack.append(c)
sub=None
if f.endswith('.jsonl'):
    ms=[os.path.getmtime(x) for x in glob.glob(f[:-6]+'/subagents/*.jsonl')]
    if ms: sub=int(time.time()-max(ms))
print(json.dumps({'jobs':jobs,'subagentAgo':sub}))
`;
const WAITING = new Set(['waiting_on_job', 'waiting_on_other_agent']);
const LIVE_FRESH_MS = 20 * 60 * 1000;
const SUBAGENT_ACTIVE_S = 600;

async function probeLive(agent, host) {
  if ((host && host.os === 'windows') || !agent.screen_session) return null;
  const file = await resolveTranscriptFile(agent, host).catch(() => null);
  const { stdout } = await execOnHost(host,
    `pane=$(tmux list-panes -t ${shellQuote(`=${agent.screen_session}:`)} -F '#{pane_pid}' 2>/dev/null | head -1); ` +
    `python3 -c ${shellQuote(LIVE_PY)} "$pane" ${shellQuote(file || '')}`, { timeout: 15000 });
  return JSON.parse(String(stdout).trim().split('\n').pop());
}

async function refreshLive(agent, host) {
  const r = row(agent.id);
  if (!r || !WAITING.has(r.status)) return;
  const live = await probeLive(agent, host);
  if (!live) return;
  const json = JSON.stringify(live);
  getDb().prepare('UPDATE shepherd SET live = ?, live_at = ? WHERE agent_id = ?').run(json, new Date().toISOString(), agent.id);
  if (json !== r.live) emit(agent.id);
}

function openOutbox() {
  try {
    return new Set(getDb().prepare(`SELECT DISTINCT requester_agent_id AS id FROM agent_tasks
      WHERE state IN ('queued','delivered','acknowledged')`).all().map((x) => x.id));
  } catch { return new Set(); }
}

/** true / false for a waiting_* review, null for any other status. */
function waitingVerified(r, outbox) {
  if (!WAITING.has(r.status)) return null;
  if (r.status === 'waiting_on_other_agent' && outbox.has(r.agent_id)) return true;
  if (!r.live || !r.live_at || Date.now() - Date.parse(r.live_at) > LIVE_FRESH_MS) return false;
  let live; try { live = JSON.parse(r.live); } catch { return false; }
  return (live.jobs && live.jobs.length > 0) || (live.subagentAgo != null && live.subagentAgo < SUBAGENT_ACTIVE_S);
}

/** agentId -> review row, for every agent reviewed. */
export function allReviews() {
  ensureTable();
  const out = {};
  const outbox = openOutbox();
  for (const r of getDb().prepare('SELECT * FROM shepherd').all()) {
    out[r.agent_id] = { ...r, waiting_verified: waitingVerified(r, outbox) };
  }
  return out;
}

export function dismiss(agentId) {
  const r = row(agentId);
  if (!r) return false;
  getDb().prepare('UPDATE shepherd SET flag = 0, flagged_since = NULL, dismissed_key = reviewed_key WHERE agent_id = ?').run(agentId);
  emit(agentId);
  return true;
}

// Every fleet digest is kept (newest 30), so one read before acting on it can be read
// again afterwards, from any device.
const DIGEST_KEEP = 30;
function ensureDigests() {
  getDb().exec(`CREATE TABLE IF NOT EXISTS shepherd_digests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    text TEXT NOT NULL,
    cost REAL DEFAULT 0
  )`);
}
export function listDigests() {
  ensureDigests();
  return getDb().prepare('SELECT id, at, text FROM shepherd_digests ORDER BY id DESC LIMIT ?').all(DIGEST_KEEP);
}
function saveDigest(d) {
  ensureDigests();
  const { lastInsertRowid } = getDb().prepare('INSERT INTO shepherd_digests (at, text, cost) VALUES (?, ?, ?)').run(d.at, d.text, d.cost || 0);
  getDb().prepare('DELETE FROM shepherd_digests WHERE id <= ?').run(Number(lastInsertRowid) - DIGEST_KEEP);
  return { id: Number(lastInsertRowid), ...d };
}

const DIGEST_SYSTEM = `You write Dave a short status digest of his AI agent fleet from one-line reviews of each agent. Plain, direct sentences; no headings beyond the two below; no filler.

Format (markdown):
**Needs you** — bullet per flagged agent: name, what to do. If none, say so in one line.
**What's been happening** — 4-8 bullets grouping related agents (by project or theme), what moved forward, what is stuck. Skip agents with nothing notable.`;

export async function digest() {
  ensureTable();
  const reviews = allReviews();
  const byId = new Map(getAgents().map((a) => [a.id, a]));
  const lines = Object.values(reviews)
    .filter((r) => byId.has(r.agent_id))
    .sort((a, b) => String(b.reviewed_at).localeCompare(String(a.reviewed_at)))
    .slice(0, 120)
    .map((r) => `- ${byId.get(r.agent_id).name} [${r.status}${r.flag ? ', FLAGGED' : ''}; reviewed ${String(r.reviewed_at).slice(0, 16)}]: ${r.summary}${r.todo ? ` TODO for Dave: ${r.todo}` : ''}`);
  if (!lines.length) return { text: 'No agent has been reviewed yet.', cost: 0, at: new Date().toISOString() };
  const { out, cost, truncated } = await ask(DIGEST_SYSTEM, lines.join('\n'), 8000);
  if (!out.trim()) throw new Error('the model returned no text; try again');
  return saveDigest({ text: out.trim() + (truncated ? '\n\n*(cut off at the length limit)*' : ''), cost, at: new Date().toISOString() });
}

// --- "Now" lines for the board: what a WORKING agent is doing this minute -----------
// Free (no model): the newest action in its transcript, i.e. its last tool call
// ("Bash: npm test") or the first line of its last text. The shepherd only reads
// agents whose turn ended, so without this a Working card shows a stale summary.
const NOW_PY = `
import json,sys
last=None
for l in sys.stdin:
    try: r=json.loads(l)
    except Exception: continue
    if r.get('type')!='assistant' or r.get('isSidechain'): continue
    c=(r.get('message') or {}).get('content')
    if not isinstance(c,list): continue
    for b in c:
        if not isinstance(b,dict): continue
        k=b.get('type')
        if k=='tool_use':
            inp=b.get('input') or {}
            hint=inp.get('description') or inp.get('command') or inp.get('file_path') or inp.get('pattern') or inp.get('prompt') or ''
            hint=' '.join(str(hint).split())
            last={'kind':'tool','text':('%s: %s' % (b.get('name'), hint))[:200].rstrip(': '),'ts':r.get('timestamp','')}
        elif k=='text' and b.get('text','').strip():
            line=[x for x in b['text'].strip().split('\\n') if x.strip()][0]
            last={'kind':'text','text':line.strip()[:200],'ts':r.get('timestamp','')}
print(json.dumps(last))
`;
const nowCache = new Map(); // agentId -> { at, value }
const NOW_TTL_MS = 12 * 1000;

export async function nowLines(ids) {
  const byId = new Map(getAgents().map((a) => [a.id, a]));
  const out = {};
  await Promise.all(ids.slice(0, 40).map(async (id) => {
    const agent = byId.get(id);
    if (!agent || ((agent.config || {}).provider || 'claude') !== 'claude') return;
    const hit = nowCache.get(id);
    if (hit && Date.now() - hit.at < NOW_TTL_MS) { if (hit.value) out[id] = hit.value; return; }
    let value = null;
    try {
      const host = agent.host_id ? getHost(agent.host_id) : null;
      const file = await resolveTranscriptFile(agent, host).catch(() => null);
      if (file) {
        const { stdout } = await execOnHost(host, `tail -n 200 ${shellQuote(file)} | python3 -c ${shellQuote(NOW_PY)}`, { timeout: 10000 });
        value = JSON.parse(String(stdout).trim() || 'null');
      }
    } catch { value = hit ? hit.value : null; }
    nowCache.set(id, { at: Date.now(), value });
    if (value) out[id] = value;
  }));
  return out;
}

// --- Card stats for the board: context size and spend over the last 24 h ----------
// Context = the newest main-thread reply's prompt (input + cache read + cache write):
// what the next turn re-sends. Marc Nuri found it the best "where to look next" signal.
const CTX_PY = `
import json,sys
last=None
for l in sys.stdin:
    if '"usage"' not in l: continue
    try: r=json.loads(l)
    except Exception: continue
    if r.get('type')!='assistant' or r.get('isSidechain'): continue
    m=r.get('message') or {}
    u=m.get('usage')
    if not u or m.get('model')=='<synthetic>': continue
    last={'ctx':(u.get('input_tokens') or 0)+(u.get('cache_read_input_tokens') or 0)+(u.get('cache_creation_input_tokens') or 0),'model':m.get('model'),'ts':r.get('timestamp','')}
print(json.dumps(last))
`;
const ctxCache = new Map(); // agentId -> { at, value }
const CTX_TTL_MS = 60 * 1000;

async function pool(items, n, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

export async function cardStats(ids) {
  const byId = new Map(getAgents().map((a) => [a.id, a]));
  const out = {};
  await pool(ids.slice(0, 150), 8, async (id) => {
    const agent = byId.get(id);
    if (!agent || ((agent.config || {}).provider || 'claude') !== 'claude') return;
    const host = agent.host_id ? getHost(agent.host_id) : null;
    const hit = ctxCache.get(id);
    let ctx = hit ? hit.value : null;
    if (!hit || Date.now() - hit.at >= CTX_TTL_MS) {
      try {
        const file = await resolveTranscriptFile(agent, host).catch(() => null);
        if (file) {
          const { stdout } = await execOnHost(host, `tail -n 400 ${shellQuote(file)} | python3 -c ${shellQuote(CTX_PY)}`, { timeout: 10000 });
          ctx = JSON.parse(String(stdout).trim() || 'null');
        }
      } catch { /* keep the last value */ }
      ctxCache.set(id, { at: Date.now(), value: ctx });
    }
    const spend = await spendLast24h(agent, host).catch(() => null);
    if (ctx || spend) out[id] = { ...(ctx || {}), ...(spend ? { usd24: spend.usd, unpriced24: spend.unpricedTokens } : {}) };
  });
  return out;
}

export function startShepherd() {
  ensureTable();
  setTimeout(() => tick().catch(() => {}), 90 * 1000);
  setInterval(() => tick().catch((err) => console.error('shepherd', err.message)), TICK_MS);
}
