import React, { useCallback, useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';

/**
 * "What's been happening": the shepherd's per-agent reviews, summarised by a cheap
 * model into who needs Dave and what moved (POST /api/shepherd/digest). On demand,
 * not on a timer: a digest nobody reads is money for nothing.
 *
 * Summaries are kept on the server (newest 30): reading one, going off to act on it and
 * coming back used to lose it, because opening an agent rebuilds the dashboard. The
 * newest folds to its title; earlier ones are one line each, opened on tap.
 */
const OPEN_KEY = 'maestro.digestOpen';

function when(at) {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? time : `${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}, ${time}`;
}

function Body({ text }) {
  return (
    <div className="text-gray-300 leading-relaxed max-w-prose [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:my-1 [&_li]:my-0.5 [&_p]:my-1.5 [&_strong]:text-white">
      <ReactMarkdown>{text}</ReactMarkdown>
    </div>
  );
}

const Chevron = ({ open }) => (
  <svg className={`w-4 h-4 flex-shrink-0 text-gray-500 transition-transform ${open ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
  </svg>
);

// `hidden`: phones keep it behind an icon in the header bar.
export default function StatusDigest({ hidden = false, onClose }) {
  const [open, setOpenState] = useState(() => localStorage.getItem(OPEN_KEY) === '1');
  const [digests, setDigests] = useState([]);
  const [showEarlier, setShowEarlier] = useState(false);
  const [openId, setOpenId] = useState(null); // an earlier one, expanded
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const setOpen = (v) => { setOpenState(v); localStorage.setItem(OPEN_KEY, v ? '1' : '0'); };

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/shepherd/digests', { credentials: 'include' });
      if (r.ok) setDigests((await r.json()).digests || []);
    } catch { /* keep what is shown */ }
  }, []);
  useEffect(() => { if (!hidden) load(); }, [hidden, load]);

  const run = async () => {
    setBusy(true); setError(''); setOpen(true);
    try {
      const r = await fetch('/api/shepherd/digest', { method: 'POST', credentials: 'include' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setDigests((old) => [d, ...old.filter((x) => x.id !== d.id)]);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (hidden) return null;
  const [latest, ...earlier] = digests;
  return (
    <div className="bg-gray-800 rounded-lg px-3 py-2 mb-3 border border-gray-700 text-sm">
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => setOpen(!open)} disabled={!latest} aria-expanded={open && !!latest}
          className="flex-1 min-w-0 min-h-[36px] md:min-h-0 flex items-center gap-1.5 text-left text-gray-300 enabled:hover:text-white">
          {latest && <Chevron open={open} />}
          <span className="truncate">What's been happening{latest && <span className="text-gray-500"> · {when(latest.at)}</span>}</span>
        </button>
        <button
          type="button"
          onClick={run}
          disabled={busy}
          className="flex-shrink-0 min-h-[36px] md:min-h-0 px-3 py-1 rounded bg-gray-700 text-gray-100 hover:bg-gray-600 disabled:opacity-50"
        >
          {busy ? 'Summarizing…' : latest ? 'Update' : 'Summarize'}
        </button>
        {onClose && (
          <button type="button" onClick={onClose} aria-label="Close" title="Close"
            className="flex-shrink-0 w-10 h-10 -my-1.5 -mr-2 rounded text-gray-400 hover:text-gray-100 hover:bg-gray-700">×</button>
        )}
      </div>
      {error && <p role="alert" className="mt-2 text-red-300">{error}</p>}
      {open && latest && (
        <div className="mt-2 border-t border-gray-700 pt-2">
          <Body text={latest.text} />
          {earlier.length > 0 && (
            <div className="mt-2 border-t border-gray-700/60 pt-1">
              <button type="button" onClick={() => setShowEarlier((v) => !v)} aria-expanded={showEarlier}
                className="min-h-[40px] md:min-h-[28px] flex items-center gap-1.5 text-xs text-gray-400 hover:text-gray-200">
                <Chevron open={showEarlier} />{earlier.length} earlier
              </button>
              {showEarlier && earlier.map((d) => (
                <div key={d.id} className="pl-3">
                  <button type="button" onClick={() => setOpenId(openId === d.id ? null : d.id)} aria-expanded={openId === d.id}
                    className="w-full min-h-[40px] md:min-h-[28px] flex items-center gap-1.5 text-left text-xs text-gray-400 hover:text-gray-200">
                    <Chevron open={openId === d.id} />{when(d.at)}
                  </button>
                  {openId === d.id && <div className="pl-5 pb-2"><Body text={d.text} /></div>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
