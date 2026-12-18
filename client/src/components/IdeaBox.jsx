import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useApp } from '../context/AppContext';
import VoiceButton from './VoiceButton';
import { useCompactLayout } from '../hooks/useMediaQuery';

/**
 * One sentence in, a running agent out (server/services/spawn.js).
 *
 * Type or dictate the idea, then "Draft". The card shows what Maestro proposes:
 * name, machine, project, account and the first message. Every field can be changed.
 * "Start" does all the setup: directory, git, connectors off, trust, yap. Then it
 * opens the new agent's chat.
 */

async function post(path, body) {
  const res = await fetch(`/api/spawn${path}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const field = 'w-full rounded bg-gray-900 border border-gray-600 px-2.5 py-1.5 text-sm text-gray-100 focus:outline-none focus:border-blue-500';
const label = 'block text-[11px] uppercase tracking-wide text-gray-400 mb-1';

// `hidden`: it opens from a "New agent" button. It stays mounted while hidden, so a
// half-written idea or draft is still there when it is opened again.
export default function IdeaBox({ hidden = false, onClose, onManual, onProject }) {
  const { projects, loadProjects, loadAgents, openAgentView } = useApp();
  const [idea, setIdea] = useState('');
  const [card, setCard] = useState(null);
  const [hosts, setHosts] = useState([]);
  const [accounts, setAccounts] = useState(null); // for card.hostId
  const [phase, setPhase] = useState('idle'); // idle | drafting | starting
  const [error, setError] = useState('');
  const [done, setDone] = useState(null);
  const inputRef = useRef(null);
  // A shorter placeholder on phones, where the long one wrapped to two lines at 16px.
  const isMobile = useCompactLayout();

  useEffect(() => {
    fetch('/api/hosts', { credentials: 'include' }).then((r) => r.json()).then((h) => setHosts(Array.isArray(h) ? h : [])).catch(() => {});
  }, []);

  // Accounts signed in on the chosen machine, for the account picker. Which accounts
  // depends on the provider: Anthropic config dirs for Claude, agy homes for
  // Antigravity. Codex has no account picker yet (it uses the machine's ~/.codex login).
  const provider = (card && card.provider) || 'claude';
  useEffect(() => {
    if (!card) return undefined;
    if (provider === 'codex') { setAccounts([]); return undefined; }
    let live = true; // a slower reply for the previous machine must not win
    setAccounts(null);
    fetch(`/api/agents/accounts?hostId=${encodeURIComponent(card.hostId)}&provider=${provider}`, { credentials: 'include' })
      .then((r) => r.json()).then((a) => { if (live) setAccounts(Array.isArray(a) ? a : []); })
      .catch(() => { if (live) setAccounts([]); });
    return () => { live = false; };
  }, [card && card.hostId, provider]); // eslint-disable-line react-hooks/exhaustive-deps

  // The "Started …" line is a receipt, not state: it used to stay until the page
  // reloaded. A failure (yap or GitHub) is kept longer, since it asks for action.
  useEffect(() => {
    if (!done) return undefined;
    const failed = !done.yap || (done.github && done.github.error);
    const t = setTimeout(() => setDone(null), failed ? 120000 : 20000);
    return () => clearTimeout(t);
  }, [done]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    // scrollHeight leaves out the border, and the box is border-box: setting height to
    // scrollHeight alone came up 2px short, so the field scrolled and clipped its top line.
    const border = el.offsetHeight - el.clientHeight;
    el.style.height = `${Math.min(el.scrollHeight + border, 128)}px`;
  }, [idea]);

  const makeDraft = async () => {
    if (!idea.trim() || phase !== 'idle') return;
    setPhase('drafting'); setError(''); setDone(null);
    try { setCard(await post('/draft', { idea })); }
    catch (e) { setError(e.message); }
    finally { setPhase('idle'); }
  };

  const start = async () => {
    setPhase('starting'); setError('');
    try {
      const out = await post('/go', card);
      setDone(out);
      setCard(null);
      setIdea('');
      await Promise.all([loadProjects(), loadAgents()]);
      if (out.agent) openAgentView(out.agent, 'chat');
      // Nothing to read unless part of the setup failed.
      if (out.yap && !(out.github && out.github.error)) { setDone(null); if (onClose) onClose(); }
    } catch (e) {
      setError(e.message);
    } finally {
      setPhase('idle');
    }
  };

  useEffect(() => { if (!hidden && inputRef.current) inputRef.current.focus(); }, [hidden]);

  if (hidden) return null;

  const set = (k) => (e) => setCard((c) => ({ ...c, [k]: e.target.value }));
  const host = card && hosts.find((h) => h.id === Number(card.hostId));

  return (
    <div className="bg-gray-800 rounded-lg p-1.5 md:p-2 mb-3 border border-gray-700">
      {/* One row everywhere: mic, field, Draft. On phones the field used to take a row of
          its own with mic and Draft under it (100px); it grows as you type, so one row
          loses nothing. 16px text on phones so iOS does not zoom into it on focus. */}
      <div className="flex items-end gap-1.5 md:gap-2">
        <VoiceButton value={idea} onChange={setIdea} inputRef={inputRef} disabled={phase !== 'idle'} />
        <textarea
          ref={inputRef}
          rows={1}
          value={idea}
          onChange={(e) => setIdea(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); makeDraft(); } }}
          placeholder={isMobile ? 'Idea for a new agent…' : 'New agent: describe what it should do…'}
          aria-label="New agent: describe what it should do"
          className="flex-1 min-w-0 min-h-[40px] md:min-h-[38px] max-h-32 resize-none rounded bg-gray-900 border border-gray-600 px-2.5 md:px-3 py-2 text-base md:text-sm leading-snug md:leading-5 text-gray-100 placeholder-gray-500 focus:outline-none focus:border-blue-500"
        />
        <button
          type="button"
          onClick={makeDraft}
          disabled={!idea.trim() || phase !== 'idle'}
          className="flex-shrink-0 h-10 md:h-auto px-3 md:py-2 text-sm font-medium rounded bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-40"
        >
          {phase === 'drafting' ? 'Drafting…' : 'Draft'}
        </button>
        <button type="button" onClick={onClose} aria-label="Close" title="Close"
          className="flex-shrink-0 w-9 h-10 md:h-9 rounded text-gray-400 hover:text-gray-100 hover:bg-gray-700">×</button>
      </div>
      {!card && (
        <div className="flex gap-4 px-1 text-xs text-gray-400">
          <button type="button" onClick={onManual} className="min-h-[36px] md:min-h-[26px] hover:text-gray-100">Set one up by hand</button>
          <button type="button" onClick={onProject} className="min-h-[36px] md:min-h-[26px] hover:text-gray-100">Add a project</button>
        </div>
      )}

      {error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}
      {done && (() => {
        const full = `Started ${done.agent ? done.agent.name : 'agent'} in ${done.dir}${done.yap ? ', on yap' : ' (yap token failed; issue it by hand)'}${done.web ? `, at ${done.web.url} (port ${done.web.port})` : ''}${done.github ? (done.github.error ? `. GitHub failed: ${done.github.error}` : `, pushing to ${done.github.url}`) : ''}.`;
        return (
          <div className="mt-2 flex items-center gap-2 text-sm text-emerald-300">
            {/* One line; the whole sentence is on hover. It clears itself after 20 s. */}
            <p className="flex-1 min-w-0 truncate" title={full}>{full}</p>
            <button type="button" onClick={() => setDone(null)} aria-label="Dismiss" title="Dismiss" className="flex-shrink-0 w-8 h-8 -my-1.5 rounded text-gray-400 hover:text-gray-100 hover:bg-gray-700">×</button>
          </div>
        );
      })()}

      {card && (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div>
            <span className={label}>Name</span>
            <input className={field} value={card.name} onChange={set('name')} />
          </div>
          <div>
            <span className={label}>Machine{card.why ? ` · ${card.why}` : ''}</span>
            <select className={field} value={card.hostId} onChange={(e) => {
              const h = hosts.find((x) => x.id === Number(e.target.value));
              // Windows hosts run Claude only.
              setCard((c) => ({ ...c, hostId: Number(e.target.value), claudeConfigDir: undefined, agyHome: undefined, ...(h && h.os === 'windows' ? { provider: 'claude' } : {}) }));
            }}>
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>{h.name}{h.status === 'offline' ? ' (offline)' : ''}</option>
              ))}
            </select>
          </div>
          <div>
            <span className={label}>Project</span>
            <select
              className={field}
              value={card.projectId ?? ''}
              onChange={(e) => setCard((c) => ({ ...c, projectId: e.target.value ? Number(e.target.value) : null }))}
            >
              <option value="">New project: {card.projectName}</option>
              {/* The drafted project, even before the project list has loaded. */}
              {card.projectId && !projects.some((p) => p.id === card.projectId) && (
                <option value={card.projectId}>{card.existingProjectName || `project ${card.projectId}`}</option>
              )}
              {[...projects].sort((a, b) => a.name.localeCompare(b.name)).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </div>
          <div>
            <span className={label}>AI</span>
            <select
              className={field}
              value={provider}
              onChange={(e) => setCard((c) => ({ ...c, provider: e.target.value, agyHome: undefined }))}
            >
              <option value="claude">Claude Code</option>
              <option value="codex" disabled={host && host.os === 'windows'}>OpenAI Codex</option>
              <option value="antigravity" disabled={host && host.os === 'windows'}>Google Antigravity (Gemini)</option>
            </select>
          </div>
          <div>
            <span className={label}>Model (blank = the default)</span>
            <input className={field} value={card.model || ''} onChange={set('model')} placeholder={provider === 'claude' ? 'e.g. claude-fable-5-2' : ''} />
          </div>
          {provider === 'claude' && (
          <div>
            <span className={label}>Account</span>
            <select
              className={field}
              value={card.claudeConfigDir === undefined ? '__auto' : (card.claudeConfigDir || '')}
              onChange={(e) => setCard((c) => ({ ...c, claudeConfigDir: e.target.value === '__auto' ? undefined : e.target.value }))}
            >
              {card.claudeConfigDir === undefined && <option value="__auto">What most agents on {host ? host.name : 'it'} use</option>}
              {(accounts || []).filter((a) => a.usable !== false).map((a) => (
                <option key={a.dir || 'default'} value={a.isDefault ? '' : a.dir}>{a.label || a.dir}{a.isDefault && !/default/i.test(a.label || '') ? ' (default)' : ''}</option>
              ))}
              {accounts === null && <option disabled>Loading…</option>}
            </select>
          </div>
          )}
          {provider === 'antigravity' && (
          <div>
            <span className={label}>Google account</span>
            <select
              className={field}
              value={card.agyHome || ''}
              onChange={(e) => setCard((c) => ({ ...c, agyHome: e.target.value || undefined }))}
            >
              {(accounts || []).map((a) => (
                <option key={a.dir || 'default'} value={a.isDefault ? '' : a.dir}>{a.label || a.dir}{a.isDefault && !/default/i.test(a.label || '') ? ' (default)' : ''}{a.usable === false ? ' (not signed in)' : ''}</option>
              ))}
              {accounts === null && <option disabled>Loading…</option>}
            </select>
          </div>
          )}
          {provider === 'codex' && (
          <div>
            <span className={label}>Account</span>
            <div className="text-xs text-gray-400 py-1.5">The machine's own Codex login (~/.codex).</div>
          </div>
          )}
          <div>
            <span className={label}>Web address (blank = none)</span>
            <input
              className={field}
              value={card.url || ''}
              onChange={set('url')}
              placeholder="name.circuitqed.com"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>
          <div>
            <span className={label}>Who can open it</span>
            <select className={field} value={card.access || 'lab'} onChange={set('access')} disabled={!(card.url || '').trim()}>
              <option value="lab">Lab: Stanford Google accounts + you</option>
              <option value="dave">Only you</option>
              <option value="anyone">Anyone with a Google account</option>
              <option value="public">Public, no login</option>
            </select>
          </div>
          <div className="sm:col-span-2">
            <span className={label}>GitHub repo (blank = none)</span>
            <input
              className={field}
              value={card.github || ''}
              onChange={set('github')}
              placeholder="SchusterLab/name"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>
          <div className="sm:col-span-2">
            <span className={label}>First message</span>
            <textarea className={`${field} min-h-[80px]`} value={card.firstPrompt} onChange={set('firstPrompt')} />
          </div>
          <div className="sm:col-span-2">
            <span className={label}>Yap card</span>
            <input className={field} value={card.description} onChange={set('description')} />
          </div>
          <div className="sm:col-span-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={start}
              disabled={phase !== 'idle' || !card.name.trim()}
              className="px-4 py-2 text-sm font-medium rounded bg-green-600 text-white hover:bg-green-500 disabled:opacity-40"
            >
              {phase === 'starting' ? 'Starting…' : 'Start agent'}
            </button>
            <button type="button" onClick={() => setCard(null)} disabled={phase === 'starting'} className="px-3 py-2 text-sm rounded bg-gray-700 text-gray-200 hover:bg-gray-600">
              Discard
            </button>
            <span className="text-xs text-gray-500">
              Sets up its folder and git, turns the claude.ai connectors off, trusts the folder and puts it on yap{(card.github || '').trim() ? `, creates ${card.github.trim()} (private) with a deploy key for it` : ''}{(card.url || '').trim() ? `, and routes https://${card.url.trim()} to a port it is given` : ''}.
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
