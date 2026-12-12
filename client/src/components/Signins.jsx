import React, { useCallback, useEffect, useState } from 'react';
import { useApp } from '../context/AppContext';
import { hasChatView } from '../lib/providerCaps';

/**
 * Sign-in requests (services/signins.js): an agent needs Dave to finish a login in a
 * browser. Rendered as cards inside the dashboard's "Needs you" section, oldest first.
 * The code shown is a one-time login code, never a secret (those go via maestro-secret).
 */

async function call(path, body) {
  const r = await fetch(`/api/signins${path}`, {
    method: body ? 'POST' : 'GET', credentials: 'include',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

/** Pending sign-in requests, polled. `enabled` false (non-admin) never calls the route. */
export function useSignins(enabled) {
  const [reqs, setReqs] = useState([]);
  const load = useCallback(() => call('').then((j) => setReqs(j.requests || [])).catch(() => {}), []);
  useEffect(() => {
    if (!enabled) return undefined;
    load();
    const t = setInterval(load, 20000);
    return () => clearInterval(t);
  }, [enabled, load]);
  const pending = enabled ? reqs.filter((r) => r.status === 'pending') : [];
  return { pending, reload: load };
}

// SQLite CURRENT_TIMESTAMP is UTC without a zone.
const since = (ts) => {
  const t = Date.parse(String(ts || '').replace(' ', 'T') + 'Z');
  if (!Number.isFinite(t)) return '';
  const m = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h${m % 60 && h < 10 ? ` ${m % 60}m` : ''}` : `${Math.floor(h / 24)}d`;
};

function SigninCard({ req, onDone }) {
  const { agents, openAgentView } = useApp();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [copied, setCopied] = useState(false);
  const agent = (agents || []).find((a) => a.id === req.agent_id);

  const close = async (action) => {
    setBusy(true); setErr(null);
    try { await call(`/${req.id}/${action}`, {}); onDone(); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(req.code); setCopied(true); setTimeout(() => setCopied(false), 1500); }
    catch { setErr('copy failed: select the code by hand'); }
  };
  const open = () => {
    if (!agent || !agent.screen_session) return;
    const provider = (agent.config && agent.config.provider) || 'claude';
    openAgentView(agent, hasChatView(provider) ? 'chat' : 'terminal');
  };

  const btn = 'px-2.5 py-1 text-xs rounded-md';
  return (
    <div className="rounded-lg border border-amber-700/60 bg-gray-900 p-3 space-y-2">
      <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
        <span className="text-amber-300 font-medium">Sign-in needed</span>
        <span className="text-gray-100">{req.agent_name || 'an agent'}</span>
        <span className="text-gray-500 text-xs">on {req.host_name || 'oracle'}</span>
        <span className="ml-auto text-xs text-amber-400/80">waiting {since(req.created_at)}</span>
      </div>
      <p className="text-sm text-gray-200 break-words">{req.what}</p>
      {req.note && <p className="text-xs text-gray-400 whitespace-pre-line break-words">{req.note}</p>}
      {req.url && <p className="text-[11px] text-gray-500 font-mono truncate" title={req.url}>{req.url}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {req.url && (
          <a href={req.url} target="_blank" rel="noopener noreferrer"
            className={`${btn} bg-primary-600 hover:bg-primary-500 text-white`}>Open sign-in page</a>
        )}
        {req.code && (
          <span className="inline-flex items-center gap-1">
            <code className="px-2 py-0.5 rounded bg-gray-950 border border-gray-700 text-gray-100 font-mono text-sm select-all">{req.code}</code>
            <button type="button" onClick={copy} className={`${btn} bg-gray-700 hover:bg-gray-600 text-gray-100`}>{copied ? 'Copied' : 'Copy'}</button>
          </span>
        )}
        {agent && agent.screen_session && (
          <button type="button" onClick={open} className={`${btn} bg-gray-700 hover:bg-gray-600 text-gray-100`}>Open agent</button>
        )}
        <span className="ml-auto inline-flex gap-2">
          <button type="button" disabled={busy} onClick={() => close('done')}
            className={`${btn} bg-emerald-700 hover:bg-emerald-600 text-white disabled:opacity-40`}>Done</button>
          <button type="button" disabled={busy} onClick={() => close('dismiss')}
            className={`${btn} text-gray-400 hover:text-gray-200 disabled:opacity-40`}>Dismiss</button>
        </span>
      </div>
      {err && <p className="text-xs text-red-400">{err}</p>}
    </div>
  );
}

export function SigninCards({ pending, onDone }) {
  if (!pending || !pending.length) return null;
  return (
    <div className="space-y-2">
      {pending.map((r) => <SigninCard key={r.id} req={r} onDone={onDone} />)}
    </div>
  );
}
