import React, { useCallback, useEffect, useState } from 'react';
import { useApp } from '../context/AppContext';
import { useCompactLayout } from '../hooks/useMediaQuery';

/**
 * Secret submitter (services/secrets.js). The value goes from this password box to a
 * mode-600 file on the host and nowhere else: not chat, not a pane, not Maestro's DB.
 */

async function call(path, body) {
  const r = await fetch(`/api/secrets${path}`, {
    method: body ? 'POST' : 'GET', credentials: 'include',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

function SecretInput({ value, onChange, multiline, autoFocus, onMultiline }) {
  const cls = 'w-full rounded-md bg-gray-950 border border-gray-700 px-2 py-1.5 text-base md:text-sm text-gray-100 font-mono focus:outline-none focus:border-primary-500';
  // A textarea for PEM keys and env files; masked with -webkit-text-security where supported.
  return multiline
    ? <textarea value={value} onChange={(e) => onChange(e.target.value)} rows={5} autoFocus={autoFocus} spellCheck={false}
        autoComplete="off" autoCorrect="off" autoCapitalize="none" data-1p-ignore data-lpignore="true"
        className={cls} style={{ WebkitTextSecurity: 'disc' }} placeholder="Paste here" />
    // A password field drops line breaks, which silently ruined a pasted credentials file
    // and an OAuth id + secret (2026-12-10): a multi-line paste switches to the textarea.
    : <input type="password" value={value} onChange={(e) => onChange(e.target.value)} autoFocus={autoFocus}
        onPaste={(e) => {
          const t = e.clipboardData && e.clipboardData.getData('text');
          if (onMultiline && t && /[\r\n]/.test(t.replace(/[\r\n]+$/, ''))) { e.preventDefault(); onChange(t); onMultiline(); }
        }}
        autoComplete="new-password" data-1p-ignore data-lpignore="true" className={cls} placeholder="Paste here" />;
}

const KeyIcon = ({ className }) => (
  <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
      d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z" />
  </svg>
);

function RequestCard({ req, onDone }) {
  const [value, setValue] = useState('');
  const [multi, setMulti] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  // Phones: one row (who wants what) until tapped; the full card was 352px and pushed
  // every agent off the first screen. The typed value lives here, so it survives a
  // collapse; the row never shows it.
  const compact = useCompactLayout();
  const [open, setOpen] = useState(false);
  const store = async () => {
    setBusy(true); setErr(null);
    try { await call(`/${req.id}/store`, { value }); setValue(''); onDone(); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  const cancel = async () => { setBusy(true); try { await call(`/${req.id}/cancel`, {}); onDone(); } finally { setBusy(false); } };
  if (compact && !open) {
    return (
      <div className="mb-2 flex items-center gap-2 rounded-lg border border-amber-700/60 bg-gray-900 pl-3 pr-1 min-h-[48px]">
        <KeyIcon className="w-4 h-4 flex-shrink-0 text-amber-300" />
        <button type="button" onClick={() => setOpen(true)} aria-expanded="false"
          className="flex-1 min-w-0 self-stretch text-left text-sm truncate">
          <span className="text-gray-100">{req.agent_name || 'an agent'}</span>
          <span className="text-gray-400"> wants </span>
          <span className="text-amber-200">{req.name}</span>
        </button>
        {value && <span className="flex-shrink-0 text-[11px] text-gray-500">typed</span>}
        <button type="button" onClick={() => setOpen(true)}
          className="flex-shrink-0 h-10 px-3 text-xs font-medium rounded-md bg-primary-600 hover:bg-primary-500 text-white">Enter secret</button>
      </div>
    );
  }
  return (
    <div className="mb-3 md:mb-4 rounded-lg border border-amber-700/60 bg-gray-900 p-3 md:p-4 space-y-2">
      <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
        <span className="text-amber-300 font-medium">Secret requested</span>
        <span className="text-gray-100">{req.agent_name || 'an agent'}</span>
        <span className="text-gray-400">wants <span className="text-gray-100">{req.name}</span></span>
        {compact && (
          <button type="button" onClick={() => setOpen(false)} aria-expanded="true" aria-label="Collapse" title="Collapse"
            className="ml-auto -my-2 -mr-1 w-10 h-10 flex items-center justify-center self-center rounded text-gray-400 hover:text-gray-100">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" /></svg>
          </button>
        )}
      </div>
      {req.about && <p className="text-xs text-gray-300 whitespace-pre-line">{req.about}</p>}
      <p className="text-xs text-gray-500">
        Will be written to <code className="text-gray-300">{req.file_path}</code> on {req.host_name || 'oracle'} (readable only by that user)
        {req.replace_ok ? ', replacing what is there' : ''}. It never goes into the agent's chat.
      </p>
      <SecretInput value={value} onChange={setValue} multiline={multi} onMultiline={() => setMulti(true)} autoFocus={compact} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy || !value} onClick={store}
          className="px-3 py-1.5 min-h-[40px] md:min-h-0 text-xs rounded-md bg-primary-600 hover:bg-primary-500 text-white disabled:opacity-40">Store</button>
        <button type="button" onClick={() => setMulti((m) => !m)} className="min-h-[40px] md:min-h-0 text-xs text-gray-400 hover:text-gray-200">
          {multi ? 'Single line' : 'Several lines (key file, .env)'}
        </button>
        <button type="button" disabled={busy} onClick={cancel} className="ml-auto min-h-[40px] md:min-h-0 px-1 text-xs text-gray-500 hover:text-gray-300">Decline</button>
      </div>
      {err && <p className="text-xs text-red-400">{err}</p>}
    </div>
  );
}

/** Pending requests, shown at the top of the dashboard in every view (admin). */
export function SecretRequests() {
  const [reqs, setReqs] = useState([]);
  const load = useCallback(() => call('').then((j) => setReqs(j.requests || [])).catch(() => {}), []);
  useEffect(() => { load(); const t = setInterval(load, 20000); return () => clearInterval(t); }, [load]);
  const pending = reqs.filter((r) => r.status === 'pending');
  return pending.map((r) => <RequestCard key={r.id} req={r} onDone={load} />);
}

/** Header menu -> Store a secret: Dave chooses host and path himself. */
export function StoreSecretDialog({ onClose }) {
  const { agents } = useApp();
  const [hosts, setHosts] = useState([]);
  const [hostId, setHostId] = useState('');
  const [file, setFile] = useState('~/.config/');
  const [name, setName] = useState('');
  const [agentId, setAgentId] = useState('');
  const [replace, setReplace] = useState(false);
  const [multi, setMulti] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [recent, setRecent] = useState([]);

  useEffect(() => {
    fetch('/api/hosts', { credentials: 'include' }).then((r) => r.json()).then((h) => {
      const list = Array.isArray(h) ? h : (h.hosts || []);
      setHosts(list);
      const local = list.find((x) => !x.ssh_target);
      if (local) setHostId(String(local.id));
    }).catch(() => {});
    call('').then((j) => setRecent((j.requests || []).filter((r) => r.status === 'stored').slice(0, 8))).catch(() => {});
  }, []);
  // Picking an agent picks its host.
  useEffect(() => {
    const a = (agents || []).find((x) => String(x.id) === agentId);
    if (a) setHostId(String(a.host_id || (hosts.find((h) => !h.ssh_target) || {}).id || ''));
  }, [agentId, agents, hosts]);

  const submit = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await call('', { hostId: Number(hostId) || null, file, value, name: name || null, agentId: agentId ? Number(agentId) : null, replace });
      setValue('');
      setMsg({ ok: true, text: `Stored at ${r.file} on ${r.host} (sha256 ${r.fingerprint}).${agentId ? ' The agent has been told where.' : ''}` });
    } catch (e) { setMsg({ ok: false, text: e.message }); } finally { setBusy(false); }
  };

  const field = 'w-full rounded-md bg-gray-950 border border-gray-700 px-2 py-1.5 text-base md:text-sm text-gray-100 focus:outline-none focus:border-primary-500';
  return (
    <div className="fixed inset-0 z-[60] bg-black/60 flex items-start justify-center pt-[8dvh] px-3" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-lg rounded-lg bg-gray-900 border border-gray-700 p-5 space-y-3">
        <div className="flex items-center">
          <h2 className="text-base font-semibold text-gray-100">Store a secret</h2>
          <button type="button" onClick={onClose} className="ml-auto text-gray-400 hover:text-white text-sm">Close</button>
        </div>
        <p className="text-xs text-gray-400">
          Written straight to a file on the machine you choose, readable only by its user. It never goes into chat,
          an agent's screen, or Maestro's database; Maestro keeps only the path and a short fingerprint.
        </p>
        <label className="block text-xs text-gray-400 space-y-1">For agent (optional: it is told the path)
          <select value={agentId} onChange={(e) => setAgentId(e.target.value)} className={field}>
            <option value="">none</option>
            {(agents || []).slice().sort((a, b) => a.name.localeCompare(b.name)).map((a) => (
              <option key={a.id} value={a.id}>{a.name}{a.host_name ? ` (${a.host_name})` : ''}</option>
            ))}
          </select>
        </label>
        <div className="grid grid-cols-3 gap-2">
          <label className="block text-xs text-gray-400 space-y-1 col-span-1">Machine
            <select value={hostId} onChange={(e) => setHostId(e.target.value)} className={field}>
              {hosts.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select>
          </label>
          <label className="block text-xs text-gray-400 space-y-1 col-span-2">File
            <input value={file} onChange={(e) => setFile(e.target.value)} className={`${field} font-mono`} spellCheck={false} autoCapitalize="none" />
          </label>
        </div>
        <label className="block text-xs text-gray-400 space-y-1">Label (optional)
          <input value={name} onChange={(e) => setName(e.target.value)} className={field} placeholder="e.g. Gmail OAuth client" />
        </label>
        <div className="space-y-1">
          <div className="flex items-center text-xs text-gray-400">Secret
            <button type="button" onClick={() => setMulti((m) => !m)} className="ml-auto text-gray-500 hover:text-gray-300">
              {multi ? 'Single line' : 'Several lines'}
            </button>
          </div>
          <SecretInput value={value} onChange={setValue} multiline={multi} autoFocus onMultiline={() => setMulti(true)} />
        </div>
        <label className="flex items-center gap-2 text-xs text-gray-400">
          <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /> Replace the file if it exists
        </label>
        <div className="flex items-center gap-3">
          <button type="button" disabled={busy || !value || !file} onClick={submit}
            className="px-3 py-1.5 text-sm rounded-md bg-primary-600 hover:bg-primary-500 text-white disabled:opacity-40">Store</button>
          {msg && <span className={`text-xs ${msg.ok ? 'text-emerald-300' : 'text-red-400'}`}>{msg.text}</span>}
        </div>
        {recent.length > 0 && (
          <div className="border-t border-gray-800 pt-2 text-[11px] text-gray-500 space-y-0.5">
            <div>Stored this week</div>
            {recent.map((r) => <div key={r.id} className="font-mono truncate">{r.host_name || 'oracle'}:{r.file_path} · {r.fingerprint}</div>)}
          </div>
        )}
      </div>
    </div>
  );
}
