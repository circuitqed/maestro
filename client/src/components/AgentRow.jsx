import { useCompactLayout } from '../hooks/useMediaQuery';
import React, { useState } from 'react';
import { hasChatView, iconProvider } from '../lib/providerCaps';
import { useApp } from '../context/AppContext';
import ProviderIcon from './ProviderIcon';
import { agentState, sinceLabel } from '../lib/agentState';

const STATUS_COLORS = {
  running: 'bg-blue-500',
  busy: 'bg-blue-500',
  idle: 'bg-green-500',
  stopped: 'bg-gray-500',
  // Amber, hollow and still: deliberately not green, because the whole point is
  // that we do NOT know this agent is fine.
  unresponsive: 'bg-amber-500',
  unknown: 'bg-gray-500',
};

function AgentRow({ agent, showProject = false }) {
  const { startAgent, stopAgent, deleteAgent, openAgentView, toggleAgentFavorite, agentWaiting, agentStates, user, shepherd, dismissShepherdFlag } = useApp();
  const waitingAt = agentWaiting && agentWaiting[agent.id];
  // The shepherd's read of this agent (server/services/shepherd.js). A flag means a
  // cheap model thinks it is waiting on Dave or stuck; the prompt widget wins.
  const review = shepherd && shepherd[agent.id];
  const flagged = !waitingAt && review && review.flag ? review : null;
  const [showMenu, setShowMenu] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [loading, setLoading] = useState(false);

  const handleStart = async () => {
    setLoading(true);
    try {
      await startAgent(agent.id);
      // Open terminal after starting
      if (agent.screen_session) {
        openAgentView(agent, 'terminal');
      }
    } catch (err) {
      console.error('Failed to start agent:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleStop = async () => {
    setLoading(true);
    try {
      await stopAgent(agent.id);
    } catch (err) {
      console.error('Failed to stop agent:', err);
    } finally {
      setLoading(false);
    }
  };

  // A private repo + a deploy key on the agent's machine, and the agent told (services/github.js).
  const handleGithub = async () => {
    const repo = window.prompt('GitHub repo for this agent (owner/name). Created private if it doesn\u2019t exist; the agent gets a key that can push to it only.', `SchusterLab/${agent.screen_session || agent.name}`);
    if (!repo || !repo.trim()) return;
    setLoading(true);
    try {
      const res = await fetch('/api/spawn/github', {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: agent.id, repo: repo.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      window.alert(`${data.created ? 'Created' : 'Connected'} ${data.url}.${data.pushed ? ' Pushed.' : ''}${data.note ? ` ${data.note}` : ''} The agent has been told.`);
    } catch (err) {
      window.alert(`GitHub setup failed: ${err.message}`);
    } finally {
      setLoading(false);
    }
  };

  const handleDelete = async () => {
    await deleteAgent(agent.id);
    setShowConfirm(false);
  };

  const handleOpenTerminal = () => {
    if (agent.screen_session) {
      openAgentView(agent, 'terminal');
    }
  };

  const handleOpenChat = () => {
    if (agent.screen_session) {
      openAgentView(agent, 'chat');
    }
  };

  const compact = useCompactLayout();
  const st = agentState(agent);
  // Only pulse when we can actually see it. A pulsing dot on an agent whose host is
  // unreachable is the exact false reassurance this state exists to remove.
  const isRunning = !st.stale && ['running', 'idle', 'busy'].includes(agent.status);
  const provider = agent.config?.provider || 'claude';

  // One word for the state, shown on phones, where the second line used to truncate
  // to "hf-reado… · zl…" and the colour of a 10px dot was the only signal left.
  const live = agentStates && agentStates[agent.id];
  const waitLabel = waitingAt && sinceLabel(waitingAt) && sinceLabel(waitingAt) !== 'just now'
    ? ` · ${sinceLabel(waitingAt).replace(' ago', '')}` : '';
  const stateWord = st.stale ? { t: 'unresponsive', c: 'text-amber-300' }
    : waitingAt ? { t: `needs you${waitLabel}`, c: 'text-amber-300' }
    : flagged ? { t: 'flagged', c: 'text-amber-300' }
    : agent.status === 'stopped' ? { t: 'stopped', c: 'text-gray-500' }
    : (live === 'busy' || (!live && ['running', 'busy'].includes(agent.status))) ? { t: 'working', c: 'text-blue-400' }
    : (live === 'idle' || agent.status === 'idle') ? { t: 'idle', c: 'text-green-400' }
    : { t: agent.status || 'unknown', c: 'text-gray-500' };

  const openDefault = () => (hasChatView(provider) ? handleOpenChat() : handleOpenTerminal());
  const isFav = !!agent.favorite;
  const Star = (
    // Always rendered, not hover-only: a control you cannot see is a control nobody
    // finds. Dim until set, so a list of non-favourites stays quiet.
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); toggleAgentFavorite(agent.id, !isFav); }}
      title={isFav ? 'Remove from favorites' : 'Pin to favorites'}
      className={`hidden md:block flex-shrink-0 p-1 rounded transition-colors ${
        isFav ? 'text-amber-400 hover:text-amber-300' : 'text-gray-600 hover:text-gray-300'
      }`}
    >
      <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill={isFav ? 'currentColor' : 'none'}
           stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
        <path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z" />
      </svg>
    </button>
  );

  return (
    <div className="flex items-center gap-2 md:gap-3 py-0.5 md:py-2 pl-3 pr-0.5 md:px-3 bg-gray-700/50 rounded-lg group">
      {/* Status indicator */}
      <span
        className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${STATUS_COLORS[st.state] || 'bg-gray-500'} ${
          isRunning ? 'animate-pulse' : ''
        }`}
        title={
          st.stale
            ? `Unresponsive — ${agent.host_name || 'its host'} is not answering.`
              + ` Last seen ${sinceLabel(agent.last_seen_at) || 'unknown'}, then ${st.lastKnown}.`
            : agent.status
        }
      />

      {/* Agent info. Compact: tapping it opens the agent, so the row needs no chat icon. */}
      <div
        className={`flex-1 min-w-0 ${compact ? 'min-h-[48px] py-1 flex flex-col justify-center cursor-pointer' : ''}`}
        {...(compact && agent.screen_session ? { role: 'button', tabIndex: 0, onClick: openDefault, onKeyDown: (e) => { if (e.key === 'Enter') openDefault(); } } : {})}
      >
        {/* `truncate` and `flex` must not sit on the SAME element: truncate is
            overflow-hidden + text-overflow:ellipsis + nowrap, but ellipsis does not
            apply to a flex container's items, so a bare text child can never be
            clipped and instead overflows the row — long agent names ran under the
            Stop button and off the right edge of a phone screen. The name needs its
            own truncating span, and the provider icon must not shrink. */}
        <div className="font-medium text-white text-sm flex items-center gap-1.5 min-w-0">
          <ProviderIcon provider={iconProvider(agent.config)} className="w-3.5 h-3.5 flex-shrink-0" />
          <span className="truncate" title={review && review.summary ? review.summary : undefined}>{agent.name}</span>
          {waitingAt && !st.stale && (
            <span
              className="hidden md:inline flex-shrink-0 text-[10px] uppercase tracking-wide px-1 py-0.5 rounded bg-amber-500/20 text-amber-300"
              title="Stopped on a question or permission prompt. Open it to answer."
            >
              needs you{waitLabel}
            </span>
          )}
          {st.stale && (
            <span
              className="hidden md:inline flex-shrink-0 text-[10px] uppercase tracking-wide px-1 py-0.5 rounded bg-amber-500/15 text-amber-300"
              title={`${agent.host_name || 'Host'} is not answering — this is the last state we could see`}
            >
              unresponsive
            </span>
          )}
        </div>
        {flagged && (
          <div className="flex items-center gap-1 text-xs text-amber-300/90 min-w-0">
            <span className="line-clamp-2 md:block md:truncate" title={`${flagged.summary}${flagged.todo ? `\n\nTo do: ${flagged.todo}` : ''}`}>
              {flagged.reason || 'needs a look'}{flagged.todo ? ` — ${flagged.todo}` : ''}
            </span>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); dismissShepherdFlag(agent.id); }}
              className="hidden md:block flex-shrink-0 md:px-1 rounded text-gray-500 hover:text-gray-200 hover:bg-gray-700"
              title="Dismiss: not needed. It comes back only if the agent stops somewhere new."
              aria-label="Dismiss flag"
            >×</button>
          </div>
        )}
        {/* Phones: the state word leads line two; the rest truncates after it. */}
        <div className="md:hidden text-xs text-gray-500 truncate">
          <span className={`font-medium ${stateWord.c}`}>{stateWord.t}</span>
          {showProject && agent.project_name && (
            <><span className="text-gray-600"> · </span><span className="text-gray-400">{agent.project_name}</span></>
          )}
          {agent.host_ssh_target && (
            <><span className="text-gray-600"> · </span><span className="text-gray-400">{agent.host_name}</span></>
          )}
          {agent.screen_session && agent.screen_session !== agent.name && (
            <><span className="text-gray-600"> · </span><span className="font-mono">{agent.screen_session}</span></>
          )}
        </div>
        {(agent.screen_session || (showProject && agent.project_name)) && (
          <div className="hidden md:block text-xs text-gray-500 truncate">
            {showProject && agent.project_name && (
              <span className="text-gray-400">{agent.project_name}</span>
            )}
            {showProject && agent.project_name && agent.screen_session && (
              <span className="text-gray-600"> · </span>
            )}
            {agent.screen_session && <span className="font-mono">{agent.screen_session}</span>}
            {/* The host lives on the metadata line, not beside the name: a fixed
                "garage-wsl" badge on the title line left barely 35px for the name on
                a 390px phone, truncating every agent to "qu…"/"ra…" — unusable for
                telling them apart. Identity first, context second. */}
            {agent.host_ssh_target && (
              <>
                <span className="text-gray-600"> · </span>
                <span className="text-gray-400" title={agent.host_ssh_target}>{agent.host_name}</span>
              </>
            )}
          </div>
        )}
      </div>

      {/* Actions */}
      <div className="flex items-center md:gap-2">
          {Star}
        {/* Start only. Stop lives in the ⋯ menu: it used to be the same button in
            the same place, directly beside the chat and terminal icons, so the
            click that opens an agent and the click that kills its session landed a
            few pixels apart. Starting is harmless and worth one click; stopping
            discards whatever is unsent in the composer and interrupts a turn. */}
        {!isRunning && (
          <button
            onClick={handleStart}
            disabled={loading || !agent.screen_session}
            className="min-h-[44px] md:min-h-0 px-3 py-1 mr-1 md:mr-0 text-xs font-medium rounded transition-colors disabled:opacity-50
                       bg-green-600/20 text-green-400 hover:bg-green-600/30"
          >
            {loading ? '...' : 'Start'}
          </button>
        )}

        {/* Chat button (Claude agents only) */}
        {agent.screen_session && hasChatView(provider) && (
          <button
            onClick={handleOpenChat}
            className="hidden md:flex items-center justify-center md:p-1.5 text-gray-400 hover:text-white hover:bg-gray-600 rounded transition-colors"
            title="Open chat view"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                    d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
            </svg>
          </button>
        )}

        {/* Terminal button */}
        {agent.screen_session && (
          <button
            onClick={handleOpenTerminal}
            className="hidden roomy:flex w-11 h-11 md:w-auto md:h-auto items-center justify-center md:p-1.5 text-gray-400 hover:text-white hover:bg-gray-600 rounded transition-colors"
            title="Open terminal"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                    d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
            </svg>
          </button>
        )}

        {/* Menu button */}
        <div className="relative">
          <button
            onClick={() => setShowMenu(!showMenu)}
            title={isRunning ? 'More — stop, delete' : 'More — delete'}
            className="w-11 h-11 md:w-auto md:h-auto flex items-center justify-center md:p-1.5 text-gray-400 hover:text-white hover:bg-gray-600 rounded transition-colors"
          >
            <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
              <circle cx="12" cy="6" r="1.5" />
              <circle cx="12" cy="12" r="1.5" />
              <circle cx="12" cy="18" r="1.5" />
            </svg>
          </button>

          {showMenu && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setShowMenu(false)} />
              <div className="absolute right-0 top-full mt-1 w-44 md:w-36 bg-gray-800 border border-gray-700 rounded-lg shadow-lg z-20 py-1">
                {agent.screen_session && (
                  <button onClick={() => { setShowMenu(false); handleOpenTerminal(); }}
                    className="roomy:hidden w-full px-3 py-2.5 text-left text-sm text-gray-200 hover:bg-gray-700">Open terminal</button>
                )}
                {flagged && (
                  <button onClick={() => { setShowMenu(false); dismissShepherdFlag(agent.id); }}
                    className="md:hidden w-full px-3 py-2.5 text-left text-sm text-gray-200 hover:bg-gray-700">Dismiss flag</button>
                )}
                {/* Phones: favourite lives here rather than as a 22px star beside chat. */}
                <button
                  onClick={() => { setShowMenu(false); toggleAgentFavorite(agent.id, !isFav); }}
                  className="md:hidden w-full px-3 py-2.5 text-left text-sm text-gray-200 hover:bg-gray-700"
                >
                  {isFav ? '★ Unpin from favorites' : '☆ Pin to favorites'}
                </button>
                <div className="md:hidden my-1 border-t border-gray-700" />
                {isRunning && (
                  <button
                    onClick={() => { setShowMenu(false); handleStop(); }}
                    disabled={loading || !agent.screen_session}
                    className="w-full px-3 py-2.5 md:py-2 text-left text-sm text-amber-300 hover:bg-gray-700 disabled:opacity-50"
                  >
                    {loading ? 'Stopping…' : 'Stop'}
                  </button>
                )}
                {user?.role === 'admin' && provider !== 'shell' && (
                  <button
                    onClick={() => { setShowMenu(false); handleGithub(); }}
                    disabled={loading}
                    className="w-full px-3 py-2.5 md:py-2 text-left text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-50"
                  >
                    GitHub repo…
                  </button>
                )}
                <div className="my-1 border-t border-gray-700" />
                <button
                  onClick={() => {
                    setShowMenu(false);
                    setShowConfirm(true);
                  }}
                  className="w-full px-3 py-2.5 md:py-2 text-left text-sm text-red-400 hover:bg-gray-700"
                >
                  Delete
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Delete confirmation modal */}
      {showConfirm && (
        <>
          <div className="fixed inset-0 bg-black/50 z-40" onClick={() => setShowConfirm(false)} />
          <div className="fixed inset-0 flex items-center justify-center z-50 p-4">
            <div className="bg-gray-800 rounded-lg p-6 max-w-sm w-full shadow-xl">
              <h4 className="text-lg font-semibold text-white mb-2">Delete {provider === 'shell' ? 'Shell' : 'Agent'}?</h4>
              <p className="text-gray-400 mb-4">
                This will delete "{agent.name}". This cannot be undone.
              </p>
              <div className="flex gap-2 justify-end">
                <button
                  onClick={() => setShowConfirm(false)}
                  className="px-4 py-2 bg-gray-600 hover:bg-gray-700 text-white rounded transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={handleDelete}
                  className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded transition-colors"
                >
                  Delete
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export default AgentRow;
