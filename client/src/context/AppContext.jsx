import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { useNotifications } from '../hooks/useNotifications';
import { registerServiceWorker } from '../lib/push';

const AppContext = createContext(null);

export function AppProvider({ children }) {
  const [authenticated, setAuthenticated] = useState(false);
  const [user, setUser] = useState(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [loading, setLoading] = useState(true);
  const [projects, setProjects] = useState([]);
  // False until the first /api/projects (and /api/agents) answer lands, so the
  // dashboard can say "Loading" instead of "No projects yet" for those seconds.
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [agents, setAgents] = useState([]);
  const [hosts, setHosts] = useState([]);
  const [activeTerminal, setActiveTerminal] = useState(null);
  const [loginInfo, setLoginInfo] = useState({ passwordLogin: true, googleEmail: null });
  const [terminalOpen, setTerminalOpen] = useState(false);
  // The dashboard's view (projects | agents | board | hosts). Here rather than in
  // Dashboard because Layout needs it: on the board an opened agent is a full-screen
  // overlay over the cards, not a side panel that squeezes them into one column.
  const [dashboardView, setDashboardView] = useState(() => localStorage.getItem('dashboardView') || 'projects');
  const [swarms, setSwarms] = useState([]);
  const [swarmGlobal, setSwarmGlobal] = useState(null);
  // Standing spend envelopes an agent has asked for and nobody has decided yet.
  // Separate from `swarms`: a swarm is work waiting to start, an authorization is
  // an agent asking for the headroom to start work for the next N hours at all.
  const [swarmAuths, setSwarmAuths] = useState([]);
  const [activeSwarm, setActiveSwarm] = useState(null);
  // The right-hand slot holds one thing at a time, but both the agent panel and the
  // swarm panel keep their own state. This says which of the two is on top; closing
  // it falls back to the other rather than emptying the slot, so opening a swarm to
  // check on it does not cost you the agent you were reading.
  const [panelFocus, setPanelFocus] = useState('terminal');

  // Notifications
  const {
    agentStates,
    agentWaiting,
    shepherdTick,
    soundEnabled,
    toggleSound,
    connected: notificationsConnected,
    requestPermission,
  } = useNotifications(authenticated);

  // Shepherd (server/services/shepherd.js): per-agent summaries and "needs you"
  // flags from a cheap model read of each idle agent. Admin only.
  const [shepherd, setShepherd] = useState({});
  const isAdmin = user?.role === 'admin';
  const loadShepherd = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const r = await fetch('/api/shepherd', { credentials: 'include' });
      if (r.ok) setShepherd((await r.json()).reviews || {});
    } catch { /* keep what we have */ }
  }, [isAdmin]);
  useEffect(() => {
    if (!authenticated || !isAdmin) return undefined;
    const t = setTimeout(loadShepherd, shepherdTick ? 1500 : 0); // a burst of reviews -> one fetch
    return () => clearTimeout(t);
  }, [authenticated, isAdmin, shepherdTick, loadShepherd]);
  useEffect(() => {
    if (!authenticated || !isAdmin) return undefined;
    const t = setInterval(loadShepherd, 3 * 60 * 1000);
    return () => clearInterval(t);
  }, [authenticated, isAdmin, loadShepherd]);
  const dismissShepherdFlag = useCallback(async (agentId) => {
    setShepherd((prev) => (prev[agentId] ? { ...prev, [agentId]: { ...prev[agentId], flag: 0 } } : prev));
    await fetch(`/api/shepherd/${agentId}/dismiss`, { method: 'POST', credentials: 'include' }).catch(() => {});
  }, []);

  // Check auth status on mount
  useEffect(() => {
    checkAuth();
  }, []);

  // Load data when authenticated
  useEffect(() => {
    if (authenticated) {
      loadProjects();
      loadAgents();
      loadHosts();
      loadSwarms();
    }
  }, [authenticated]);

  const checkAuth = async () => {
    try {
      const res = await fetch('/api/auth/session');
      const data = await res.json();
      setAuthenticated(data.authenticated);
      setUser(data.user);
      setSetupRequired(data.setupRequired || false);
      setLoginInfo({ passwordLogin: data.passwordLogin !== false, googleEmail: data.googleEmail || null });
    } catch (err) {
      console.error('Auth check failed:', err);
    } finally {
      setLoading(false);
    }
  };

  const login = async (username, password) => {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Login failed');
    }

    const data = await res.json();
    setAuthenticated(true);
    setUser(data.user);
    return true;
  };

  const setup = async (username, password) => {
    const res = await fetch('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Setup failed');
    }

    const data = await res.json();
    setAuthenticated(true);
    setUser(data.user);
    setSetupRequired(false);
    return true;
  };

  const logout = async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    setAuthenticated(false);
    setUser(null);
    setProjects([]);
    setAgents([]);
    setSwarms([]);
    setSwarmGlobal(null);
    setActiveSwarm(null);
    // Through the public address the Google (Access) cookie would sign straight back
    // in on the next request, so end that too.
    if (!/^(localhost|127\.|10\.|100\.|192\.168\.)/.test(window.location.hostname)) {
      window.location.href = '/cdn-cgi/access/logout';
    }
  };

  const loadProjects = async () => {
    try {
      const res = await fetch('/api/projects');
      const data = await res.json();
      setProjects(data);
    } catch (err) {
      console.error('Failed to load projects:', err);
    } finally {
      setProjectsLoaded(true);
    }
  };

  const loadAgents = async () => {
    try {
      const res = await fetch('/api/agents');
      const data = await res.json();
      setAgents(data);
    } catch (err) {
      console.error('Failed to load agents:', err);
    } finally {
      setAgentsLoaded(true);
    }
  };

  const loadHosts = async () => {
    try {
      const res = await fetch('/api/hosts');
      const data = await res.json();
      setHosts(data);
    } catch (err) {
      console.error('Failed to load hosts:', err);
    }
  };

  const loadSwarms = useCallback(async () => {
    try {
      // activeOnly: the dashboard is a view of what is happening, not a ledger.
      // Without it every swarm ever run stays on screen -- the server supported the
      // filter from the start and this call simply never asked for it. Finished
      // swarms linger briefly (server-side grace window) so the outcome is readable,
      // then drop off; full history stays available without the flag.
      const res = await fetch('/api/swarms?activeOnly=1');
      if (!res.ok) return;
      const data = await res.json();
      setSwarms(data.swarms || []);
      setSwarmGlobal(data.global || null);
      // Polled on the same tick as swarms deliberately. An agent that has asked for
      // an envelope is BLOCKED until someone answers -- it cannot spawn at all -- so
      // the request must not wait on a separate, slower refresh to become visible.
      const ar = await fetch('/api/swarms/authorizations/pending');
      if (ar.ok) setSwarmAuths(await ar.json());
    } catch (err) {
      // Keep the last known list. A swarm row that blinks out on one failed poll
      // reads as "the swarm ended", which is the opposite of the truth.
      console.error('Failed to load swarms:', err);
    }
  }, []);

  // Swarms have no notifications socket, so the list is a poll. The rate follows
  // whether anything is happening: a swarm spends money by the second and a pending
  // approval is someone waiting, but an account with no swarms at all should not pay
  // for a request every 3s forever -- phones included.
  // A pending authorization counts as "something happening": an agent is blocked
  // waiting on an answer, so this is the wrong moment to drop to the 20s idle poll.
  const swarmsIdle = swarms.length === 0 && !activeSwarm && swarmAuths.length === 0;
  useEffect(() => {
    if (!authenticated) return undefined;
    const id = setInterval(loadSwarms, swarmsIdle ? 20000 : 3000);
    return () => clearInterval(id);
  }, [authenticated, swarmsIdle, loadSwarms]);

  const createProject = async (projectData) => {
    const res = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(projectData),
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to create project');
    }

    const created = await res.json();
    await loadProjects();
    await loadAgents(); // a seeded default agent may have been created
    return created;
  };

  const updateProject = async (id, updates) => {
    const res = await fetch(`/api/projects/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to update project');
    }

    await loadProjects();
    return res.json();
  };

  const deleteProject = async (id) => {
    const res = await fetch(`/api/projects/${id}`, { method: 'DELETE' });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to delete project');
    }

    await loadProjects();
    await loadAgents();
  };

  // Per-host project working directories
  const getProjectPaths = async (projectId) => {
    const res = await fetch(`/api/projects/${projectId}/paths`);
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to load project paths');
    }
    return res.json();
  };

  const setProjectHostPath = async (projectId, hostId, path, create = false) => {
    const res = await fetch(`/api/projects/${projectId}/paths/${hostId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, create }),
    });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to set project path');
    }
    const result = await res.json();
    await loadProjects();
    return result;
  };

  const deleteProjectHostPath = async (projectId, hostId) => {
    const res = await fetch(`/api/projects/${projectId}/paths/${hostId}`, { method: 'DELETE' });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to delete project path');
    }
    await loadProjects();
    return res.json();
  };

  const createAgent = async (agentData) => {
    const res = await fetch('/api/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(agentData),
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to create agent');
    }

    await loadAgents();
    return res.json();
  };

  const updateAgent = async (id, updates) => {
    const res = await fetch(`/api/agents/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to update agent');
    }

    await loadAgents();
    return res.json();
  };

  const updateAgentStatus = async (id, status) => {
    const res = await fetch(`/api/agents/${id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to update agent status');
    }

    await loadAgents();
  };

  const startAgent = async (id) => {
    const res = await fetch(`/api/agents/${id}/start`, {
      method: 'POST',
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to start agent');
    }

    await loadAgents();
    return res.json();
  };

  const stopAgent = async (id) => {
    const res = await fetch(`/api/agents/${id}/stop`, {
      method: 'POST',
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to stop agent');
    }

    await loadAgents();
    return res.json();
  };

  /** Pin an agent to the top of the list. Optimistic: the row re-sorts instantly. */
  const toggleAgentFavorite = async (id, favorite) => {
    setAgents((prev) => prev.map((a) => (a.id === id ? { ...a, favorite: favorite ? 1 : 0 } : a)));
    try {
      const res = await fetch(`/api/agents/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ favorite: !!favorite }),
      });
      if (!res.ok) throw new Error('failed');
    } catch {
      await loadAgents();   // put it back where the server says it belongs
    }
  };

  const deleteAgent = async (id) => {
    const res = await fetch(`/api/agents/${id}`, { method: 'DELETE' });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to delete agent');
    }

    await loadAgents();
  };

  // User management (admin)
  const loadUsers = async () => {
    const res = await fetch('/api/auth/users');
    if (!res.ok) throw new Error('Failed to load users');
    return res.json();
  };

  const createNewUser = async (userData) => {
    const res = await fetch('/api/auth/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(userData),
    });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to create user');
    }
    return res.json();
  };

  const deleteUserAccount = async (id) => {
    const res = await fetch(`/api/auth/users/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to delete user');
    }
    return res.json();
  };

  /**
   * Change your OWN password. Distinct from updateUserAccount: this one requires
   * the current password and is open to every role, whereas the admin route can
   * set anyone's but is admin-gated. Without this a non-admin had no way to change
   * their password at all -- the endpoint existed and nothing called it.
   */
  const changeOwnPassword = async (currentPassword, newPassword) => {
    const res = await fetch('/api/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Failed to change password');
    }
    return res.json();
  };

  const updateUserAccount = async (id, updates) => {
    const res = await fetch(`/api/auth/users/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to update user');
    }
    return res.json();
  };

  // Contributor management
  const addContributor = async (projectId, userId) => {
    const res = await fetch(`/api/projects/${projectId}/contributors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId }),
    });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to add contributor');
    }
    await loadProjects();
  };

  const removeContributor = async (projectId, userId) => {
    const res = await fetch(`/api/projects/${projectId}/contributors/${userId}`, { method: 'DELETE' });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to remove contributor');
    }
    await loadProjects();
  };

  // Host management
  const createHost = async (hostData) => {
    const res = await fetch('/api/hosts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(hostData),
    });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to create host');
    }
    await loadHosts();
    return res.json();
  };

  const updateHost = async (id, updates) => {
    const res = await fetch(`/api/hosts/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to update host');
    }
    await loadHosts();
    return res.json();
  };

  const deleteHost = async (id) => {
    const res = await fetch(`/api/hosts/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to delete host');
    }
    await loadHosts();
  };

  const testHost = async (id) => {
    const res = await fetch(`/api/hosts/${id}/test`, { method: 'POST' });
    const result = await res.json();
    // Reload hosts to pick up the persisted status change
    await loadHosts();
    return result;
  };

  // Track close timeout to cancel it if opening a new terminal
  const closeTimeoutRef = React.useRef(null);

  // Open an agent in either the "terminal" or "chat" view. activeTerminal is an
  // object: { agentId, session, hostId, mode }.
  const openAgentView = useCallback((agent, mode = 'terminal') => {
    // Cancel any pending close timeout
    if (closeTimeoutRef.current) {
      clearTimeout(closeTimeoutRef.current);
      closeTimeoutRef.current = null;
    }
    setActiveTerminal({
      agentId: agent.id,
      session: agent.screen_session,
      hostId: agent.host_id ?? null,
      mode,
    });
    setTerminalOpen(true);
    setPanelFocus('terminal');
  }, []);

  // A push notification opens an agent: by URL (/?agent=<id>, when no window was
  // open) or by a message from the service worker (to a window already open).
  const pendingOpenRef = React.useRef(
    (() => { try { return new URLSearchParams(window.location.search).get('agent'); } catch { return null; } })()
  );
  useEffect(() => {
    registerServiceWorker();
    if (!('serviceWorker' in navigator)) return undefined;
    const onMsg = (e) => {
      if (e.data && e.data.type === 'open-agent') pendingOpenRef.current = String(e.data.agentId);
      setPendingOpenTick((t) => t + 1);
    };
    navigator.serviceWorker.addEventListener('message', onMsg);
    return () => navigator.serviceWorker.removeEventListener('message', onMsg);
  }, []);
  const [pendingOpenTick, setPendingOpenTick] = useState(0);
  useEffect(() => {
    const id = pendingOpenRef.current;
    if (!id || !agents.length) return;
    const agent = agents.find((a) => String(a.id) === id);
    pendingOpenRef.current = null;
    try {
      const u = new URL(window.location.href);
      if (u.searchParams.has('agent')) { u.searchParams.delete('agent'); window.history.replaceState(null, '', u); }
    } catch { /* leave the URL */ }
    if (agent) openAgentView(agent, 'chat');
  }, [agents, pendingOpenTick, openAgentView]);

  // Back-compat: open a terminal by raw session name (no associated agent id).
  const openTerminal = useCallback((sessionName, hostId = null) => {
    // Cancel any pending close timeout
    if (closeTimeoutRef.current) {
      clearTimeout(closeTimeoutRef.current);
      closeTimeoutRef.current = null;
    }
    setActiveTerminal({ agentId: null, session: sessionName, hostId, mode: 'terminal' });
    setTerminalOpen(true);
    // A worker's tmux session is opened this way from the swarm panel, so taking the
    // slot is the point -- the swarm stays open underneath and comes back on close.
    setPanelFocus('terminal');
  }, []);

  // Swap the rendered view for the currently open agent panel in place.
  const setViewMode = useCallback((mode) => {
    setActiveTerminal((prev) => (prev ? { ...prev, mode } : prev));
  }, []);

  // Inject text into an agent's tmux session (used by the chat send box).
  const sendAgentInput = useCallback(async (agentId, text) => {
    const res = await fetch(`/api/agents/${agentId}/input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) {
      let message = 'Failed to send input';
      try {
        const data = await res.json();
        message = data.error || message;
      } catch {
        // ignore JSON parse errors
      }
      throw new Error(message);
    }
    return res.json();
  }, []);

  const answerAgentQuestion = useCallback(async (agentId, choice) => {
    const res = await fetch(`/api/agents/${agentId}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ choice }),
    });
    if (!res.ok) {
      let message = 'Failed to answer';
      try {
        const data = await res.json();
        message = data.error || message;
      } catch {
        // ignore JSON parse errors
      }
      throw new Error(message);
    }
    return res.json();
  }, []);

  const getAgentPane = useCallback(async (agentId) => {
    const res = await fetch(`/api/agents/${agentId}/pane`);
    if (!res.ok) return '';
    const data = await res.json();
    return data.text || '';
  }, []);

  const closeTerminal = useCallback(() => {
    setTerminalOpen(false);
    // Delay clearing active terminal to allow close animation
    closeTimeoutRef.current = setTimeout(() => {
      setActiveTerminal(null);
      closeTimeoutRef.current = null;
    }, 300);
  }, []);

  // ----------------------------------------------------------------- swarms ---

  const openSwarm = useCallback((swarmId) => {
    setActiveSwarm({ id: swarmId });
    setPanelFocus('swarm');
  }, []);

  const closeSwarm = useCallback(() => {
    setActiveSwarm(null);
    setPanelFocus('terminal');
  }, []);

  /** POST, then refresh the list so the row and the panel agree immediately. */
  const swarmAction = useCallback(async (swarmId, path, body) => {
    const res = await fetch(`/api/swarms/${swarmId}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    let data = null;
    try { data = await res.json(); } catch { /* an empty body is still an answer */ }
    if (!res.ok) throw new Error((data && data.error) || 'Swarm action failed');
    await loadSwarms();
    return data;
  }, [loadSwarms]);

  // maxWorkers may only ever narrow the request; the server ignores anything larger,
  // because widening here would route around the grant the agent was clamped to.
  const approveSwarm = useCallback((id, opts) => swarmAction(id, '/approve', opts), [swarmAction]);
  const pauseSwarm = useCallback((id, paused) => swarmAction(id, '/pause', { paused }), [swarmAction]);
  const cancelSwarm = useCallback((id) => swarmAction(id, '/cancel'), [swarmAction]);
  // One stuck worker should not cost you the whole swarm. The server route has
  // always existed; nothing in the UI reached it, so the only kill available was
  // "Cancel all".
  const killWorker = useCallback(
    (id, workerId) => swarmAction(id, `/workers/${workerId}/kill`),
    [swarmAction],
  );
  const setSwarmConcurrency = useCallback((id, n) => swarmAction(id, '/concurrency', { n }), [swarmAction]);

  /**
   * Answer a standing-envelope request. `usd` and `hours` are optional overrides:
   * approving a smaller amount or a shorter window than was asked for is the normal
   * way to say "yes, but not that much" without another round trip, so the UI must
   * be able to send them.
   */
  const decideAuthorization = useCallback(async (id, approved, { usd, hours } = {}) => {
    const res = await fetch(`/api/swarms/authorizations/${id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved, usd, hours }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'decision failed');
    const out = await res.json();
    await loadSwarms();
    return out;
  }, [loadSwarms]);

  const revokeAuthorization = useCallback(async (id) => {
    const res = await fetch(`/api/swarms/authorizations/${id}/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'revoked from the dashboard' }),
    });
    if (!res.ok) throw new Error('revoke failed');
    await loadSwarms();
    return res.json();
  }, [loadSwarms]);

  const fetchSwarm = useCallback(async (id, signal) => {
    const res = await fetch(`/api/swarms/${id}`, { signal });
    if (!res.ok) {
      let message = 'Failed to load swarm';
      try {
        const data = await res.json();
        message = data.error || message;
      } catch {
        // ignore JSON parse errors
      }
      throw new Error(message);
    }
    return res.json();
  }, []);

  const value = {
    // Auth
    authenticated,
    user,
    loginInfo,
    setupRequired,
    loading,
    login,
    setup,
    logout,

    // Data
    projects,
    agents,
    hosts,
    projectsLoaded,
    agentsLoaded,
    loadProjects,
    loadAgents,
    loadHosts,

    // CRUD
    createProject,
    updateProject,
    deleteProject,
    getProjectPaths,
    setProjectHostPath,
    deleteProjectHostPath,
    createAgent,
    updateAgent,
    updateAgentStatus,
    startAgent,
    stopAgent,
    deleteAgent,
    toggleAgentFavorite,

    // User management
    loadUsers,
    changeOwnPassword,
    createNewUser,
    deleteUserAccount,
    updateUserAccount,

    // Contributor management
    addContributor,
    removeContributor,

    // Host management
    createHost,
    updateHost,
    deleteHost,
    testHost,

    // Swarms
    swarms,
    swarmGlobal,
    loadSwarms,
    activeSwarm,
    openSwarm,
    closeSwarm,
    approveSwarm,
    pauseSwarm,
    cancelSwarm,
    killWorker,
    setSwarmConcurrency,
    fetchSwarm,
    swarmAuths,
    decideAuthorization,
    revokeAuthorization,

    // Terminal / agent views
    panelFocus,
    activeTerminal,
    terminalOpen,
    dashboardView,
    setDashboardView,
    openTerminal,
    openAgentView,
    setViewMode,
    sendAgentInput,
    answerAgentQuestion,
    getAgentPane,
    closeTerminal,

    // Notifications
    agentStates,
    agentWaiting,
    shepherd,
    loadShepherd,
    dismissShepherdFlag,
    soundEnabled,
    toggleSound,
    notificationsConnected,
    requestPermission,
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp() {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within AppProvider');
  }
  return context;
}
