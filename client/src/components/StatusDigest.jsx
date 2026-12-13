import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';

/**
 * "What's been happening": the shepherd's per-agent reviews, summarised by a cheap
 * model into who needs Dave and what moved (POST /api/shepherd/digest). On demand,
 * not on a timer: a digest nobody reads is money for nothing.
 */
// `hidden`: phones keep it behind an icon on the tab row. It stays mounted while hidden,
// so a digest already fetched is still there when the icon is tapped again.
export default function StatusDigest({ hidden = false, onClose }) {
  const [open, setOpen] = useState(false);
  const [digest, setDigest] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async () => {
    setBusy(true); setError(''); setOpen(true);
    try {
      const r = await fetch('/api/shepherd/digest', { method: 'POST', credentials: 'include' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setDigest(d);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (hidden) return null;
  return (
    <div className="bg-gray-800 rounded-lg px-3 py-2 mb-3 border border-gray-700 text-sm">
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => setOpen((o) => !o)} className="flex-1 min-w-0 text-left text-gray-300 hover:text-white truncate">
          What's been happening{digest ? <span className="text-gray-500"> · {new Date(digest.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span> : ''}
        </button>
        <button
          type="button"
          onClick={run}
          disabled={busy}
          className="flex-shrink-0 px-3 py-1 rounded bg-gray-700 text-gray-100 hover:bg-gray-600 disabled:opacity-50"
        >
          {busy ? 'Summarizing…' : digest ? 'Refresh' : 'Summarize'}
        </button>
        {onClose && (
          <button type="button" onClick={onClose} aria-label="Close" title="Close"
            className="flex-shrink-0 w-9 h-9 -my-1.5 -mr-2 rounded text-gray-400 hover:text-gray-100 hover:bg-gray-700">×</button>
        )}
      </div>
      {open && (error || digest) && (
        <div className="mt-2 border-t border-gray-700 pt-2">
          {error && <p role="alert" className="text-red-300">{error}</p>}
          {digest && (
            <div className="text-gray-300 leading-relaxed [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:my-1 [&_li]:my-0.5 [&_p]:my-1.5 [&_strong]:text-white">
              <ReactMarkdown>{digest.text}</ReactMarkdown>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
