import React, { useEffect, useState } from 'react';
import { useApp } from '../context/AppContext';
import { hasChatView, iconProvider } from '../lib/providerCaps';
import ProviderIcon from './ProviderIcon';
import { sinceLabel } from '../lib/agentState';
import { parseActivePrompt } from './ChatView';
import useMediaQuery, { useCompactLayout, SPLIT_QUERY } from '../hooks/useMediaQuery';

/**
 * Board: every agent as a card, in columns by what it needs from Dave.
 *
 * Columns are ATTENTION states, not workflow phases, and nothing is dragged: a card's
 * column is derived from what Maestro already observes (live busy/idle, the prompt
 * widget, the shepherd's read of an idle agent). Prior art that moved cards by hand
 * went stale within days at fleet scale (see docs/board-view.md).
 *
 *   Needs you     stopped on a prompt, or the shepherd flagged it
 *   Working       mid-turn now
 *   Waiting       idle but waiting on a job or another agent it set up itself
 *   Finished      idle; the last day's first, older ones folded
 *
 * Stopped and unresponsive agents are a count under the board, not a column: at 60+
 * they would bury the four that matter.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const tsOf = (v) => {
  if (!v) return 0;
  const s = typeof v === 'string' && !/[TZ]/.test(v) ? `${v.replace(' ', 'T')}Z` : v;
  const t = new Date(s).getTime();
  return Number.isNaN(t) ? 0 : t;
};

const COLUMNS = [
  { key: 'needs', title: 'Needs you', tone: 'text-amber-400', rail: 'border-amber-500/60', empty: 'Nothing is waiting on you.' },
  { key: 'working', title: 'Working', tone: 'text-blue-400', rail: 'border-blue-500/60', empty: 'No agent is mid-turn.' },
  { key: 'waiting', title: 'Waiting on a job or agent', tone: 'text-violet-400', rail: 'border-violet-500/60', empty: 'None.' },
  { key: 'finished', title: 'Finished', tone: 'text-green-400', rail: 'border-green-500/50', empty: 'Nothing finished in the last day.' },
];

/**
 * The live question on a Needs-you card, read from the pane with the chat's own parser
 * (it is not in the transcript until answered). A plain numbered select is answerable
 * from the card; tabbed forms, multi-selects and "type something" open the chat.
 */
function LiveQuestion({ agentId, onOpen }) {
  const { getAgentPane, answerAgentQuestion } = useApp();
  const [q, setQ] = useState(null);
  const [state, setState] = useState(null);
  useEffect(() => {
    let dead = false;
    let t;
    const poll = async () => {
      try {
        const p = parseActivePrompt(await getAgentPane(agentId));
        if (!dead) setQ(p);
      } catch { /* keep the last read */ }
      if (!dead) t = setTimeout(poll, 5000);
    };
    poll();
    return () => { dead = true; clearTimeout(t); };
  }, [agentId, getAgentPane]);
  if (!q) return <p className="text-xs text-amber-300">Stopped on a prompt.</p>;
  const simple = !q.tabs && !q.multi && q.options.every((o) => o.n != null && !o.kind);
  const answer = async (n) => {
    setState('…');
    try { await answerAgentQuestion(agentId, n); setState('Answered'); } catch (e) { setState(e.message || 'Failed'); }
  };
  return (
    <div className="space-y-1">
      {q.question && <p className="text-xs text-amber-200 leading-snug line-clamp-4" title={q.question}>{q.question}</p>}
      {simple ? (
        <div className="flex flex-col gap-1">
          {q.options.slice(0, 6).map((o) => (
            <button key={o.n} type="button" onClick={() => answer(o.n)} disabled={!!state}
              title={o.description || o.label}
              className="text-left px-2 py-1 text-xs rounded bg-amber-500/10 hover:bg-amber-500/25 border border-amber-500/30 text-amber-100 disabled:opacity-50">
              <span className="text-amber-400 tabular-nums mr-1">{o.n}.</span>{o.label}
            </button>
          ))}
          {state && <span className="text-[11px] text-gray-400">{state}</span>}
        </div>
      ) : (
        <button type="button" onClick={onOpen} className="text-xs text-amber-300 underline">Open to answer ({q.options.length} options)</button>
      )}
    </div>
  );
}

function Card({ agent, column, now, stats }) {
  const { openAgentView, sendAgentInput, shepherd, agentWaiting, dismissShepherdFlag, startAgent } = useApp();
  const [replying, setReplying] = useState(false);
  const compact = useCompactLayout();
  // Finger-sized on touch screens; the card itself opens the chat there.
  const btn = 'px-3 md:px-2 min-h-[36px] md:min-h-0 py-0.5 text-xs rounded bg-gray-700 hover:bg-gray-600 text-gray-200';
  const [text, setText] = useState('');
  const [sent, setSent] = useState(null);
  const [busy, setBusy] = useState(false);
  const review = shepherd && shepherd[agent.id];
  const promptAt = agentWaiting && agentWaiting[agent.id];
  const provider = agent.config?.provider || 'claude';
  const lastAct = Math.max(tsOf(agent.last_seen_at), tsOf(agent.last_user_at));
  // A review older than the agent's latest activity describes an earlier turn.
  const stale = review && tsOf(review.reviewed_at) + 60 * 1000 < lastAct;

  let when = null;
  if (column === 'needs') {
    const since = promptAt || (review && review.flagged_since);
    when = since ? `waiting ${String(sinceLabel(since) || '').replace(' ago', '')}` : 'waiting';
  } else if (column === 'working') {
    when = 'working now';
  } else if (lastAct) {
    when = sinceLabel(new Date(lastAct).toISOString());
  }

  const openFull = () => {
    if (agent.screen_session) openAgentView(agent, hasChatView(provider) ? 'chat' : 'terminal');
  };

  const send = async (e) => {
    e.preventDefault();
    const t = text.trim();
    if (!t) return;
    setBusy(true);
    try {
      await sendAgentInput(agent.id, t);
      setText('');
      setReplying(false);
      setSent('Sent');
    } catch (err) {
      setSent(err.message || 'Not sent');
    } finally {
      setBusy(false);
      setTimeout(() => setSent(null), 4000);
    }
  };

  return (
    <div
      // The whole card opens the agent (on desktop, over the board; Esc comes back).
      // Its own buttons and the reply box keep their clicks.
      onClick={(e) => { if (!e.target.closest('button, textarea, form, a')) openFull(); }}
      className={`rounded-md bg-gray-800/80 hover:bg-gray-800 border border-gray-700/70 border-l-2 ${COLUMNS.find((c) => c.key === column).rail} p-2 md:p-2.5 space-y-1 md:space-y-1.5 cursor-pointer`}
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <ProviderIcon provider={iconProvider(agent.config)} className="w-3.5 h-3.5 flex-shrink-0" />
        <button
          type="button"
          onClick={openFull}
          className="flex-shrink-0 max-w-[65%] md:flex-shrink md:max-w-none font-medium text-sm text-gray-100 truncate hover:text-white hover:underline text-left"
          title="Open"
        >
          {agent.name}
        </button>
        {compact && <span className="truncate min-w-0 text-[11px] text-gray-500">{[agent.project_name, agent.host_name || 'oracle'].filter(Boolean).join(' · ')}</span>}
        {column === 'working' && <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse flex-shrink-0" aria-hidden="true" />}
        <span className="ml-auto text-[11px] text-gray-500 whitespace-nowrap tabular-nums">{when}</span>
      </div>
      <div className="hidden md:flex items-center gap-1.5 text-[11px] text-gray-500 min-w-0">
        {agent.project_name && (
          <span className="inline-flex items-center gap-1 truncate">
            <span className="w-2 h-2 rounded-sm flex-shrink-0" style={{ background: agent.project_color || '#6b7280' }} />
            <span className="truncate">{agent.project_name}</span>
          </span>
        )}
        <span className="truncate">{agent.host_name || 'oracle'}</span>
      </div>

      {column === 'needs' && promptAt && <LiveQuestion agentId={agent.id} onOpen={openFull} />}
      {column === 'needs' && !promptAt && review && review.todo && (
        <p className="text-xs text-amber-300">{review.todo}</p>
      )}
      {column === 'working' && now && now.text && now.text.trim() !== '.' && (
        <p className="text-xs leading-snug text-blue-200 line-clamp-2" title={now.text}>
          <span className="text-blue-400/80">{now.kind === 'tool' ? 'Running ' : 'Saying '}</span>{now.text.replace(/\*\*|`/g, '')}
          {now.ts && <span className="text-gray-500"> · {String(sinceLabel(now.ts) || '')}</span>}
        </p>
      )}
      {column === 'waiting' && liveJob(review) && (
        <p className="text-xs leading-snug text-violet-200 line-clamp-2" title={liveJob(review)}>
          <span className="text-violet-400/80">Running </span>{liveJob(review)}
        </p>
      )}
      {column !== 'waiting' && review && review.waiting_verified === false && (
        <p className="text-[11px] text-gray-500">Said it was waiting, but nothing of its own is running</p>
      )}
      {review && review.summary && (
        <p className={`text-xs leading-snug ${compact && stale ? 'line-clamp-1' : column === 'working' || compact ? 'line-clamp-2' : 'line-clamp-3'} ${stale ? 'text-gray-500' : 'text-gray-300'}`} title={review.summary}>
          {stale && <span className="text-gray-600">Earlier: </span>}
          {review.summary}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-1 pt-0.5">
        {agent.status === 'stopped' ? (
          <button type="button" onClick={() => startAgent(agent.id)} className={btn}>Start</button>
        ) : (
          <>
            {hasChatView(provider) && !compact && (
              <button type="button" onClick={() => openAgentView(agent, 'chat')} className={btn}>Chat</button>
            )}
            <button type="button" onClick={() => openAgentView(agent, 'terminal')} className={btn}>Terminal</button>
            {!promptAt && column !== 'working' && (
              <button type="button" onClick={() => setReplying((r) => !r)} aria-expanded={replying} className={btn}>Reply</button>
            )}
          </>
        )}
        {column === 'needs' && !promptAt && review && review.flag ? (
          <button type="button" onClick={() => dismissShepherdFlag(agent.id)} title="Not needed: clear this flag" className="px-3 md:px-1.5 min-h-[36px] md:min-h-0 md:ml-auto py-0.5 text-xs rounded text-gray-400 hover:text-gray-200">Dismiss</button>
        ) : null}
        {sent && <span className="ml-auto text-[11px] text-gray-400">{sent}</span>}
        {!sent && stats && <CardStats stats={stats} />}
      </div>

      {replying && (
        <form onSubmit={send} className="flex gap-1">
          <textarea
            autoFocus
            rows={2}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(e); if (e.key === 'Escape') setReplying(false); }}
            placeholder={`Message ${agent.name}`}
            className="flex-1 min-w-0 rounded bg-gray-900 border border-gray-700 px-2 py-1 text-base md:text-xs text-gray-100 focus:outline-none focus:border-primary-500"
          />
          <button type="submit" disabled={busy || !text.trim()} className="self-end px-2 py-1 text-xs rounded bg-primary-600 hover:bg-primary-700 disabled:opacity-40 text-white">Send</button>
        </form>
      )}
    </div>
  );
}

// Context size and the last 24 h of spend, bottom right of a card. The bar is full at
// 400k; amber past 150k (where agents are told to write STATUS.md and clear), red past 400k.
const CTX_FULL = 400000;
function fmtTokens(n) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`;
}
function CardStats({ stats }) {
  const ctx = stats.ctx || 0;
  const tone = ctx > 400000 ? 'bg-red-400' : ctx > 150000 ? 'bg-amber-400' : 'bg-emerald-500';
  const usd = stats.usd24;
  const title = [
    ctx ? `Context ${ctx.toLocaleString()} tokens${stats.model ? ` (${stats.model})` : ''}: every turn re-sends this. Agents clear at ~150k.` : null,
    usd != null ? `$${usd.toFixed(2)} in the last 24 h, this agent and its subagents${stats.unpriced24 ? ` (+${fmtTokens(stats.unpriced24)} tokens on an unpriced model)` : ''}. On a subscription this is the API-equivalent, not a bill.` : null,
  ].filter(Boolean).join('\n');
  return (
    <span className="ml-auto flex items-center gap-1.5 text-[11px] text-gray-500 tabular-nums whitespace-nowrap" title={title}>
      {ctx > 0 && (
        <>
          <span className="w-10 h-1.5 rounded-full bg-gray-700 overflow-hidden" aria-hidden="true">
            <span className={`block h-full ${tone}`} style={{ width: `${Math.min(100, Math.max(4, (ctx / CTX_FULL) * 100))}%` }} />
          </span>
          <span className={ctx > 400000 ? 'text-red-300' : ctx > 150000 ? 'text-amber-300' : ''}>{fmtTokens(ctx)}</span>
        </>
      )}
      {usd != null && usd > 0 && <span className="text-gray-400">${usd >= 10 ? Math.round(usd) : usd.toFixed(2)}</span>}
    </span>
  );
}

/**
 * @param agents   the agents to place (already filtered by search if any)
 * @param bucket   Dashboard's classifier: waiting | active | idle | stopped | unresponsive
 * @param liveStatus  realtime busy/idle, else DB status
 * @param waitingSince  ms timestamp the agent started needing Dave
 */
// The first job the shepherd's probe found running under a waiting agent.
function liveJob(review) {
  if (!review || !review.live) return '';
  try {
    const l = JSON.parse(review.live);
    if (l.jobs && l.jobs.length) return l.jobs[0] + (l.jobs.length > 1 ? ` (+${l.jobs.length - 1} more)` : '');
    if (l.subagentAgo != null) return 'a background subagent';
  } catch { /* ignore */ }
  return '';
}

function BoardView({ agents, bucket, liveStatus, waitingSince }) {
  const { shepherd } = useApp();
  const [showQuiet, setShowQuiet] = useState(false);
  const [showOff, setShowOff] = useState(false);
  const now = Date.now();
  const lastAct = (a) => Math.max(tsOf(a.last_seen_at), tsOf(a.last_user_at));
  const recentFirst = (x, y) => lastAct(y) - lastAct(x) || (x.name || '').localeCompare(y.name || '');

  const cols = { needs: [], working: [], waiting: [], finished: [] };
  const quiet = [];
  const off = [];
  for (const a of agents) {
    const b = bucket(a);
    const s = liveStatus(a);
    const st = shepherd && shepherd[a.id] && shepherd[a.id].status;
    if (b === 'waiting') cols.needs.push(a);
    else if (b === 'stopped' || b === 'unresponsive') off.push(a);
    else if (s === 'busy' || s === 'running') cols.working.push(a);
    // The review's word alone is not enough: the server checks that something of the
    // agent's own is still running (shepherd.js waitingVerified). An agent that only
    // re-checks a stale job on each keep-alive ping is not waiting, it is done.
    else if ((st === 'waiting_on_job' || st === 'waiting_on_other_agent') && shepherd[a.id].waiting_verified) cols.waiting.push(a);
    else if (now - lastAct(a) < DAY_MS) cols.finished.push(a);
    else quiet.push(a);
  }
  cols.needs.sort((x, y) => waitingSince(x) - waitingSince(y));
  cols.working.sort(recentFirst);
  cols.waiting.sort(recentFirst);
  cols.finished.sort(recentFirst);
  quiet.sort(recentFirst);
  off.sort(recentFirst);
  const unresponsive = off.filter((a) => bucket(a) === 'unresponsive').length;

  // What each working agent is doing this minute (server reads its transcript tail).
  const workingKey = cols.working.map((a) => a.id).sort((x, y) => x - y).join(',');
  const [nowLines, setNowLines] = useState({});
  useEffect(() => {
    if (!workingKey) { setNowLines({}); return undefined; }
    let dead = false;
    let t;
    const poll = async () => {
      try {
        const r = await fetch(`/api/shepherd/now?ids=${workingKey}`, { credentials: 'include' });
        if (r.ok && !dead) setNowLines((await r.json()).now || {});
      } catch { /* keep the last lines */ }
      if (!dead) t = setTimeout(poll, 15000);
    };
    poll();
    return () => { dead = true; clearTimeout(t); };
  }, [workingKey]);

  // Context size and 24 h spend for every card on the board (not the folded stopped ones).
  // The server caches context for a minute and spend for ten, so a 2-minute poll is cheap.
  const statsKey = [...cols.needs, ...cols.working, ...cols.waiting, ...cols.finished, ...(showQuiet ? quiet : [])]
    .map((a) => a.id).sort((x, y) => x - y).join(',');
  const [stats, setStats] = useState({});
  useEffect(() => {
    if (!statsKey) return undefined;
    let dead = false;
    let t;
    const poll = async () => {
      try {
        const r = await fetch(`/api/shepherd/stats?ids=${statsKey}`, { credentials: 'include' });
        if (r.ok && !dead) { const got = (await r.json()).stats || {}; setStats((old) => ({ ...old, ...got })); }
      } catch { /* keep the last numbers */ }
      if (!dead) t = setTimeout(poll, 120000);
    };
    poll();
    return () => { dead = true; clearTimeout(t); };
  }, [statsKey]);

  const compact = useCompactLayout();
  const split = useMediaQuery(SPLIT_QUERY);
  // Compact: an empty column is just space, so it goes. Wide touch screens get two
  // independent stacks (a grid would leave a hole beside the taller column).
  const shown = compact ? COLUMNS.filter((c) => cols[c.key].length || (c.key === 'finished' && quiet.length)) : COLUMNS;
  const stacks = split ? [shown.filter((c) => c.key === 'needs' || c.key === 'waiting'), shown.filter((c) => c.key === 'working' || c.key === 'finished')].filter((x) => x.length) : null;
  const column = (c) => (
          <section key={c.key} aria-label={c.title} className="min-w-0 rounded-lg bg-gray-900/40 border border-gray-800 flex flex-col xl:max-h-[calc(100dvh-300px)]">
            <h2 className="flex items-baseline gap-2 px-3 pt-2.5 pb-2 text-sm font-medium">
              <span className={c.tone}>{c.title}</span>
              <span className="text-gray-500 tabular-nums text-xs">{cols[c.key].length}</span>
            </h2>
            <div className="px-2 pb-2 space-y-2 xl:overflow-y-auto">
              {cols[c.key].length === 0 && <p className="px-1 pb-1 text-xs text-gray-600">{c.empty}</p>}
              {cols[c.key].map((a) => <Card key={a.id} agent={a} column={c.key} now={nowLines[a.id]} stats={stats[a.id]} />)}
              {c.key === 'finished' && quiet.length > 0 && (
                <>
                  <button type="button" onClick={() => setShowQuiet((v) => !v)} aria-expanded={showQuiet} className="w-full text-left px-1 py-1 text-xs text-gray-500 hover:text-gray-300">
                    {showQuiet ? 'Hide' : 'Show'} {quiet.length} quiet for over a day
                  </button>
                  {showQuiet && quiet.map((a) => <Card key={a.id} agent={a} column="finished" stats={stats[a.id]} />)}
                </>
              )}
            </div>
          </section>
  );

  return (
    <div>
      {stacks ? (
        <div className="flex gap-2 items-start">
          {stacks.map((x) => <div key={x[0].key} className="flex-1 min-w-0 space-y-2">{x.map(column)}</div>)}
        </div>
      ) : (
        <div className="grid gap-2 md:gap-4 md:grid-cols-2 xl:grid-cols-4 items-start">{shown.map(column)}</div>
      )}
      {off.length > 0 && (
        <div className="mt-4">
          <button type="button" onClick={() => setShowOff((v) => !v)} aria-expanded={showOff} className="text-xs text-gray-500 hover:text-gray-300">
            {showOff ? 'Hide' : 'Show'} {off.length - unresponsive} stopped{unresponsive ? ` and ${unresponsive} on hosts not answering` : ''}
          </button>
          {showOff && (
            <div className="mt-2 grid gap-2 md:grid-cols-2 xl:grid-cols-4">
              {off.map((a) => <Card key={a.id} agent={a} column="finished" />)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default BoardView;
