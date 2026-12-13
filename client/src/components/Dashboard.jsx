import React, { useState, useEffect } from 'react';
import IdeaBox from './IdeaBox';
import StatusDigest from './StatusDigest';
import { useApp } from '../context/AppContext';
import ProjectCard from './ProjectCard';
import AgentRow from './AgentRow';
import HostsView from './HostsView';
import BoardView from './BoardView';
import EmailBoard from './EmailBoard';
import { SecretRequests } from './Secrets';
import { useSignins, SigninCards } from './Signins';
import { isUnresponsive } from '../lib/agentState';
import AddAgentForm from './AddAgentForm';
import SwarmRow from './SwarmRow';
import SwarmApprovalCard from './SwarmApprovalCard';
import AuthorizationRequestCard from './AuthorizationRequestCard';
import { useCompactLayout } from '../hooks/useMediaQuery';

// Collapsible section component
function Section({ title, count, defaultCollapsed = false, children, variant = 'default' }) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);

  if (count === 0) return null;

  const variantStyles = {
    default: 'text-gray-400',
    active: 'text-blue-400',
    idle: 'text-green-400',
    stopped: 'text-gray-500',
    waiting: 'text-amber-400',
  };

  return (
    <div className="mb-4 md:mb-6">
      <button
        onClick={() => setCollapsed(!collapsed)}
        aria-expanded={!collapsed}
        className="flex items-center gap-2 mb-1 md:mb-3 py-2 pr-4 -my-1.5 md:py-0 md:pr-0 md:my-0 group"
      >
        <svg
          className={`w-4 h-4 text-gray-500 transition-transform ${collapsed ? '' : 'rotate-90'}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
        </svg>
        <span className={`text-sm font-medium ${variantStyles[variant]}`}>
          {title}
        </span>
        <span className="text-xs text-gray-600">({count})</span>
      </button>
      {!collapsed && children}
    </div>
  );
}

// Row order is re-sorted at most this often, and never this soon after a touch.
const RESORT_MS = 30 * 1000;
const INTERACT_HOLD_MS = 4 * 1000;

function Dashboard() {
  const { dashboardView: view, setDashboardView: setView, projects, agents, createProject, agentStates, agentWaiting, shepherd, loadAgents, swarms, swarmAuths, user, projectsLoaded, agentsLoaded } = useApp();
  // Search across every agent and project. With ~100 agents the sections are too long
  // to scan; a query replaces them with one ranked list. "/" focuses it, Esc clears.
  const [query, setQuery] = useState('');
  const searchRef = React.useRef(null);
  // Phones show search as an icon; the field opens on demand (and stays while it has text).
  const [searchOpen, setSearchOpen] = useState(false);
  const [digestOpen, setDigestOpen] = useState(false);
  const compact = useCompactLayout();
  useEffect(() => {
    if (searchOpen && searchRef.current) searchRef.current.focus();
  }, [searchOpen]);
  // The digest's phone toggle is in the header bar (Header.jsx), which has room; the tab
  // row does not, at 377px, with five tabs, search and add.
  useEffect(() => {
    const toggle = () => setDigestOpen((o) => !o);
    window.addEventListener('maestro:digest', toggle);
    return () => window.removeEventListener('maestro:digest', toggle);
  }, []);
  useEffect(() => {
    const onKey = (e) => {
      const t = e.target;
      const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
      if (e.key === '/' && !typing) { e.preventDefault(); setSearchOpen(true); searchRef.current && searchRef.current.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const orderSnapRef = React.useRef({ keys: new Map(), at: 0 });
  const lastInteractRef = React.useRef(0);
  useEffect(() => {
    const mark = () => { lastInteractRef.current = Date.now(); };
    const opts = { capture: true, passive: true };
    ['pointerdown', 'pointerup', 'touchstart', 'touchmove', 'wheel', 'scroll'].forEach((t) => window.addEventListener(t, mark, opts));
    return () => ['pointerdown', 'pointerup', 'touchstart', 'touchmove', 'wheel', 'scroll'].forEach((t) => window.removeEventListener(t, mark, opts));
  }, []);
  const [showAddProject, setShowAddProject] = useState(false);
  const [showAddAgent, setShowAddAgent] = useState(false);
  const [newProject, setNewProject] = useState({ name: '', path: '', description: '' });
  const [error, setError] = useState('');

  // Persist view preference
  useEffect(() => {
    localStorage.setItem('dashboardView', view);
  }, [view]);

  // Re-render periodically so the "recently active" window stays current even
  // when nothing else changes (e.g. an idle agent crossing the 10-min mark).
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(id);
  }, []);

  // Agents asking Dave to finish a browser login (maestro-signin). Admin-only route.
  const { pending: signins, reload: reloadSignins } = useSignins(user?.role === 'admin');

  // Refresh the agent list (fresh status + sort timestamps) whenever any agent
  // changes state on the notifications socket — keeps the tab live in realtime.
  useEffect(() => {
    const t = setTimeout(() => loadAgents(), 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentStates]);

  // Activity classification. Prefer the realtime busy/idle from the notifications
  // socket, falling back to the last-fetched DB status. An agent is "active" if
  // it's working now OR interacted within the last 10 minutes (recent agent
  // response or user input) — i.e. still in an active conversation.
  const RECENT_ACTIVE_MS = 10 * 60 * 1000;
  const tsOf = (v) => (v ? new Date(v).getTime() : 0);
  // A project whose agents have never been started is filed under "Stopped", which is
  // collapsed by default — so a project vanishes the moment you create it, and looks
  // like it was never made. Keep a new one on screen while you are still setting it up.
  const NEW_PROJECT_MS = 10 * 60 * 1000;
  const createdMs = (v) => {
    if (!v) return 0;
    // SQLite CURRENT_TIMESTAMP is "YYYY-MM-DD HH:MM:SS" in UTC with no zone. new Date()
    // reads that as LOCAL time, which for anyone west of UTC puts it hours in the
    // future — and "created in the future" would read as new for the rest of the day.
    const s = typeof v === 'string' && !/[TZ]/.test(v) ? `${v.replace(' ', 'T')}Z` : v;
    const t = new Date(s).getTime();
    return Number.isNaN(t) ? 0 : t;
  };
  const isNewProject = (p) => {
    const t = createdMs(p && p.created_at);
    return t > 0 && Date.now() - t < NEW_PROJECT_MS;
  };
  const liveStatus = (a) => {
    const live = agentStates[a.id];
    return live === 'busy' || live === 'idle' ? live : a.status;
  };
  const lastActivity = (a) => Math.max(tsOf(a.last_seen_at), tsOf(a.last_user_at));
  const bucket = (a) => {
    // Its host is not answering, so every other signal about it is stale. It must
    // not land in "Ready" -- that section is collapsed by default, which is how
    // eight dead agents came to be filed under a heading claiming they were fine.
    if (isUnresponsive(a)) return 'unresponsive';
    if (agentWaiting && agentWaiting[a.id]) return 'waiting';
    // Flagged by the shepherd: idle, but a model read says it is waiting on Dave or stuck.
    if (shepherd && shepherd[a.id] && shepherd[a.id].flag && liveStatus(a) !== 'stopped') return 'waiting';
    const s = liveStatus(a);
    if (s === 'stopped') return 'stopped';
    if (s === 'busy' || s === 'running') return 'active';
    if (now - lastActivity(a) < RECENT_ACTIVE_MS) return 'active';
    return 'idle';
  };

  const handleAddProject = async (e) => {
    e.preventDefault();
    setError('');
    try {
      await createProject(newProject);
      setNewProject({ name: '', path: '', description: '' });
      setShowAddProject(false);
    } catch (err) {
      setError(err.message);
    }
  };

  // Nothing else re-renders when the new-project window simply lapses, so tick while
  // any project is still inside it — then stop, rather than polling forever.
  const [, setNewTick] = useState(0);
  useEffect(() => {
    if (!projects.some(isNewProject)) return undefined;
    const t = setInterval(() => setNewTick((n) => n + 1), 30000);
    return () => clearInterval(t);
  });

  // Group agents by project for projects view
  const projectAgents = {};
  agents.forEach((agent) => {
    if (agent.project_id) {
      if (!projectAgents[agent.project_id]) {
        projectAgents[agent.project_id] = [];
      }
      projectAgents[agent.project_id].push(agent);
    }
  });

  // Categorize projects by their agents' activity (same rules as agents)
  const getProjectActivity = (project) => {
    if (isNewProject(project)) return 'active';
    const buckets = (projectAgents[project.id] || []).map(bucket);
    if (buckets.includes('active') || buckets.includes('waiting')) return 'active';
    if (buckets.includes('idle')) return 'idle';
    return 'stopped';
  };

  const activeProjects = projects.filter((p) => getProjectActivity(p) === 'active');
  const idleProjects = projects.filter((p) => getProjectActivity(p) === 'idle');
  const stoppedProjects = projects.filter((p) => getProjectActivity(p) === 'stopped');

  // Within each group, sort by most-recent agent response (last_seen_at), then
  // most-recent user input (last_user_at) -- but from a SNAPSHOT of those times, not
  // the live ones. last_seen_at moves on every agent reply, so live-sorted rows swapped
  // places under your finger and a tap landed on the neighbour. The snapshot is
  // retaken at most every 30 s, never within 4 s of a touch, click or scroll, and
  // otherwise only when an agent appears that it has not seen.
  const sortKey = (a) => [tsOf(a.last_seen_at), tsOf(a.last_user_at)];
  const snap = orderSnapRef.current;
  const nowMs = Date.now();
  const quiet = nowMs - lastInteractRef.current > INTERACT_HOLD_MS;
  const unseen = agents.some((a) => !snap.keys.has(a.id));
  if (quiet && (unseen || nowMs - snap.at > RESORT_MS)) {
    snap.keys = new Map(agents.map((a) => [a.id, sortKey(a)]));
    snap.at = nowMs;
  }
  const keyOf = (a) => snap.keys.get(a.id) || sortKey(a);
  const byRecency = (a, b) => {
    const ka = keyOf(a); const kb = keyOf(b);
    return (kb[0] - ka[0]) || (kb[1] - ka[1]) || (a.name || '').localeCompare(b.name || '');
  };
  // Swarms. A pending one is a DECISION, so it renders as the approval card at the
  // top and gets no row — the same swarm in two places would read as two swarms.
  const pendingSwarms = (swarms || []).filter((s) => s.state === 'pending_approval');
  // A finished swarm stays on screen for a while: its results are read from the panel
  // this row opens, and a swarm that vanishes the second it completes takes them with
  // it. Server-computed seconds, never a parsed timestamp (see swarmFormat.js).
  // Two minutes, not fifteen: fifteen reads as "it will not go away", which is how
  // it was reported. A COMPLETED swarm lingers briefly because its results are read
  // from the panel this row opens. A CANCELLED one does not linger at all -- there
  // is nothing to read, and leaving it in Active makes the button look broken.
  const SWARM_LINGER_S = 2 * 60;
  const dismissed = (s) => ['cancelled', 'halted'].includes(s.state);
  const activeSwarms = (swarms || [])
    .filter((s) => s.state !== 'pending_approval')
    .filter((s) => !dismissed(s))
    .filter((s) => !s.finished || (s.finishedAgoS !== null && s.finishedAgoS < SWARM_LINGER_S))
    // Oldest first, which is a stable order: a new swarm is appended below the ones
    // already on screen instead of shoving them down under the cursor on a poll.
    .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));

  // Finished and cancelled swarms, out of the way but not gone: results, costs and
  // the event log stay reachable from these rows.
  const finishedSwarms = (swarms || [])
    .filter((s) => s.state !== 'pending_approval')
    .filter((s) => dismissed(s) || (s.finished && (s.finishedAgoS === null || s.finishedAgoS >= SWARM_LINGER_S)))
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
    .slice(0, 20);

  // Pinned agents come out of the normal buckets entirely: showing one both under
  // Favorites and under Active reads as a duplicate row, and the whole point is
  // that the few you are working with stop sliding down the list.
  // Waiting on a question comes out of every other list, favourites included: it is
  // the one state that needs Dave, and it was invisible under a calm "idle".
  const waitingSince = (a) => tsOf((agentWaiting && agentWaiting[a.id]) || (shepherd && shepherd[a.id] && shepherd[a.id].flagged_since));
  const waitingAgents = agents.filter((a) => bucket(a) === 'waiting').sort((x, y) => waitingSince(x) - waitingSince(y));
  const favoriteAgents = agents.filter((a) => a.favorite && bucket(a) !== 'waiting').sort(byRecency);
  const notFav = (a) => !a.favorite;
  const activeAgents = agents.filter((a) => notFav(a) && bucket(a) === 'active').sort(byRecency);
  const idleAgents = agents.filter((a) => notFav(a) && bucket(a) === 'idle').sort(byRecency);
  const stoppedAgents = agents.filter((a) => notFav(a) && bucket(a) === 'stopped').sort(byRecency);
  const unresponsiveAgents = agents.filter((a) => notFav(a) && bucket(a) === 'unresponsive').sort(byRecency);

  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searching = terms.length > 0 && view !== 'hosts' && view !== 'board' && view !== 'email';
  const boardFilter = terms.length > 0 && view === 'board';
  // Every term must appear somewhere; a hit in the name ranks above a hit elsewhere.
  const agentHay = (a) => [
    a.name, a.screen_session, a.project_name, a.host_name, a.working_dir,
    a.config && a.config.spawnedFrom, a.config && a.config.url,
  ].filter(Boolean).join(' \n ').toLowerCase();
  const score = (name, hay) => {
    if (!terms.every((t) => hay.includes(t))) return -1;
    const n = String(name || '').toLowerCase();
    return terms.reduce((acc, t) => acc + (n.startsWith(t) ? 3 : n.includes(t) ? 2 : 0), 0);
  };
  const agentHits = (searching || boardFilter)
    ? agents.map((a) => [a, score(a.name, agentHay(a))]).filter(([, sc]) => sc >= 0)
        .sort((x, y) => y[1] - x[1] || byRecency(x[0], y[0])).map(([a]) => a)
    : [];
  const projectHits = searching
    ? projects.map((p) => [p, score(p.name, [p.name, p.description, p.path].filter(Boolean).join(' ').toLowerCase())])
        .filter(([, sc]) => sc >= 0).sort((x, y) => y[1] - x[1]).map(([p]) => p)
    : [];

  return (
    <div className="flex-1 overflow-auto p-3 md:p-6">
      {/* Header with view toggle. On phones it is ONE row: the tabs, then icons for
          search and add (the field opens under the tabs when asked for). It was two
          rows plus padding, 142px, which with the cards below pushed the first agent off
          the first screen. Desktop keeps the labelled field and button. */}
      <div className="flex flex-wrap items-center justify-between gap-y-2 md:gap-y-3 mb-3 md:mb-6">
        <div className="flex items-center md:gap-1 bg-gray-800 rounded-lg p-0.5 md:p-1 min-w-0">
          {[
            ['projects', 'Projects'], ['agents', 'Agents'], ['board', 'Board'], ['hosts', 'Hosts'],
            ...(user?.role === 'admin' ? [['email', 'Email']] : []),
          ].map(([v, label]) => (
            <button
              key={v}
              onClick={() => setView(v)}
              aria-pressed={view === v}
              className={`px-1.5 min-[400px]:px-2 md:px-4 h-10 md:h-auto md:py-2 text-xs min-[420px]:text-[13px] md:text-sm font-medium rounded-md transition-colors ${
                view === v
                  ? 'bg-primary-600 text-white'
                  : 'text-gray-400 hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Phones: search and add as icons on the tab row. */}
        <div className="md:hidden ml-auto flex items-center">
          {view !== 'hosts' && view !== 'email' && (
            <button
              type="button"
              onClick={() => { if (searchOpen && !query) setSearchOpen(false); else setSearchOpen(true); }}
              aria-expanded={searchOpen || !!query}
              aria-label="Search agents and projects"
              title="Search"
              className={`w-10 h-10 flex items-center justify-center rounded-md transition-colors ${searchOpen || query ? 'text-white bg-gray-700' : 'text-gray-400 hover:text-white'}`}
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 11A6 6 0 115 11a6 6 0 0112 0z" />
              </svg>
            </button>
          )}
          {(view === 'projects' || view === 'agents') && (
            <button
              type="button"
              onClick={() => (view === 'projects' ? setShowAddProject(!showAddProject) : setShowAddAgent(!showAddAgent))}
              aria-label={view === 'projects' ? 'Add Project' : 'Add Agent'}
              title={view === 'projects' ? 'Add Project' : 'Add Agent'}
              className="ml-0.5 w-10 h-10 flex items-center justify-center rounded-md bg-primary-600 hover:bg-primary-700 text-white transition-colors"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M12 5v14M5 12h14" />
              </svg>
            </button>
          )}
        </div>

        {view !== 'hosts' && view !== 'email' && (
          <div className={`relative order-last basis-full sm:order-none sm:basis-auto sm:flex-1 sm:mx-2 md:mx-3 min-w-0 md:max-w-md ${
            searchOpen || query ? '' : 'hidden md:block'
          }`}>
            <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 11A6 6 0 115 11a6 6 0 0112 0z" />
            </svg>
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') { setQuery(''); setSearchOpen(false); e.currentTarget.blur(); } }}
              onBlur={() => { if (!query) setSearchOpen(false); }}
              placeholder="Search agents and projects  ( / )"
              aria-label="Search agents and projects"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="maestro-search w-full rounded-md bg-gray-800 border border-gray-700 pl-8 pr-10 py-2 md:py-1.5 text-base md:text-sm text-gray-100 placeholder-gray-500 focus:outline-none focus:border-primary-500"
            />
            {query && (
              // Our own clear button: the native one is hidden (index.css) because iOS
              // barely shows it and desktop draws it in a colour that ignores the theme.
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { setQuery(''); searchRef.current && searchRef.current.focus(); }}
                aria-label="Clear search"
                title="Clear search (Esc)"
                className="absolute right-0 top-0 h-full w-10 flex items-center justify-center text-gray-400 hover:text-gray-100"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            )}
          </div>
        )}

        {view === 'projects' && (
          <button
            onClick={() => setShowAddProject(!showAddProject)}
            className="hidden md:block px-3 py-1.5 bg-primary-600 hover:bg-primary-700 text-white text-sm
                       font-medium rounded transition-colors"
          >
            + Add Project
          </button>
        )}
        {view === 'agents' && (
          <button
            onClick={() => setShowAddAgent(!showAddAgent)}
            className="hidden md:block px-3 py-1.5 bg-primary-600 hover:bg-primary-700 text-white text-sm
                       font-medium rounded transition-colors"
          >
            + Add Agent
          </button>
        )}
        {/* Hosts has no global add button: a shell belongs to a specific machine,
            so the control lives on that host's card. */}
      </div>

      {/* Add Project Form */}
      {view === 'projects' && showAddProject && (
        <form onSubmit={handleAddProject} className="bg-gray-800 rounded-lg p-4 mb-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
            <input
              type="text"
              placeholder="Project name"
              value={newProject.name}
              onChange={(e) => setNewProject({ ...newProject, name: e.target.value })}
              className="px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white
                         focus:outline-none focus:ring-2 focus:ring-primary-500"
              required
            />
            <input
              type="text"
              placeholder="Path (optional)"
              value={newProject.path}
              onChange={(e) => setNewProject({ ...newProject, path: e.target.value })}
              className="px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white
                         focus:outline-none focus:ring-2 focus:ring-primary-500"
            />
            <input
              type="text"
              placeholder="Description (optional)"
              value={newProject.description}
              onChange={(e) => setNewProject({ ...newProject, description: e.target.value })}
              className="px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white
                         focus:outline-none focus:ring-2 focus:ring-primary-500"
            />
          </div>
          {error && <p className="text-red-400 text-sm mb-2">{error}</p>}
          <div className="flex gap-2">
            <button
              type="submit"
              className="px-4 py-2 bg-green-600 hover:bg-green-700 text-white text-sm rounded transition-colors"
            >
              Create
            </button>
            <button
              type="button"
              onClick={() => setShowAddProject(false)}
              className="px-4 py-2 bg-gray-600 hover:bg-gray-700 text-white text-sm rounded transition-colors"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Add Agent Form (Agents view only) */}
      {view === 'agents' && showAddAgent && (
        <div className="bg-gray-800 rounded-lg p-4 mb-4">
          <AddAgentForm
            onClose={() => setShowAddAgent(false)}
            showProjectSelector
            projects={projects}
          />
        </div>
      )}

      {/* New agent from one sentence (services/spawn.js). Admin only, like the route. */}
      {user?.role === 'admin' && <SecretRequests />}
      {user?.role === 'admin' && view !== 'email' && <IdeaBox />}
      {/* Phones: opened from an icon in the header bar; desktop: its own row, as before. */}
      {user?.role === 'admin' && view !== 'email' && <StatusDigest hidden={compact && !digestOpen} onClose={compact ? () => setDigestOpen(false) : undefined} />}

      {/* Envelope requests come FIRST, above pending swarms. An agent waiting on an
          envelope cannot spawn anything at all, so this is the more blocking of the
          two decisions -- and an agent that has been granted one stops producing the
          per-swarm cards below it. */}
      {(swarmAuths || []).map((auth) => (
        <AuthorizationRequestCard key={auth.id} auth={auth} />
      ))}

      {/* Swarms awaiting a human. Above the view toggle's content and in both views:
          a swarm is not a project and not an agent, it is money waiting on a decision,
          and the one thing it must not do is hide behind the tab you are not on. */}
      {pendingSwarms.map((swarm) => (
        <SwarmApprovalCard key={swarm.id} swarm={swarm} />
      ))}

      {/* Agents stopped on a prompt only a person can answer (permission, question,
          dialog). Above both views, never collapsed, oldest first: each one is
          blocked until someone opens it, and nothing else on the page says so. */}
      {(waitingAgents.length + signins.length) > 0 && view !== 'board' && view !== 'email' && (
        <Section title="Needs you" count={waitingAgents.length + signins.length} variant="waiting">
          {/* Sign-ins first: each is an agent that told us it is stuck until Dave logs in. */}
          {signins.length > 0 && <div className={waitingAgents.length ? 'mb-2' : ''}><SigninCards pending={signins} onDone={reloadSignins} /></div>}
          <div className="space-y-1.5 md:space-y-2">
            {waitingAgents.map((agent) => (
              <AgentRow key={agent.id} agent={agent} showProject />
            ))}
          </div>
        </Section>
      )}

      {/* Projects View */}
      {searching && (
        <div>
          {agentHits.length === 0 && projectHits.length === 0 && (
            <p className="text-sm text-gray-400">
              Nothing matches “{query.trim()}”. Search looks at agent and project names, sessions, machines, folders and the idea an agent was started from.
            </p>
          )}
          <Section title={`Agents matching \u201c${query.trim()}\u201d`} count={agentHits.length} variant="active">
            {agentHits.length ? (
              <div className="space-y-1.5 md:space-y-2">
                {agentHits.slice(0, 60).map((agent) => (
                  <AgentRow key={agent.id} agent={agent} showProject />
                ))}
                {agentHits.length > 60 && (
                  <p className="text-xs text-gray-500">{agentHits.length - 60} more; add a word to narrow it.</p>
                )}
              </div>
            ) : (
              <p className="text-sm text-gray-500">No agent matches. Search looks at names, sessions, projects, machines, folders and the idea an agent was started from.</p>
            )}
          </Section>
          {projectHits.length > 0 && (
            <Section title="Projects" count={projectHits.length} variant="idle">
              <div className="space-y-4">
                {projectHits.slice(0, 20).map((project) => (
                  <ProjectCard key={project.id} project={project} agents={projectAgents[project.id] || []} />
                ))}
              </div>
            </Section>
          )}
        </div>
      )}

      {view === 'projects' && !searching && (
        <div>
          {/* Active Projects */}
          <Section title="Active" count={activeProjects.length + activeSwarms.length} variant="active">
            {activeSwarms.length > 0 && (
              <div className="space-y-2 mb-4">
                {activeSwarms.map((swarm) => (
                  <SwarmRow key={swarm.id} swarm={swarm} />
                ))}
              </div>
            )}
            <div className="space-y-4">
              {activeProjects.map((project) => (
                <ProjectCard
                  key={project.id}
                  project={project}
                  agents={projectAgents[project.id] || []}
                />
              ))}
            </div>
          </Section>

          {/* Idle Projects */}
          <Section title="Ready" count={idleProjects.length} variant="idle" defaultCollapsed={activeProjects.length > 0}>
            <div className="space-y-4">
              {idleProjects.map((project) => (
                <ProjectCard
                  key={project.id}
                  project={project}
                  agents={projectAgents[project.id] || []}
                />
              ))}
            </div>
          </Section>

          {/* Stopped Projects */}
          <Section title="Stopped" count={stoppedProjects.length} variant="stopped" defaultCollapsed={true}>
            <div className="space-y-4">
              {stoppedProjects.map((project) => (
                <ProjectCard
                  key={project.id}
                  project={project}
                  agents={projectAgents[project.id] || []}
                />
              ))}
            </div>
          </Section>

          {projects.length === 0 && (
            <div className="text-center py-12 text-gray-500">
              {projectsLoaded ? 'No projects yet. Add one to get started.' : 'Loading projects…'}
            </div>
          )}
        </div>
      )}

      {/* Agents View */}
      {view === 'agents' && !searching && (
        <div>
          {/* A swarm belongs to the agent that launched it, so it nests UNDER that
              agent rather than floating at the top: a swarm is something an agent is
              doing, not a peer of it. Orphans -- spawner deleted, or not currently
              active -- fall back to the bottom so nothing is ever hidden. Workers
              themselves never appear here; they are cattle, not agents. */}
          {/* Favourites first. Status still shows on each row, so a stopped
              favourite is visible rather than filed away out of sight. */}
          <Section title="Favorites" count={favoriteAgents.length} variant="active">
            <div className="space-y-1.5 md:space-y-2">
              {favoriteAgents.map((agent) => (
                <AgentRow key={agent.id} agent={agent} showProject />
              ))}
            </div>
          </Section>
          
          <Section title="Active" count={activeAgents.length + activeSwarms.length} variant="active">
            <div className="space-y-1.5 md:space-y-2">
              {activeAgents.map((agent) => {
                const own = activeSwarms.filter((s) => s.spawner && s.spawner.id === agent.id);
                return (
                  <div key={agent.id} className="space-y-1">
                    <AgentRow agent={agent} showProject />
                    {own.length > 0 && (
                      // Indented behind a rail so ownership reads at a glance,
                      // without having to compare names between two rows.
                      <div className="ml-6 pl-3 border-l-2 border-violet-500/30 space-y-1">
                        {own.map((swarm) => <SwarmRow key={swarm.id} swarm={swarm} nested />)}
                      </div>
                    )}
                  </div>
                );
              })}
              {activeSwarms
                .filter((s) => !s.spawner || !activeAgents.some((a) => a.id === s.spawner.id))
                .map((swarm) => <SwarmRow key={swarm.id} swarm={swarm} />)}
            </div>
          </Section>

          {finishedSwarms.length > 0 && (
            <Section title="Swarms · finished" count={finishedSwarms.length} variant="idle" defaultCollapsed>
              <div className="space-y-1">
                {finishedSwarms.map((swarm) => <SwarmRow key={swarm.id} swarm={swarm} />)}
              </div>
            </Section>
          )}


          {/* Unresponsive: host not answering, so the state shown is only the last
              one we could observe. Deliberately NOT collapsible-by-default. */}
          {unresponsiveAgents.length > 0 && (
            <Section title="Unresponsive" count={unresponsiveAgents.length} variant="active">
              <div className="space-y-1.5 md:space-y-2">
                {unresponsiveAgents.map((agent) => (
                  <AgentRow key={agent.id} agent={agent} showProject />
                ))}
              </div>
            </Section>
          )}

          {/* Idle Agents */}
          <Section title="Ready" count={idleAgents.length} variant="idle" defaultCollapsed={activeAgents.length > 0}>
            <div className="space-y-1.5 md:space-y-2">
              {idleAgents.map((agent) => (
                <AgentRow key={agent.id} agent={agent} showProject />
              ))}
            </div>
          </Section>

          {/* Stopped Agents */}
          <Section title="Stopped" count={stoppedAgents.length} variant="stopped" defaultCollapsed={true}>
            <div className="space-y-1.5 md:space-y-2">
              {stoppedAgents.map((agent) => (
                <AgentRow key={agent.id} agent={agent} showProject />
              ))}
            </div>
          </Section>

          {agents.length === 0 && (
            <div className="text-center py-12 text-gray-500">
              {agentsLoaded ? 'No agents yet. Add one to get started.' : 'Loading agents…'}
            </div>
          )}
        </div>
      )}

      {view === 'board' && (
        <BoardView
          agents={boardFilter ? agentHits : agents}
          bucket={bucket}
          liveStatus={liveStatus}
          waitingSince={waitingSince}
        />
      )}

      {view === 'hosts' && <HostsView />}
      {view === 'email' && user?.role === 'admin' && <EmailBoard />}
    </div>
  );
}

export default Dashboard;
