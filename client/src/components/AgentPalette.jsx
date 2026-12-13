import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../context/AppContext';
import { hasChatView, iconProvider } from '../lib/providerCaps';
import ProviderIcon from './ProviderIcon';
import { sinceLabel } from '../lib/agentState';

/**
 * Cmd+K (Ctrl+K elsewhere): jump to any agent by typing part of its name.
 *
 * Like Spotlight for the fleet: type a few letters, Enter opens the agent's chat
 * (terminal for providers without one); Shift+Enter opens the terminal. With nothing
 * typed it lists the agents opened most recently. Matches name, tmux session,
 * project and host, best match first, then whoever needs Dave, then recent activity.
 *
 * Ctrl+K inside a terminal is left to the terminal (it deletes to end of line in a
 * shell and in Claude's composer); Cmd+K works everywhere.
 */

const RECENT_KEY = 'paletteRecent';
const tsOf = (v) => (v ? new Date(String(v).replace(' ', 'T') + (String(v).includes('Z') || String(v).includes('+') ? '' : 'Z')).getTime() || 0 : 0);

function readRecent() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]').filter(Number.isInteger); } catch { return []; }
}
function pushRecent(id) {
  const r = [id, ...readRecent().filter((x) => x !== id)].slice(0, 12);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(r)); } catch { /* private mode */ }
}

// Higher is better; null = no match. Exact > prefix > word start > substring > letters in order.
function score(q, text) {
  if (!text) return null;
  const t = text.toLowerCase();
  if (t === q) return 1000;
  if (t.startsWith(q)) return 800 - t.length;
  const words = t.split(/[^a-z0-9]+/);
  if (words.some((w) => w.startsWith(q))) return 600 - t.length;
  const i = t.indexOf(q);
  if (i >= 0) return 400 - i;
  // initials of the words: "lpi" -> lab-purchasing-inventory
  const initials = words.filter(Boolean).map((w) => w[0]).join('');
  if (q.length > 1 && initials.startsWith(q)) return 500 - initials.length;
  // initials / subsequence: "lpi" -> lab-purchasing-inventory
  let j = 0; let gaps = 0; let last = -1;
  for (let k = 0; k < t.length && j < q.length; k++) {
    if (t[k] === q[j]) { if (last >= 0 && k > last + 1) gaps++; last = k; j++; }
  }
  return j === q.length ? 200 - gaps * 10 - t.length / 10 : null;
}

function AgentPalette() {
  const { agents, agentStates, agentWaiting, openAgentView, startAgent } = useApp();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [err, setErr] = useState(null);
  const inputRef = useRef(null);
  const listRef = useRef(null);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key.toLowerCase() !== 'k' || e.altKey || e.shiftKey) return;
      if (!(e.metaKey || e.ctrlKey)) return;
      const el = document.activeElement;
      if (e.ctrlKey && !e.metaKey && el && el.closest && el.closest('.xterm')) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen((o) => !o);
    };
    // Phones have no hotkeys: the header's search button (and the agent view's) sends this.
    const onOpen = () => setOpen(true);
    window.addEventListener('keydown', onKey, true); // capture: before xterm or a textarea sees it
    window.addEventListener('maestro:palette', onOpen);
    return () => { window.removeEventListener('keydown', onKey, true); window.removeEventListener('maestro:palette', onOpen); };
  }, []);

  useEffect(() => {
    if (open) { setQ(''); setSel(0); setErr(null); setTimeout(() => inputRef.current && inputRef.current.focus(), 0); }
  }, [open]);

  const results = useMemo(() => {
    if (!open) return [];
    const list = agents || [];
    const query = q.trim().toLowerCase();
    const lastAct = (a) => Math.max(tsOf(a.last_seen_at), tsOf(a.last_user_at));
    if (!query) {
      const byId = new Map(list.map((a) => [a.id, a]));
      const recent = readRecent().map((id) => byId.get(id)).filter(Boolean);
      const seen = new Set(recent.map((a) => a.id));
      const rest = list.filter((a) => !seen.has(a.id) && a.status !== 'stopped')
        .sort((x, y) => (agentWaiting && agentWaiting[y.id] ? 1 : 0) - (agentWaiting && agentWaiting[x.id] ? 1 : 0) || lastAct(y) - lastAct(x));
      return [...recent, ...rest].slice(0, 12);
    }
    const terms = query.split(/\s+/);
    const scored = [];
    for (const a of list) {
      const fields = [[a.name, 1], [a.screen_session, 0.9], [a.project_name, 0.6], [a.host_name, 0.5]];
      let total = 0;
      let ok = true;
      for (const term of terms) {
        let best = null;
        for (const [f, w] of fields) {
          const s = score(term, f);
          if (s != null && (best == null || s * w > best)) best = s * w;
        }
        if (best == null) { ok = false; break; }
        total += best;
      }
      if (!ok) continue;
      if (agentWaiting && agentWaiting[a.id]) total += 30;
      if (a.status === 'stopped') total -= 50;
      scored.push([total, lastAct(a), a]);
    }
    scored.sort((x, y) => y[0] - x[0] || y[1] - x[1]);
    return scored.slice(0, 12).map((x) => x[2]);
  }, [open, q, agents, agentWaiting]);

  useEffect(() => { setSel(0); }, [q]);
  useEffect(() => {
    const el = listRef.current && listRef.current.children[sel];
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  if (!open) return null;

  const choose = async (a, terminal) => {
    if (!a) return;
    const provider = (a.config && a.config.provider) || 'claude';
    const mode = terminal || !hasChatView(provider) ? 'terminal' : 'chat';
    pushRecent(a.id);
    if (a.status === 'stopped') {
      try { await startAgent(a.id); } catch (e) { setErr(`${a.name}: ${e.message}`); return; }
    }
    setOpen(false);
    openAgentView(a, mode);
  };

  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown' || (e.key === 'n' && e.ctrlKey)) { e.preventDefault(); setSel((s) => Math.min(s + 1, results.length - 1)); }
    else if (e.key === 'ArrowUp' || (e.key === 'p' && e.ctrlKey)) { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(results[sel], e.shiftKey); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); }
  };

  const dot = (a) => {
    if (agentWaiting && agentWaiting[a.id]) return ['bg-amber-400', 'needs you'];
    if (a.status === 'stopped') return ['bg-gray-600', 'stopped'];
    const live = agentStates && agentStates[a.id];
    if (live === 'busy' || a.status === 'running') return ['bg-blue-400', 'working'];
    return ['bg-emerald-500', 'idle'];
  };

  return (
    <div
      className="fixed inset-0 z-[60] bg-black/50 flex items-start justify-center pt-[12dvh] px-3"
      onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}
    >
      <div role="dialog" aria-modal="true" aria-label="Open an agent" className="w-full max-w-xl rounded-lg bg-gray-900 border border-gray-700 shadow-2xl overflow-hidden">
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Open an agent…"
          aria-label="Agent name"
          aria-activedescendant={results[sel] ? `pal-${results[sel].id}` : undefined}
          className="w-full bg-transparent px-4 py-3 text-base text-gray-100 placeholder-gray-500 border-b border-gray-800 focus:outline-none"
        />
        <ul ref={listRef} role="listbox" className="max-h-[50dvh] overflow-y-auto py-1">
          {results.length === 0 && <li className="px-4 py-3 text-sm text-gray-500">No agent matches “{q}”.</li>}
          {results.map((a, i) => {
            const [tone, label] = dot(a);
            const last = Math.max(tsOf(a.last_seen_at), tsOf(a.last_user_at));
            return (
              <li
                key={a.id}
                id={`pal-${a.id}`}
                role="option"
                aria-selected={i === sel}
                onMouseMove={() => setSel(i)}
                onMouseDown={(e) => { e.preventDefault(); choose(a, e.shiftKey); }}
                className={`flex items-center gap-2.5 px-4 py-2 cursor-pointer ${i === sel ? 'bg-gray-800' : ''}`}
              >
                <span className={`w-2 h-2 rounded-full flex-shrink-0 ${tone}`} title={label} />
                <ProviderIcon provider={iconProvider(a.config)} className="w-3.5 h-3.5 flex-shrink-0" />
                <span className="text-sm text-gray-100 truncate">{a.name}</span>
                {a.project_name && a.project_name !== a.name && (
                  <span className="inline-flex items-center gap-1 text-xs text-gray-500 truncate">
                    <span className="w-2 h-2 rounded-sm flex-shrink-0" style={{ background: a.project_color || '#6b7280' }} />
                    {a.project_name}
                  </span>
                )}
                <span className="ml-auto flex-shrink-0 text-[11px] text-gray-500 tabular-nums">
                  {a.host_name || 'oracle'}{a.status === 'stopped' ? ' · stopped' : last ? ` · ${String(sinceLabel(new Date(last).toISOString()) || '')}` : ''}
                </span>
              </li>
            );
          })}
        </ul>
        <div className={`${err ? "flex" : "hidden md:flex"} px-4 py-1.5 border-t border-gray-800 text-[11px] text-gray-500 gap-3`}>
          {err ? <span className="text-red-400">{err}</span> : (
            <>
              <span>↵ open</span><span>⇧↵ terminal</span><span>↑↓ move</span><span>esc close</span>
              <span className="ml-auto">a stopped agent is started first</span>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default AgentPalette;
