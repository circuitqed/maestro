import React, { useEffect, useRef, useCallback, useState } from 'react';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import { useApp } from '../context/AppContext';
import useMediaQuery, { useCompactLayout, SPLIT_QUERY } from '../hooks/useMediaQuery';
import AgentSidebar, { SIDEBAR_WIDTH } from './AgentSidebar';
import Header from './Header';
import Dashboard from './Dashboard';
import TerminalPanel from './TerminalPanel';
import TerminalModal from './TerminalModal';
import SwarmPanel from './SwarmPanel';

function Layout() {
  const { terminalOpen, activeTerminal, closeTerminal, activeSwarm, closeSwarm, panelFocus, dashboardView } = useApp();
  const isMobile = useCompactLayout();
  const terminalRef = useRef(null);
  // Wide touch screens show the agent list beside the open agent; it can be put away
  // for a full-width terminal, and stays as last left.
  const canSplit = useMediaQuery(SPLIT_QUERY);
  const [listShown, setListShown] = useState(() => localStorage.getItem('maestro.splitList') !== '0');
  const toggleList = () => setListShown((v) => { localStorage.setItem('maestro.splitList', v ? '0' : '1'); return !v; });
  // Compact: the dashboard's tabs render inside the header bar (one bar, not two).
  const [tabSlot, setTabSlot] = useState(null);

  // One slot, two tenants: whichever was opened last is on top, and the other is
  // parked rather than closed. Closing the one on top reveals the parked one -- which
  // is what makes "Open session" on a stuck worker safe to click, since the swarm you
  // were reading comes back when you are done looking at the pane.
  const terminalAvailable = terminalOpen && !!activeTerminal;
  const swarmAvailable = !!activeSwarm;
  const swarmShown = swarmAvailable && (panelFocus === 'swarm' || !terminalAvailable);
  const terminalShown = !swarmShown && terminalAvailable;
  const slotFilled = swarmShown || terminalShown;

  // Global keyboard capture - focus terminal when typing
  const handleGlobalKeyDown = useCallback((e) => {
    // Don't capture if terminal is closed, or if the swarm panel has the slot — its
    // buttons and scroll must not have every keystroke stolen by a hidden xterm.
    if (!terminalOpen || !activeTerminal || swarmShown) return;

    // Only capture for the terminal view (chat has its own textarea)
    if (activeTerminal.mode && activeTerminal.mode !== 'terminal') return;

    // Don't capture if user is in an input field
    const activeElement = document.activeElement;
    const isInputField = activeElement && (
      activeElement.tagName === 'INPUT' ||
      activeElement.tagName === 'TEXTAREA' ||
      activeElement.tagName === 'SELECT' ||
      activeElement.isContentEditable
    );
    if (isInputField) return;

    // Don't capture modifier-only keys or special keys we want to preserve
    if (e.key === 'Tab' || e.key === 'Escape') return;
    if (e.ctrlKey || e.altKey || e.metaKey) {
      // Allow Ctrl+C, Ctrl+V etc to go to terminal
      if (!['c', 'v', 'a', 'z', 'x'].includes(e.key.toLowerCase())) {
        return;
      }
    }

    // Focus the terminal - it will handle the input
    if (terminalRef.current?.focus) {
      terminalRef.current.focus();
    }
  }, [terminalOpen, activeTerminal, swarmShown]);

  useEffect(() => {
    document.addEventListener('keydown', handleGlobalKeyDown);
    return () => document.removeEventListener('keydown', handleGlobalKeyDown);
  }, [handleGlobalKeyDown]);

  // Board view: an opened agent covers the board instead of splitting the screen, so
  // the board keeps its full width (four columns, not one) and coming back is one key.
  // Esc returns to the board unless it belongs to something else: the terminal (Esc
  // interrupts Claude there), or a composer with a draft (first Esc just leaves it).
  const boardOverlay = !isMobile && dashboardView === 'board' && terminalShown;
  useEffect(() => {
    if (!boardOverlay) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const el = document.activeElement;
      if (el && el.closest && el.closest('.xterm')) return;
      if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') && el.value) { el.blur(); return; }
      closeTerminal();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [boardOverlay, closeTerminal]);

  // Mobile layout with modal
  if (isMobile) {
    return (
      <div className="app-shell flex flex-col bg-gray-900">
        <Header tabSlotRef={setTabSlot} />
        <div className="flex-1 min-h-0 overflow-auto">
          <Dashboard tabSlot={tabSlot} />
        </div>
        {terminalShown && canSplit && listShown && (
          <AgentSidebar currentId={activeTerminal.agentId} onClose={closeTerminal} />
        )}
        {terminalShown && (
          <TerminalModal
            left={canSplit && listShown ? SIDEBAR_WIDTH : 0}
            onToggleList={canSplit ? toggleList : undefined}
            onClose={closeTerminal}
            agentId={activeTerminal.agentId}
            sessionName={activeTerminal.session}
            hostId={activeTerminal.hostId}
            mode={activeTerminal.mode}
          />
        )}
        {/* No TerminalModal equivalent for swarms: the panel is ordinary scrolling
            HTML, so it needs none of that component's keyboard-viewport arithmetic. */}
        {swarmShown && (
          <div className="fixed inset-0 z-50 flex flex-col bg-gray-900">
            <SwarmPanel swarmId={activeSwarm.id} onClose={closeSwarm} />
          </div>
        )}
      </div>
    );
  }

  if (boardOverlay) {
    return (
      <div className="app-shell flex flex-col bg-gray-900">
        <Header />
        <div className="flex-1 min-h-0 relative">
          <div className="h-full overflow-auto" aria-hidden="true">
            <Dashboard />
          </div>
          <div
            className="absolute inset-0 z-40 bg-black/60 p-3 lg:p-6 flex"
            onMouseDown={(e) => { if (e.target === e.currentTarget) closeTerminal(); }}
          >
            <div className="flex-1 min-w-0 flex flex-col bg-gray-900 rounded-lg border border-gray-700 shadow-2xl overflow-hidden" role="dialog" aria-modal="true">
              <TerminalPanel
                ref={terminalRef}
                agentId={activeTerminal.agentId}
                sessionName={activeTerminal.session}
                hostId={activeTerminal.hostId}
                mode={activeTerminal.mode}
                onClose={closeTerminal}
              />
            </div>
          </div>
          <div className="absolute bottom-1 left-1/2 -translate-x-1/2 z-50 text-[11px] text-gray-500 pointer-events-none">Esc or click outside to return to the board</div>
        </div>
      </div>
    );
  }

  // Desktop layout with resizable panel
  return (
    <div className="app-shell flex flex-col bg-gray-900">
      <Header />
      {slotFilled ? (
        <PanelGroup direction="horizontal" className="flex-1 min-h-0">
          <Panel defaultSize={35} minSize={20} className="overflow-hidden">
            <div className="h-full overflow-auto">
              <Dashboard />
            </div>
          </Panel>
          <PanelResizeHandle className="w-2 [@media(pointer:coarse)]:w-4 bg-gray-700 hover:bg-primary-500 cursor-col-resize transition-colors flex items-center justify-center group">
            <div className="w-1 h-8 bg-gray-600 group-hover:bg-primary-400 rounded-full transition-colors" />
          </PanelResizeHandle>
          <Panel defaultSize={65} minSize={30} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden' }}>
            {swarmShown ? (
              <SwarmPanel swarmId={activeSwarm.id} onClose={closeSwarm} />
            ) : (
              <TerminalPanel
                ref={terminalRef}
                agentId={activeTerminal.agentId}
                sessionName={activeTerminal.session}
                hostId={activeTerminal.hostId}
                mode={activeTerminal.mode}
                onClose={closeTerminal}
              />
            )}
          </Panel>
        </PanelGroup>
      ) : (
        <div className="flex-1 min-h-0 overflow-auto">
          <Dashboard />
        </div>
      )}
    </div>
  );
}

export default Layout;
