import { StoreSecretDialog } from './Secrets';
import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { useApp } from '../context/AppContext';
import UserManagement from './UserManagement';
import ChangePassword from './ChangePassword';
import HostManagement from './HostManagement';
import PlanUsage from './PlanUsage';
import WeeklyUsage from './WeeklyUsage';
import PushSettings from './PushSettings';
import { isUnresponsive } from '../lib/agentState';

// `tabSlotRef`: compact layout only. The dashboard's tabs render here, in place of the
// wordmark and counts, so a phone has one bar instead of two.
function Header({ tabSlotRef }) {
  const { logout, user, projects, agents, soundEnabled, toggleSound, requestPermission } = useApp();
  const [showMenu, setShowMenu] = useState(false);
  const [showUserManagement, setShowUserManagement] = useState(false);
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [showHostManagement, setShowHostManagement] = useState(false);
  const [showPlanUsage, setShowPlanUsage] = useState(false);
  const [showWeeklyUsage, setShowWeeklyUsage] = useState(false);
  const [showPush, setShowPush] = useState(false);
  const [showSecret, setShowSecret] = useState(false);

  // Counted on the DERIVED state. "(35 ready)" was counting agents on a host that
  // had stopped answering hours earlier -- the headline number was the most
  // confidently wrong thing on the page.
  const live = agents.filter((a) => !isUnresponsive(a));
  const runningAgents = live.filter((a) => a.status === 'running' || a.status === 'busy').length;
  const idleAgents = live.filter((a) => a.status === 'idle').length;
  const unresponsiveAgents = agents.length - live.length;

  return (
    <>
      <header className="bg-gray-800 border-b border-gray-700 pl-1.5 pr-1 md:px-4 py-1 md:py-3 flex items-center justify-between">
        {tabSlotRef && <div ref={tabSlotRef} className="flex-1 min-w-0 flex items-center" />}
        <div className={tabSlotRef ? 'hidden' : 'flex items-center gap-4'}>
          <h1 className="text-xl font-bold text-white">Maestro</h1>
          <div className="hidden sm:flex items-center gap-4 text-sm text-gray-400">
            <span>{projects.length} projects</span>
            <span className="text-gray-600">|</span>
            <span className="flex items-center gap-2">
              {agents.length} agents
              {runningAgents > 0 && (
                <span className="text-blue-400">({runningAgents} busy)</span>
              )}
              {idleAgents > 0 && (
                <span className="text-green-400">({idleAgents} ready)</span>
              )}
              {unresponsiveAgents > 0 && (
                <span className="text-amber-400" title="Their host is not answering, so their state is unknown">
                  ({unresponsiveAgents} unresponsive)
                </span>
              )}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-0.5 md:gap-2">
          {/* Sound toggle */}
          <button
            onClick={() => {
              toggleSound();
              requestPermission();
            }}
            className={`hidden roomy:block p-2.5 md:p-2 rounded transition-colors ${
              soundEnabled
                ? 'text-green-400 hover:text-green-300 hover:bg-gray-700'
                : 'text-gray-500 hover:text-gray-400 hover:bg-gray-700'
            }`}
            title={soundEnabled ? 'Sound notifications on' : 'Sound notifications off'}
          >
            {soundEnabled ? (
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                      d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
              </svg>
            ) : (
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                      d="M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                      d="M17 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2" />
              </svg>
            )}
          </button>

          {/* Quick open (⌘K) as a button: the way in on a phone, where there are no hotkeys. */}
          <button
            onClick={() => window.dispatchEvent(new Event('maestro:palette'))}
            title="Open an agent (⌘K)"
            aria-label="Open an agent"
            className="px-2.5 py-3 roomy:px-3 md:p-2 text-gray-400 hover:text-white hover:bg-gray-700 rounded transition-colors"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-5.2-5.2M17 10a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
          </button>

          {/* Phones: "What's been happening" (StatusDigest) opens from here; on desktop it
              is its own row on the dashboard. Dashboard.jsx listens for the event. */}
          {user?.role === 'admin' && (
            <button
              onClick={() => window.dispatchEvent(new Event('maestro:digest'))}
              title="What's been happening"
              aria-label="What's been happening"
              className="hidden roomy:block md:hidden p-3 text-gray-400 hover:text-white hover:bg-gray-700 rounded transition-colors"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h10M4 18h7" />
              </svg>
            </button>
          )}

          {user?.role === 'admin' && tabSlotRef && (
            <button
              onClick={() => window.dispatchEvent(new Event('maestro:newagent'))}
              title="New agent"
              aria-label="New agent"
              className="hidden roomy:block p-3 text-gray-400 hover:text-white hover:bg-gray-700 rounded transition-colors"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M12 5v14M5 12h14" />
              </svg>
            </button>
          )}

          {/* Quick ask (⌘J): one line to the orchestrator agent. The button is the way in on a phone. */}
          {user?.role === 'admin' && (
            <button
              onClick={() => window.dispatchEvent(new Event('maestro:quickask'))}
              title="Ask Maestro (⌘J)"
              aria-label="Ask Maestro"
              className="px-2.5 py-3 roomy:px-3 md:p-2 text-gray-400 hover:text-white hover:bg-gray-700 rounded transition-colors"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                      d="M8 10h8M8 14h5m-9 6l3-3h10a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v9a2 2 0 002 2" />
              </svg>
            </button>
          )}

          {/* User info + Menu */}
          <div className="relative">
            <button
              onClick={() => setShowMenu(!showMenu)}
               aria-label="Menu"
              className="flex items-center gap-2 px-2.5 py-3 roomy:px-3 md:p-2 text-gray-400 hover:text-white hover:bg-gray-700 rounded transition-colors"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                      d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
              </svg>
              {user && <span className="text-sm hidden md:inline">{user.username}</span>}
              <svg className="w-4 h-4 hidden md:block" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                      d="M19 9l-7 7-7-7" />
              </svg>
            </button>

            {showMenu && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setShowMenu(false)} />
                <div className="absolute right-0 mt-2 w-56 md:w-48 bg-gray-800 border border-gray-700 rounded-lg shadow-xl z-20">
                  {user && (
                    <div className="px-4 py-2 border-b border-gray-700">
                      <div className="text-sm text-white font-medium">{user.username}</div>
                      <div className="text-xs text-gray-400 capitalize">{user.role}</div>
                    </div>
                  )}
                  {/* Narrow phones: the bar has room for the tabs and three icons, so these
                      live here instead. */}
                  <div className="roomy:hidden border-b border-gray-700">
                    {[
                      ...(user?.role === 'admin' ? [
                        ['New agent', () => window.dispatchEvent(new Event('maestro:newagent'))],
                        ["What's been happening", () => window.dispatchEvent(new Event('maestro:digest'))],
                      ] : []),
                      [soundEnabled ? 'Turn sound off' : 'Turn sound on', () => { toggleSound(); requestPermission(); }],
                    ].map(([text, act]) => (
                      <button key={text} type="button" onClick={() => { setShowMenu(false); act(); }}
                        className="w-full px-4 py-2.5 text-left text-gray-200 hover:bg-gray-700 transition-colors">{text}</button>
                    ))}
                  </div>
                  {/* Not admin-gated: this is the only item in this menu that every
                      role can use, and its absence meant a non-admin could not change
                      their own password at all. */}
                  <button
                    onClick={() => {
                      setShowChangePassword(true);
                      setShowMenu(false);
                    }}
                    className="w-full px-4 py-2 text-left text-gray-300 hover:bg-gray-700 transition-colors flex items-center gap-2"
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                            d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
                    </svg>
                    Change password
                  </button>
                  {user?.role === 'admin' && (
                    <button
                      onClick={() => {
                        setShowUserManagement(true);
                        setShowMenu(false);
                      }}
                      className="w-full px-4 py-2 text-left text-gray-300 hover:bg-gray-700 transition-colors flex items-center gap-2"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                              d="M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197m13.5-9a2.25 2.25 0 11-4.5 0 2.25 2.25 0 014.5 0z" />
                      </svg>
                      Manage Users
                    </button>
                  )}
                  <button
                    onClick={() => {
                      setShowPlanUsage(true);
                      setShowMenu(false);
                    }}
                    className="w-full px-4 py-2 text-left text-gray-300 hover:bg-gray-700 transition-colors flex items-center gap-2"
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                            d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
                    </svg>
                    Plan usage
                  </button>
                  {user?.role === 'admin' && (
                    <button
                      onClick={() => {
                        setShowWeeklyUsage(true);
                        setShowMenu(false);
                      }}
                      className="w-full px-4 py-2 text-left text-gray-300 hover:bg-gray-700 transition-colors flex items-center gap-2"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                              d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                      </svg>
                      Weekly usage
                    </button>
                  )}
                  <button
                    onClick={() => {
                      setShowPush(true);
                      setShowMenu(false);
                    }}
                    className="w-full px-4 py-2 text-left text-gray-300 hover:bg-gray-700 transition-colors flex items-center gap-2"
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                            d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
                    </svg>
                    Phone notifications
                  </button>
                  {user?.role === 'admin' && (
                    <button
                      onClick={() => { setShowSecret(true); setShowMenu(false); }}
                      className="w-full px-4 py-2 text-left text-gray-300 hover:bg-gray-700 transition-colors flex items-center gap-2"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                              d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z" />
                      </svg>
                      Store a secret
                    </button>
                  )}
                  {user?.role === 'admin' && (
                    <button
                      onClick={() => {
                        setShowHostManagement(true);
                        setShowMenu(false);
                      }}
                      className="w-full px-4 py-2 text-left text-gray-300 hover:bg-gray-700 transition-colors flex items-center gap-2"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                              d="M5 12h14M5 12a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v4a2 2 0 01-2 2M5 12a2 2 0 00-2 2v4a2 2 0 002 2h14a2 2 0 002-2v-4a2 2 0 00-2-2m-2-4h.01M17 16h.01" />
                      </svg>
                      Manage Hosts
                    </button>
                  )}
                  <button
                    onClick={() => {
                      logout();
                      setShowMenu(false);
                    }}
                    className="w-full px-4 py-2 text-left text-gray-300 hover:bg-gray-700 rounded-b-lg transition-colors flex items-center gap-2"
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                            d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
                    </svg>
                    Logout
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </header>

      {/* Portalled to <body>: rendered here, these dialogs sat BEFORE the agent views in
          the DOM, so at equal z-index an open agent (the phone/Duo TerminalModal is
          fixed z-50 and comes later) painted over them. From the end of <body> they
          are last, and win every tie. */}
      {createPortal(
        <>
        {showChangePassword && (
          <ChangePassword onClose={() => setShowChangePassword(false)} />
        )}
        {showUserManagement && (
          <UserManagement onClose={() => setShowUserManagement(false)} />
        )}

        {showSecret && <StoreSecretDialog onClose={() => setShowSecret(false)} />}
        {showPlanUsage && (
          <PlanUsage onClose={() => setShowPlanUsage(false)} />
        )}
        {showWeeklyUsage && (
          <WeeklyUsage onClose={() => setShowWeeklyUsage(false)} />
        )}
        {showPush && <PushSettings onClose={() => setShowPush(false)} />}
        {showHostManagement && (
          <HostManagement onClose={() => setShowHostManagement(false)} />
        )}
        </>,
        document.body,
      )}
    </>
  );
}

export default Header;
