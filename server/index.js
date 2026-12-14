import express from 'express';
import session from 'express-session';
import { WebSocketServer } from 'ws';
import { createServer } from 'http';
import path from 'path';
import crypto from 'crypto';
import fs from 'fs';
import { fileURLToPath } from 'url';

import authRoutes from './routes/auth.js';
import projectsRoutes from './routes/projects.js';
import agentsRoutes, { viewRouter } from './routes/agents.js';
import connectionRoutes from './routes/connections.js';
import hostsRoutes from './routes/hosts.js';
import usageRoutes from './routes/usage.js';
import pushRoutes from './routes/push.js';
import { accessLogin, ensureEmailsColumn } from './services/accessAuth.js';
import { userGate } from './services/userGate.js';
import transcribeRoutes from './routes/transcribe.js';
import spawnRoutes from './routes/spawn.js';
import shepherdRoutes from './routes/shepherd.js';
import { startShepherd, onShepherdChange } from './services/shepherd.js';
import { initPush, onAgentWaiting } from './services/push.js';
import { startDiskWatch } from './services/diskWatch.js';
import { startHostGuard } from './services/hostGuard.js';
import { startLabWatch } from './services/labWatch.js';
import accountLoginRoutes from './routes/accountLogin.js';
import agentApiRoutes from './routes/agentApi.js';
import swarmApiRoutes from './routes/swarmApi.js';
import swarmReportRoutes from './routes/swarmReport.js';
import swarmsRoutes from './routes/swarms.js';
import { initSwarmTables } from './services/swarm.js';
import { startSwarmRunner, initSwarmItems } from './services/swarmRunner.js';
import { initTaskTables } from './services/tasks.js';
import { startTaskRunner } from './services/taskRunner.js';
import { ensureAgentApiToken } from './services/agentToken.js';
import { setupTerminalWS } from './services/terminal.js';
import { setupTranscriptWS } from './services/transcript.js';
import { initDb, getUserCount, getAgents, getHost, getAgent, getUserById, userHasProjectAccess, getHosts } from './services/db.js';
import SQLiteStore from './services/sessionStore.js';
import { startMonitoring, onStateChange, getAllAgentStates, getAllWaiting, registerAgent } from './services/agentMonitor.js';
import { startUpdateWatch } from './services/updateWatch.js';
import { startAgentSession } from './services/agentStart.js';
import { observeIdle } from './services/inject.js';
import { startHarnessWatch } from './services/harnessWatch.js';
import { startCacheKeepalive } from './services/cacheKeepalive.js';
import { startSelfClear } from './services/selfClear.js';
import { startYapPush } from './services/yapPush.js';
import { initEmailTables, startEmailTriage } from './services/emailTriage.js';
import emailRoutes from './routes/email.js';
import secretRoutes from './routes/secrets.js';
import signinRoutes from './routes/signins.js';
import quickAskRoutes from './routes/quickask.js';
import { publicClaims, adminClaims } from './routes/claims.js';
import { initSecretTables } from './services/secrets.js';
import { initSigninTables, startSigninReminders } from './services/signins.js';
import { startAwsMeter } from './services/awsMeter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const server = createServer(app);

// Node caps the TOTAL duration of a request at 5 minutes (requestTimeout, default
// 300000) and destroys the socket when it expires -- regardless of whether bytes are
// still arriving. That is wrong for uploads: chat attachments may be up to
// MAX_UPLOAD_MB (2048), and on a residential uplink even 30MB does not fit in five
// minutes. A 25MB .pptx dropped into chat was cut dead at 24,883,913 bytes, which is
// 83 KB/s for exactly 300s.
//
// 0 disables the duration cap. What we actually want is an INACTIVITY cap -- kill
// connections that stop sending, not ones that are merely slow -- and that is
// server.timeout, set below. headersTimeout stays at its 60s default, which is the
// part that protects against a client dribbling headers forever.
server.requestTimeout = 0;
// No data at all for 5 minutes => the peer is gone. Applies per socket, and only
// resets on activity, so a slow-but-progressing upload is never affected.
server.timeout = 5 * 60 * 1000;

// Session configuration with SQLite store for persistence
// The cookie-signing secret. It defaulted to a string in this (public) repo, so anyone
// could forge an admin session for the public URL; found and fixed 2026-11-26. Now:
// SESSION_SECRET from .env (gitignored), else a random one kept in data/ -- never a
// constant in source.
function sessionSecret() {
  const env = process.env.SESSION_SECRET;
  if (env && env !== 'maestro-secret-change-in-production' && env.length >= 32) return env;
  const f = path.join(__dirname, 'data', '.session-secret');
  try { const v = fs.readFileSync(f, 'utf8').trim(); if (v.length >= 32) return v; } catch { /* make one */ }
  const v = crypto.randomBytes(48).toString('base64url');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, v, { mode: 0o600 });
  return v;
}

const sessionParser = session({
  store: new SQLiteStore({
    ttl: 7 * 24 * 60 * 60 * 1000, // 7 days
  }),
  secret: sessionSecret(),
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production' && process.env.HTTPS === 'true',
    httpOnly: true,
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
  },
});

// Middleware
// 4mb, not the 100kb default: swarmApi advertises up to 500 items x 4000 chars,
// so a legitimate batch returned a 413 HTML error page that the CLI could not
// parse and reported as "Maestro is down".
app.use(express.json({ limit: '4mb' }));
app.use(sessionParser);
app.use(accessLogin());  // Google sign-in via Cloudflare Access (services/accessAuth.js)
app.use(userGate());     // non-admin sessions: default-deny (services/userGate.js)

// API Routes
app.use('/api/agent', agentApiRoutes);  // called by agents themselves, token-authed
app.use('/api/agent', swarmApiRoutes);  // swarm spawn/status, same agent identity
// NOT behind requireAuth: a worker has no session, only a one-shot per-worker
// token. Mounted at its own exact path -- the router also answers '/', so
// mounting it at the root would have made it intercept POST / as well.
app.use('/api/swarm-report', swarmReportRoutes);
app.use('/api/swarms', swarmsRoutes);  // browser-facing
app.use('/api/auth', authRoutes);
app.use('/api/projects', projectsRoutes);
app.use('/api/agents', agentsRoutes);
app.use('/api/view', viewRouter);  // HTML files as sandboxed pages; capability-URL authed
app.use('/api/connections', connectionRoutes);
app.use('/api/hosts', hostsRoutes);
app.use('/api/usage', usageRoutes);  // browser-facing plan usage
app.use('/api/transcribe', transcribeRoutes);  // chat mic: audio -> whisper on the mac mini
app.use('/api/push', pushRoutes);
app.use('/api/claim', publicClaims);   // one-time claim links (public; id is the capability)
app.use('/api/claims', adminClaims);   // issue one (admin)
app.use('/api/secrets', secretRoutes);  // secret submitter (admin)
app.use('/api/signins', signinRoutes);  // sign-in requests from agents (admin)
app.use('/api/quickask', quickAskRoutes);  // ⌘J: one line to the orchestrator agent (admin)
app.use('/api/email', emailRoutes);  // email triage board (admin)
app.use('/api/shepherd', shepherdRoutes);  // agent progress reviews + flags
app.use('/api/spawn', spawnRoutes);  // idea box: one sentence -> a set-up, running agent  // Web Push subscriptions (phone notifications)
app.use('/api/accounts', accountLoginRoutes);  // sign an extra Anthropic account in on a host

// Serve static files in production.
// Content-hashed assets (Vite emits /assets/index-<hash>.js) are safe to cache
// forever; index.html must always revalidate so a new deploy is picked up
// immediately instead of the browser clinging to a stale bundle reference.
const publicPath = path.join(__dirname, 'public');
app.use(
  express.static(publicPath, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  })
);

// SPA fallback
app.get('*', (req, res) => {
  if (!req.path.startsWith('/api')) {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(publicPath, 'index.html'));
  }
});

// WebSocket server for terminal
const terminalWss = new WebSocketServer({ noServer: true });

// WebSocket server for read-only agent transcript (pretty chat view)
const transcriptWss = new WebSocketServer({ noServer: true });

// WebSocket server for notifications
const notifyWss = new WebSocketServer({ noServer: true });
const notifyClients = new Set();

function wsAllowed(request) {
  const user = getUserById(request.session.user_id);
  if (!user) return false;
  if (user.role === 'admin') return true;
  let url;
  try { url = new URL(request.url, 'http://x'); } catch { return false; }
  const can = (agent) => !!(agent && agent.project_id && userHasProjectAccess(user.id, agent.project_id));
  if (url.pathname.startsWith('/ws/terminal')) {
    const session = url.searchParams.get('session');
    const hostParam = url.searchParams.get('host');
    const localIds = new Set(getHosts().filter((h) => !h.ssh_target).map((h) => String(h.id)));
    const hostOf = (id) => (id === null || id === undefined || id === '' || localIds.has(String(id)) ? 'local' : String(id));
    const want = hostOf(hostParam);
    return getAgents().some((a) => a.screen_session === session && hostOf(a.host_id) === want && can(a));
  }
  if (url.pathname.startsWith('/ws/transcript')) {
    return can(getAgent(url.searchParams.get('agent')));
  }
  return url.pathname.startsWith('/ws/notifications');
}

server.on('upgrade', (request, socket, head) => {
  sessionParser(request, {}, () => {
    // Check authentication for WebSocket
    const userCount = getUserCount();
    if (userCount > 0 && !request.session?.user_id) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    // Per-user authorisation. Being signed in used to be enough to attach to ANY tmux
    // session on any host (or read any transcript) -- every non-admin could open
    // Dave's shells. A non-admin may only reach the sessions of agents in projects
    // they belong to, on the host that agent runs on.
    if (userCount > 0 && !wsAllowed(request)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    if (request.url.startsWith('/ws/terminal')) {
      terminalWss.handleUpgrade(request, socket, head, (ws) => {
        terminalWss.emit('connection', ws, request);
      });
    } else if (request.url.startsWith('/ws/transcript')) {
      transcriptWss.handleUpgrade(request, socket, head, (ws) => {
        transcriptWss.emit('connection', ws, request);
      });
    } else if (request.url.startsWith('/ws/notifications')) {
      notifyWss.handleUpgrade(request, socket, head, (ws) => {
        notifyWss.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  });
});

setupTerminalWS(terminalWss);
setupTranscriptWS(transcriptWss);

// Setup notifications WebSocket
notifyWss.on('connection', (ws) => {
  console.log('Notifications client connected');
  notifyClients.add(ws);

  // Send current states on connect
  ws.send(JSON.stringify({
    type: 'initial_states',
    states: getAllAgentStates(),
    waiting: getAllWaiting(),
  }));

  ws.on('close', () => {
    notifyClients.delete(ws);
    console.log('Notifications client disconnected');
  });

  ws.on('error', (err) => {
    console.error('Notifications WebSocket error:', err);
    notifyClients.delete(ws);
  });
});

// Shepherd review changes: tell dashboards to refetch /api/shepherd.
onShepherdChange((event) => {
  const message = JSON.stringify(event);
  for (const client of notifyClients) if (client.readyState === client.OPEN) client.send(message);
});

// Broadcast agent state changes to all notification clients
onStateChange((event) => {
  if (event.type === 'agent_waiting') onAgentWaiting(event);
  const message = JSON.stringify(event);
  for (const client of notifyClients) {
    if (client.readyState === client.OPEN) {
      client.send(message);
    }
  }
});

// Initialize database and start server
const PORT = process.env.PORT || 5000;

initDb().then(() => {
  try { initPush(); } catch (err) { console.error('push: init failed', err.message); }
  startDiskWatch();
  startHostGuard();
  startLabWatch();
  try { startShepherd(); } catch (err) { console.error('shepherd: start failed', err.message); }
  try { ensureEmailsColumn(); } catch (err) { console.error('users.emails migration failed', err.message); }
  server.listen(PORT, () => {
    console.log(`Maestro server running on port ${PORT}`);
    // Start monitoring agents for idle/busy state
    startMonitoring(2000);
    // Nightly: reload agents left running an older CLI than the one installed.
    startHarnessWatch({ registerAgent });
      // Agent-to-agent assignments: deliver queued work, report results back.
      initTaskTables();
      initEmailTables();
      initSecretTables();
      initSigninTables();
      startSigninReminders();
      ensureAgentApiToken();
      startTaskRunner(5000);
      // Swarms. initSwarmItems is separate because swarm.js owns the money tables
      // and the runner owns the work queue.
      initSwarmTables();
      if (typeof initSwarmItems === 'function') initSwarmItems();
      startSwarmRunner(5000);

      // Agents keep running the build they started with after claude self-updates,
      // so they drift behind by weeks unless someone restarts them. Restarts resume
      // the conversation, which is what makes this safe to automate.
      startUpdateWatch({ getAgents, getHost, startAgentSession, registerAgent, observeIdle });

      // An idle API agent's prompt cache lapses after 5 minutes; a short turn just
      // before then costs a fraction of rewriting it. See cacheKeepalive.js.
      startCacheKeepalive(10000);
      // Agents asking to have their own context cleared (maestro-clear).
      startSelfClear(5000);
      // yap posts addressed to an agent, pushed as a notice. See yapPush.js.
      startYapPush(15000);
      startEmailTriage(30000);
      // AWS spend by project tag, metered from EC2 every 5 min (the bill is not readable).
      startAwsMeter();
  });
}).catch((err) => {
  console.error('Failed to initialize database:', err);
  process.exit(1);
});
