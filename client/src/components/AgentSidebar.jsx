import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../context/AppContext';
import { hasChatView, iconProvider } from '../lib/providerCaps';
import { isUnresponsive, sinceLabel } from '../lib/agentState';
import ProviderIcon from './ProviderIcon';

/**
 * The agent list beside an open conversation on a wide touch screen (an unfolded
 * foldable in landscape, a tablet). Tapping a row swaps the conversation, so going
 * through the agents that need Dave never passes through the dashboard.
 *
 * Deliberately not the dashboard squeezed to 300px: names, one state line, nothing else.
 */
export const SIDEBAR_WIDTH = 288;
const RECENT = 40;
const RESORT_MS = 30 * 1000;
const tsOf = (v) => {
  if (!v) return 0;
  if (typeof v === 'number') return v;
  const t = new Date(typeof v === 'string' && !/[TZ]/.test(v) ? `${v.replace(' ', 'T')}Z` : v).getTime();
  return Number.isNaN(t) ? 0 : t;
};
const lastAct = (a) => Math.max(tsOf(a.last_seen_at), tsOf(a.last_user_at));

export default function AgentSidebar({ currentId, onClose }) {
  const { agents, agentStates, agentWaiting, shepherd, openAgentView } = useApp();
  // Order is a snapshot, retaken every 30 s and not right after a touch: live sorting
  // moves rows under the finger (same rule as the dashboard).
  const [tick, setTick] = useState(0);
  const touchedAt = useRef(0);
  useEffect(() => {
    const t = setInterval(() => { if (Date.now() - touchedAt.current > 4000) setTick((n) => n + 1); }, RESORT_MS);
    return () => clearInterval(t);
  }, []);
  const ids = agents.map((a) => a.id).join(',');
  const rank = useMemo(() => new Map(agents.slice().sort((a, b) => lastAct(b) - lastAct(a)).map((a, i) => [a.id, i])),
    [ids, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const ordered = agents.slice().sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));

  const flagOf = (a) => { const r = shepherd && shepherd[a.id]; return r && r.flag && a.status !== 'stopped' ? r : null; };
  // Longest waiting first, as on the board.
  const since = (a) => tsOf((agentWaiting && agentWaiting[a.id]) || (flagOf(a) || {}).flagged_since);
  const needs = ordered.filter((a) => !isUnresponsive(a) && ((agentWaiting && agentWaiting[a.id]) || flagOf(a)))
    .sort((a, b) => since(a) - since(b) || a.id - b.id);
  const isBusy = (a) => (agentStates[a.id] ? agentStates[a.id] === 'busy' : ['running', 'busy'].includes(a.status));
  const rest = ordered.filter((a) => !needs.includes(a) && a.status !== 'stopped' && !isUnresponsive(a));
  const working = rest.filter(isBusy);
  const recent = rest.filter((a) => !isBusy(a)).slice(0, RECENT);

  const row = (a) => {
    const current = String(a.id) === String(currentId);
    const review = flagOf(a);
    const waiting = agentWaiting && agentWaiting[a.id];
    const line = waiting ? 'Stopped on a question' : review ? (review.todo || review.reason || 'Needs a look')
      : isBusy(a) ? `working${a.project_name ? ` · ${a.project_name}` : ''}`
        : [String(sinceLabel(new Date(lastAct(a) || Date.now()).toISOString()) || ''), a.project_name].filter(Boolean).join(' · ');
    return (
      <button
        key={a.id}
        type="button"
        disabled={!a.screen_session}
        aria-current={current ? 'true' : undefined}
        onClick={() => openAgentView(a, hasChatView((a.config && a.config.provider) || 'claude') ? 'chat' : 'terminal')}
        className={`w-full min-h-[52px] px-3 py-1.5 text-left ${current ? 'bg-primary-600/30' : 'active:bg-gray-700'}`}
      >
        <span className="flex items-center gap-1.5 min-w-0 text-sm text-gray-100">
          <ProviderIcon provider={iconProvider(a.config)} className="w-3.5 h-3.5 flex-shrink-0" />
          <span className="truncate">{a.name}</span>
        </span>
        <span className={`block truncate text-xs ${waiting || review ? 'text-amber-300/90' : isBusy(a) ? 'text-blue-300' : 'text-gray-400'}`}>{line}</span>
      </button>
    );
  };
  const group = (title, tone, list) => list.length > 0 && (
    <section aria-label={title}>
      <h2 className={`sticky top-0 bg-gray-800 px-3 py-1 text-xs font-medium ${tone}`}>{title} <span className="text-gray-500 tabular-nums">{list.length}</span></h2>
      {list.map(row)}
    </section>
  );

  return (
    <nav
      aria-label="Agents"
      onPointerDown={() => { touchedAt.current = Date.now(); }}
      className="fixed left-0 bottom-0 z-50 flex flex-col bg-gray-800 border-r border-gray-700"
      style={{ top: 'var(--top-guard)', width: SIDEBAR_WIDTH }}
    >
      <div className="flex-shrink-0 h-14 pl-1 pr-2 flex items-center border-b border-gray-700">
        <button type="button" onClick={onClose} className="h-11 px-2 flex items-center gap-1 rounded text-sm text-gray-200 active:bg-gray-700">
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
          Dashboard
        </button>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pb-2">
        {group('Needs you', 'text-amber-400', needs)}
        {group('Working', 'text-blue-400', working)}
        {group('Recent', 'text-green-400', recent)}
      </div>
    </nav>
  );
}
