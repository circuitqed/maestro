import React, { useEffect, useState, useCallback } from 'react';
import Terminal from './Terminal';
import ChatView from './ChatView';
import ModelBadge from './ModelBadge';
import ConnectionBadge from './ConnectionBadge';
import AccountBadge from './AccountBadge';
import UsageBadge from './UsageBadge';
import { useApp } from '../context/AppContext';

function ViewToggle({ mode, onChange }) {
  // Mobile-only component: 40px-tall segments, since this is the control you reach for
  // most in the header and it was 24px.
  const base = 'min-h-[40px] px-3.5 rounded text-sm transition-colors';
  return (
    <div className="flex items-center rounded-md bg-gray-700 p-0.5">
      <button
        type="button"
        onClick={() => mode !== 'terminal' && onChange('terminal')}
        className={`${base} ${mode === 'terminal' ? 'bg-gray-900 text-white' : 'text-gray-400 hover:text-white'}`}
      >
        Terminal
      </button>
      <button
        type="button"
        onClick={() => mode !== 'chat' && onChange('chat')}
        className={`${base} ${mode === 'chat' ? 'bg-gray-900 text-white' : 'text-gray-400 hover:text-white'}`}
      >
        Chat
      </button>
    </div>
  );
}

function TerminalModal({ agentId, sessionName, hostId, mode = 'terminal', onClose }) {
  // Must come first: agentBusy below reads these during render, and a const read
  // before its declaration is a TDZ crash — which is what white-screened mobile.
  const { setViewMode, sendAgentInput, agentStates, agents } = useApp();
  // Which model the chat is on, reported up by ChatView (see TerminalPanel).
  const [modelInfo, setModelInfo] = useState(null);
  // ChatView portals its "Messages only" toggle into the badge row, so it does not
  // float over the conversation on a phone.
  const [headerSlot, setHeaderSlot] = useState(null);
  const handleMeta = useCallback((info) => setModelInfo(info), []);
  // Live status beats the DB row, which lags a tick behind.
  const agentRow = (agents || []).find((a) => String(a.id) === String(agentId));
  const agentProvider = (agentRow && agentRow.config && agentRow.config.provider) || 'claude';
  const agentRunning = ['running', 'idle', 'busy'].includes(agentRow && agentRow.status);
  const agentBusy = (() => {
    const live = agentStates && agentStates[agentId];
    if (live) return live === 'busy';
    const row = (agents || []).find((a) => String(a.id) === String(agentId));
    return row ? row.status === 'running' || row.status === 'busy' : false;
  })();
  const openModelPicker = useCallback(() => {
    if (agentId == null) return;
    sendAgentInput(agentId, '/model').catch(() => {});
  }, [agentId, sendAgentInput]);
  const [viewport, setViewport] = useState(() => ({
    height: window.visualViewport?.height ?? window.innerHeight,
    offsetTop: window.visualViewport?.offsetTop ?? 0,
  }));

  // Prevent body scroll when modal is open
  useEffect(() => {
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, []);

  // Track the visual viewport so the modal follows the area above the mobile
  // keyboard. We need BOTH height and offsetTop: when the keyboard opens, iOS
  // scrolls the page and the visual viewport gains an offset — a fixed element
  // pinned to the layout-viewport top would otherwise slide off the top of the
  // screen, taking the input box with it.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;

    const update = () => setViewport({ height: vv.height, offsetTop: vv.offsetTop });
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);

  // A hardware keyboard on iOS (the iPhone Duo's) shows a one-line shortcut bar at the
  // bottom of the screen but does NOT shrink the visual viewport for it, so the composer
  // sat under the bar. When a text field here has focus on a touch screen and the
  // viewport has NOT shrunk (no on-screen keyboard took the space), keep --kb-bar clear
  // at the bottom. With the on-screen keyboard the viewport shrinks and this stays off.
  const [kbBar, setKbBar] = useState(false);
  useEffect(() => {
    if (!window.matchMedia?.('(pointer: coarse)').matches) return;
    const vv = window.visualViewport;
    const typing = () => {
      const el = document.activeElement;
      return !!el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && /^(text|search|url|email|)$/i.test(el.type)) || el.isContentEditable);
    };
    const check = () => {
      const shrunk = vv ? window.innerHeight - vv.height > 120 : false;
      setKbBar(typing() && !shrunk);
    };
    const later = () => setTimeout(check, 0);
    document.addEventListener('focusin', check);
    document.addEventListener('focusout', later);
    vv?.addEventListener('resize', check);
    return () => {
      document.removeEventListener('focusin', check);
      document.removeEventListener('focusout', later);
      vv?.removeEventListener('resize', check);
    };
  }, []);

  // Handle escape key
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed left-0 right-0 z-50 bg-gray-900 overflow-hidden"
      style={{ top: `calc(${viewport.offsetTop}px + var(--top-guard))`, height: `calc(${viewport.height}px - var(--top-guard)${kbBar ? ' - var(--kb-bar)' : ''})` }}
    >
      {/* Inner container fills the visible area above the keyboard */}
      <div className="flex flex-col h-full w-full overflow-hidden">
        {/* Header */}
        {/* Two lines on purpose. With the name and four badges on one line, the
            badges are flex-shrink-0 and the name was the only thing that could give,
            so on a phone it shrank to "em-…" -- the one thing you need to know which
            agent you are talking to. The name gets its own line; the badges wrap. */}
        <div className="px-3 pt-2 pb-2 bg-gray-800 border-b border-gray-700 space-y-1.5">
          <div className="flex items-center gap-2">
            <button
              onClick={onClose}
              className="p-2 -ml-1 text-gray-400 hover:text-white hover:bg-gray-700 rounded transition-colors flex-shrink-0"
              title="Close"
              aria-label="Close"
            >
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
            <span className="flex-1 min-w-0 text-white text-sm font-medium truncate" title={sessionName}>
              {(agentRow && agentRow.name) || sessionName}
            </span>
            {/* Switch agent without closing this one first: the ⌘K palette, which a phone can't summon by key. */}
            <button
              onClick={() => window.dispatchEvent(new Event('maestro:palette'))}
              className="p-2 text-gray-400 hover:text-white hover:bg-gray-700 rounded transition-colors flex-shrink-0"
              title="Open another agent"
              aria-label="Open another agent"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-5.2-5.2M17 10a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
            </button>
            {agentId != null && <div className="flex-shrink-0"><ViewToggle mode={mode} onChange={setViewMode} /></div>}
          </div>
          {mode === 'chat' && agentId != null && (
          <div className="flex flex-wrap items-center gap-1 pl-1">
            <ModelBadge
              info={modelInfo}
              provider={agentProvider}
              configuredModel={(agentRow && agentRow.config && agentRow.config.model) || null}
              className="flex-shrink-0"
              onClick={agentBusy ? undefined : openModelPicker}
              busy={agentBusy}
            />
            <ConnectionBadge hostId={hostId} />
            <AccountBadge agentId={agentId} hostId={hostId} provider={agentProvider} running={agentRunning} />
            <UsageBadge agentId={agentId} provider={agentProvider} />
            <div ref={setHeaderSlot} className="ml-auto flex-shrink-0" />
          </div>
          )}
        </div>

        {/* Body - terminal or chat */}
        <div className="flex-1 min-h-0 overflow-hidden">
          {mode === 'chat' ? (
            <ChatView key={agentId} agentId={agentId} session={sessionName} onMeta={handleMeta} headerSlot={headerSlot} />
          ) : (
            <Terminal sessionName={sessionName} hostId={hostId} />
          )}
        </div>
      </div>
    </div>
  );
}

export default TerminalModal;
