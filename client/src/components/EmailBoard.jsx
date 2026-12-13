import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useApp } from '../context/AppContext';

/**
 * Email triage board (services/emailTriage.js). The triage agent turns each new
 * thread into a card; Dave decides with one click; the agent carries it out in Gmail.
 * Drafts only: nothing here sends mail.
 */

const COLUMNS = [
  { kind: 'decide', title: 'Decide', hint: 'Pass 1: pick an option. A reply comes back under Reply as a draft.' },
  { kind: 'reply', title: 'Reply', hint: 'Pass 2: read, edit, save to Gmail Drafts. You send it yourself.' },
  { kind: 'fyi', title: 'FYI', hint: 'Worth knowing; nothing to do.' },
  { kind: 'clear', title: 'Clear', hint: 'Safe to archive.' },
];

const DECISION_LABEL = {
  draft: 'Save draft', option: 'Chosen', archive: 'Archive', instruct: 'Instruction', dismiss: 'Skipped', snooze: 'Later',
};

function ago(iso) {
  if (!iso) return '';
  const t = Date.parse(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z');
  if (!t) return '';
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

async function post(path, body) {
  const r = await fetch(`/api/email${path}`, {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

function AccountChip({ account }) {
  const stanford = account === 'stanford';
  return (
    <span className={`text-[10px] uppercase tracking-wide font-semibold px-1.5 py-0.5 rounded ${stanford ? 'bg-red-900/50 text-red-200' : 'bg-sky-900/50 text-sky-200'}`}>
      {stanford ? 'Stanford' : 'Gmail'}
    </span>
  );
}

function Btn({ children, onClick, tone = 'plain', disabled, title }) {
  const tones = {
    primary: 'bg-primary-600 hover:bg-primary-500 text-white',
    plain: 'bg-gray-800 hover:bg-gray-700 text-gray-200 border border-gray-700',
    quiet: 'text-gray-400 hover:text-gray-100',
    pick: 'bg-emerald-700/70 hover:bg-emerald-600 text-white',
  };
  return (
    <button type="button" title={title} disabled={disabled} onClick={onClick}
      className={`px-2.5 py-1.5 md:py-1 text-xs rounded-md transition-colors disabled:opacity-40 ${tones[tone]}`}>
      {children}
    </button>
  );
}

function Card({ card, onDecide, onReopen, busy }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(card.draft || '');
  const [telling, setTelling] = useState(false);
  const [say, setSay] = useState('');
  const [showDraft, setShowDraft] = useState(false);
  const [showSummary, setShowSummary] = useState(false);
  useEffect(() => { if (!editing) setDraft(card.draft || ''); }, [card.draft, editing]);

  const result = useMemo(() => { try { return card.result ? JSON.parse(card.result) : null; } catch { return null; } }, [card.result]);
  const queued = card.status === 'queued';
  const done = card.status === 'done' || card.status === 'dismissed';
  const snoozed = card.status === 'snoozed';

  const act = (type, extra = {}) => onDecide(card.id, { type, ...extra });

  return (
    <div className={`rounded-lg border p-3 space-y-2 ${done ? 'border-gray-800 bg-gray-900/40 opacity-60' : queued ? 'border-primary-700/60 bg-gray-900' : 'border-gray-700 bg-gray-900'}`}>
      <div className="flex items-center gap-2 text-xs text-gray-400 min-w-0">
        <AccountChip account={card.account} />
        <span className="truncate text-gray-300" title={card.from_addr || ''}>{card.from_name || card.from_addr || 'unknown sender'}</span>
        {card.urgency === 'today' && <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-900/60 text-amber-200">today</span>}
        <span className="ml-auto flex-shrink-0 tabular-nums">{ago(card.received_at || card.created_at)}</span>
      </div>
      <div className="text-sm font-medium text-gray-100 leading-snug">
        {card.link ? <a href={card.link} target="_blank" rel="noreferrer" className="hover:underline">{card.subject || '(no subject)'}</a> : (card.subject || '(no subject)')}
      </div>
      {card.summary && (
        <p onClick={() => setShowSummary((v) => !v)} title={showSummary ? '' : 'Tap to read all'}
          className={`text-xs text-gray-400 leading-relaxed whitespace-pre-line cursor-pointer ${showSummary ? '' : 'line-clamp-3'}`}>{card.summary}</p>
      )}
      {card.recommendation && !done && (
        <p className="text-xs text-emerald-200/90 leading-relaxed"><span className="font-semibold">Suggest:</span> {card.recommendation}</p>
      )}

      {result?.chosen && card.kind === 'reply' && card.status === 'open' && (
        <p className="text-[11px] text-gray-500">You chose: <span className="text-gray-300">{result.chosen}</span>. Edit the draft or save it.</p>
      )}
      {result && result.ok === false && card.status === 'open' && (
        <p className="text-xs text-red-300">The agent couldn't do that: {result.note || 'no reason given'}</p>
      )}

      {/* Draft (Reply cards, or a Decide option that came with one) */}
      {card.kind === 'reply' && card.draft && !done && !queued && (
        editing ? (
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={Math.min(14, Math.max(5, draft.split('\n').length + 1))}
            className="w-full rounded-md bg-gray-950 border border-gray-700 p-2 text-base md:text-xs text-gray-100 font-mono leading-relaxed focus:outline-none focus:border-primary-500" />
        ) : (
          <button type="button" onClick={() => setShowDraft((s) => !s)} className="block w-full text-left bg-gray-950/60 border border-gray-800 rounded-md p-2">
            <div className={`whitespace-pre-wrap text-xs text-gray-300 leading-relaxed ${showDraft ? '' : 'line-clamp-4'}`}>{card.draft}</div>
            <div className="mt-1 text-[11px] text-gray-500">{showDraft ? 'less ▴' : 'Show the whole draft ▾'}</div>
          </button>
        )
      )}

      {queued && (
        <div className="flex items-center gap-2 text-xs text-primary-200">
          <span className="w-1.5 h-1.5 rounded-full bg-primary-400 animate-pulse" />
          {DECISION_LABEL[card.decision?.type] || 'Queued'}{card.decision?.option ? `: ${card.decision.option}` : ''} — waiting for the agent
          <Btn tone="quiet" onClick={() => onReopen(card.id)} disabled={busy}>Undo</Btn>
        </div>
      )}
      {done && (
        <div className="flex items-center gap-2 text-xs text-gray-500">
          {card.status === 'done' ? `Done: ${DECISION_LABEL[card.decision?.type] || ''}${card.decision?.option ? ` (${card.decision.option})` : ''}` : 'Skipped'}
          {result?.note ? ` — ${result.note}` : ''}
          {card.status === 'dismissed' && <Btn tone="quiet" onClick={() => onReopen(card.id)} disabled={busy}>Undo</Btn>}
        </div>
      )}
      {snoozed && (
        <div className="flex items-center gap-2 text-xs text-gray-500">
          Later, until {new Date(card.snooze_until).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}
          <Btn tone="quiet" onClick={() => onReopen(card.id)} disabled={busy}>Bring back</Btn>
        </div>
      )}

      {card.status === 'open' && (
        <>
          {card.kind === 'decide' && card.options?.length > 0 && (
            <div className="flex flex-col gap-1.5">
              {card.options.map((o) => (
                <button key={o.label} type="button" disabled={busy} onClick={() => act('option', { option: o.label })}
                  className={`text-left px-2.5 py-1.5 rounded-md text-xs transition-colors disabled:opacity-40 ${o.default ? 'bg-emerald-800/60 hover:bg-emerald-700 text-white border border-emerald-600/60' : 'bg-gray-800 hover:bg-gray-700 text-gray-200 border border-gray-700'}`}>
                  <span className="font-medium">{o.label}</span>
                  {o.detail && <span className="block text-[11px] text-gray-300/80 mt-0.5">{o.detail}</span>}
                </button>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {card.kind === 'reply' && card.draft && (editing
              ? <><Btn tone="primary" disabled={busy} onClick={() => act('draft', { text: draft })}>Save edited draft</Btn><Btn tone="quiet" onClick={() => setEditing(false)}>Cancel</Btn></>
              : <><Btn tone="primary" disabled={busy} onClick={() => act('draft', { text: card.draft })}>Save draft</Btn><Btn onClick={() => { setEditing(true); setShowDraft(true); }}>Edit</Btn></>)}
            {(card.kind === 'fyi' || card.kind === 'clear') && <Btn tone="primary" disabled={busy} onClick={() => act('archive')}>Archive</Btn>}
            {!editing && <Btn disabled={busy} onClick={() => setTelling((t) => !t)} title="Tell the agent what to do with this one">Tell…</Btn>}
            {!editing && (
              <span className="ml-auto flex">
                <Btn tone="quiet" disabled={busy} onClick={() => act('snooze')} title="Hide until 8 am tomorrow">Later</Btn>
                <Btn tone="quiet" disabled={busy} onClick={() => act('dismiss')} title="Remove from the board; the email stays where it is">Skip</Btn>
              </span>
            )}
          </div>
          {telling && (
            <div className="flex gap-1.5">
              <input value={say} onChange={(e) => setSay(e.target.value)} placeholder="e.g. decline politely, suggest January"
                onKeyDown={(e) => { if (e.key === 'Enter' && say.trim()) act('instruct', { text: say.trim() }); }}
                className="flex-1 min-w-0 rounded-md bg-gray-950 border border-gray-700 px-2 py-1.5 text-base md:text-xs text-gray-100 focus:outline-none focus:border-primary-500" />
              <Btn tone="primary" disabled={busy || !say.trim()} onClick={() => act('instruct', { text: say.trim() })}>Send</Btn>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function DecideFocus({ cards, onDecide, onClose, busy }) {
  const [i, setI] = useState(0);
  const card = cards[Math.min(i, cards.length - 1)];
  useEffect(() => {
    const onKey = (e) => {
      if (e.target && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); return; }
      if (!card || busy) return;
      const n = Number(e.key);
      if (n >= 1 && n <= (card.options || []).length) { e.preventDefault(); onDecide(card.id, { type: 'option', option: card.options[n - 1].label }); }
      else if (e.key === 'l') onDecide(card.id, { type: 'snooze' });
      else if (e.key === 's') onDecide(card.id, { type: 'dismiss' });
      else if (e.key === 'ArrowRight' || e.key === 'j') setI((x) => Math.min(x + 1, cards.length - 1));
      else if (e.key === 'ArrowLeft' || e.key === 'k') setI((x) => Math.max(x - 1, 0));
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [card, cards.length, busy, onDecide, onClose]);
  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-start justify-center pt-[6dvh] px-3" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-xl space-y-3">
        <div className="flex items-center text-xs text-gray-400 gap-3">
          <span>{cards.length ? `${Math.min(i, cards.length - 1) + 1} of ${cards.length} to decide` : 'All decided.'}</span>
          <span className="hidden md:inline text-gray-500">1–4 pick · l later · s skip · ← → move · esc close</span>
          <button type="button" onClick={onClose} className="ml-auto text-gray-300 hover:text-white px-2 py-1">Close</button>
        </div>
        {card ? <Card key={card.id} card={card} onDecide={onDecide} onReopen={() => {}} busy={busy} />
          : <div className="rounded-lg border border-gray-700 bg-gray-900 p-6 text-sm text-gray-300">Nothing left to decide. Drafts for your choices will appear under Reply as the agent writes them.</div>}
      </div>
    </div>
  );
}

export default function EmailBoard() {
  const { agents, openAgentView } = useApp();
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const [tab, setTab] = useState('decide'); // phones: one column at a time
  const [focus, setFocus] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/email', { credentials: 'include' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      setData(j); setErr(null);
    } catch (e) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 30000); return () => clearInterval(t); }, [load]);

  const run = async (fn) => {
    setBusy(true);
    try { await fn(); setErr(null); } catch (e) { setErr(e.message); } finally { setBusy(false); load(); }
  };
  const onDecide = (id, body) => run(() => post(`/${id}/decide`, body));
  const onReopen = (id) => run(() => post(`/${id}/reopen`));

  const cards = data?.cards || [];
  const active = cards.filter((c) => ['open', 'queued'].includes(c.status));
  const later = cards.filter((c) => c.status === 'snoozed');
  const done = cards.filter((c) => ['done', 'dismissed'].includes(c.status));
  const byKind = (k) => active.filter((c) => c.kind === k);
  const st = data?.status;
  const agent = st?.agent && (agents || []).find((a) => a.id === st.agent.id);

  const clearAll = () => {
    const ids = byKind('clear').filter((c) => c.status === 'open').map((c) => c.id);
    if (ids.length) run(() => post('/bulk', { ids, type: 'archive' }));
  };

  const column = (col) => {
    const list = byKind(col.kind);
    const openClear = col.kind === 'clear' ? list.filter((c) => c.status === 'open').length : 0;
    return (
      <section key={col.kind} className="min-w-0">
        <header className="flex items-center gap-2 mb-2 min-h-[28px]">
          <h3 className="text-sm font-semibold text-gray-200">{col.title}</h3>
          <span className="text-xs text-gray-500 tabular-nums">{list.length}</span>
          {openClear > 0 && <span className="ml-auto"><Btn tone="primary" disabled={busy} onClick={clearAll}>Archive all {openClear}</Btn></span>}
        </header>
        <p className="text-[11px] text-gray-500 mb-2 hidden md:block">{col.hint}</p>
        <div className="space-y-2">
          {list.length === 0 && <div className="text-xs text-gray-600 border border-dashed border-gray-800 rounded-lg p-3">Nothing here.</div>}
          {list.map((c) => <Card key={c.id} card={c} onDecide={onDecide} onReopen={onReopen} busy={busy} />)}
        </div>
      </section>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-gray-400">
        {st?.agent ? (
          <>
            <span>
              {st.lastPass?.at ? <>Last check {ago(st.lastPass.at)} ago{st.lastPass.scanned ? ` · ${st.lastPass.scanned} threads read` : ''}</> : 'No check finished yet'}
              {st.lastRequestedAt && (!st.lastPass?.at || st.lastRequestedAt > st.lastPass.at) ? ' · a check is running' : ''}
            </span>
            <span className="text-gray-600 hidden md:inline">every {st.intervalMin} min, {st.hours[0]}:00–{st.hours[1]}:00</span>
            <Btn tone="primary" disabled={busy || !byKind('decide').some((c) => c.status === 'open')} onClick={() => setFocus(true)}>Decide one at a time</Btn>
            <Btn disabled={busy} onClick={() => run(() => post('/run'))}>Check now</Btn>
            {agent && <Btn tone="quiet" onClick={() => openAgentView(agent, 'chat')}>Open {agent.name}</Btn>}
          </>
        ) : (
          <span>No triage agent is set up (an agent with <code>config.emailTriage</code>).</span>
        )}
        {err && <span className="text-red-400">{err}</span>}
      </div>

      {focus && <DecideFocus cards={byKind('decide').filter((c) => c.status === 'open')} onDecide={onDecide} onClose={() => setFocus(false)} busy={busy} />}

      {/* Phones: one column at a time */}
      <div className="md:hidden flex gap-1 bg-gray-800 rounded-lg p-1">
        {COLUMNS.map((c) => (
          <button key={c.kind} type="button" onClick={() => setTab(c.kind)}
            className={`flex-1 px-2 py-1.5 text-xs rounded-md ${tab === c.kind ? 'bg-primary-600 text-white' : 'text-gray-400'}`}>
            {c.title} <span className="tabular-nums opacity-70">{byKind(c.kind).length}</span>
          </button>
        ))}
      </div>
      <div className="md:hidden">{column(COLUMNS.find((c) => c.kind === tab))}</div>

      <div className="hidden md:grid grid-cols-2 xl:grid-cols-4 gap-4 items-start">
        {COLUMNS.map(column)}
      </div>

      {(later.length > 0 || done.length > 0) && (
        <div className="border-t border-gray-800 pt-3">
          <button type="button" onClick={() => setShowDone((s) => !s)} className="text-xs text-gray-400 hover:text-gray-200">
            {showDone ? '▾' : '▸'} Later {later.length} · Done in the last day {done.length}
          </button>
          {showDone && (
            <div className="mt-3 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-2">
              {[...later, ...done].map((c) => <Card key={c.id} card={c} onDecide={onDecide} onReopen={onReopen} busy={busy} />)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
