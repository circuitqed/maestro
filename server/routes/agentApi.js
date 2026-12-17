/**
 * The interface agents themselves call, as opposed to the one the browser calls.
 *
 * Who the caller is matters as much as whether it is allowed -- the delegation
 * allowlist is checked against the sender's identity -- so identity comes from the
 * caller's tmux session, never from the body. That middleware is shared with the
 * other routers mounted at /api/agent; see middleware/agentIdentity.js.
 */
import { Router } from 'express';
import { getDb, getAgent, getHost } from '../services/db.js';
import { requireAgentIdentity } from '../middleware/agentIdentity.js';
import { usageForAgent } from '../services/usage.js';
import { planUsage, accountKindFor } from '../services/planUsage.js';
import { gatewayUsage } from '../services/gatewayUsage.js';
import { tokenSpendForAgent } from '../services/tokenSpend.js';
import { metered, billed, awsProjectFor } from '../services/awsMeter.js';
import { requestClear, cancelClear } from '../services/selfClear.js';
import { requestSignin, signinStatus, closeByAgent } from '../services/signins.js';
import { requestSecret, requestStatus, isIssuer, pendingForIssuer, fulfilByIssuer } from '../services/secrets.js';
import { listDeployKeys, addDeployKey, removeDeployKey } from '../services/github.js';
import { isTriageAgent, upsertCards, knownThreads, pendingActions, finishAction, passDone } from '../services/emailTriage.js';
import {
  submitTask, getTask, acknowledgeTask, finishTask, cancelTask,
  inboxFor, outboxFor, listDelegates, config,
} from '../services/tasks.js';

const router = Router();

router.use(requireAgentIdentity);

const fail = (res, err) => {
  const map = { NOT_PERMITTED: 403, NOT_YOURS: 403, NO_TASK: 404, CAP: 429, SELF: 400, EMPTY: 400, FINISHED: 409 };
  res.status(map[err.code] || 500).json({ error: err.message, code: err.code || 'ERROR' });
};

router.get('/whoami', (req, res) => {
  res.json({ id: req.agent.id, name: req.agent.name, session: req.agent.screen_session, caps: config });
});

router.get('/agents', (req, res) => {
  res.json(listDelegates(req.agent.id).map((a) => ({
    id: a.id, name: a.name, status: a.status, workingDir: a.working_dir,
    provider: (a.config && a.config.provider) || 'claude',
  })));
});

router.post('/tasks', (req, res) => {
  const { to, instructions, workingDir, deliverables, idempotencyKey } = req.body || {};
  const target = typeof to === 'number'
    ? getAgent(to)
    : getDb().prepare('SELECT * FROM agents WHERE name = ?').get(String(to || ''));
  if (!target) return res.status(404).json({ error: `no agent named ${to}`, code: 'NO_TARGET' });
  try {
    const { task, reused } = submitTask({
      requesterId: req.agent.id, targetId: target.id,
      instructions, workingDir, deliverables, idempotencyKey,
    });
    res.json({ id: task.id, state: task.state, reused, to: target.name });
  } catch (err) { fail(res, err); }
});

router.get('/tasks/:id', (req, res) => {
  const t = getTask(req.params.id);
  if (!t) return res.status(404).json({ error: 'unknown task' });
  if (t.requester_agent_id !== req.agent.id && t.target_agent_id !== req.agent.id) {
    return res.status(403).json({ error: 'not your task' });
  }
  res.json(t);
});

router.post('/tasks/:id/ack', (req, res) => {
  try { res.json(acknowledgeTask(req.params.id, req.agent.id)); } catch (err) { fail(res, err); }
});

router.post('/tasks/:id/complete', (req, res) => {
  const { result, artifacts } = req.body || {};
  try {
    res.json(finishTask(req.params.id, req.agent.id, { state: 'completed', result, artifacts }));
  } catch (err) { fail(res, err); }
});

router.post('/tasks/:id/block', (req, res) => {
  const { reason } = req.body || {};
  try {
    res.json(finishTask(req.params.id, req.agent.id, { state: 'blocked', blocker: reason }));
  } catch (err) { fail(res, err); }
});

router.post('/tasks/:id/cancel', (req, res) => {
  try { res.json(cancelTask(req.params.id, req.agent.id)); } catch (err) { fail(res, err); }
});

router.get('/inbox', (req, res) => res.json(inboxFor(req.agent.id)));
router.get('/outbox', (req, res) => res.json(outboxFor(req.agent.id)));

// Clear the CALLER's own context once its turn ends, then send it `resume`. Only
// ever the caller: identity is the tmux session, so no agent can clear another.
router.post('/clear', (req, res) => {
  const resume = req.body && typeof req.body.resume === 'string' ? req.body.resume : '';
  res.json(requestClear(req.agent.id, resume));
});
router.delete('/clear', (req, res) => res.json({ cancelled: cancelClear(req.agent.id) }));

// --- Secrets (maestro-secret): ask Dave for one; he pastes it in Maestro, it lands in a file.
router.post('/secrets', (req, res) => {
  try { res.json(requestSecret(req.agent, req.body || {})); } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});
// The issuer (maestro-admin) only: see pending cards and fill one. See isIssuer().
const issuerOnly = (req, res, next) => (isIssuer(req.agent, req.get('X-Maestro-Issuer-Token'))
  ? next() : res.status(403).json({ error: 'only the secrets issuer may do this', code: 'NOT_PERMITTED' }));
router.get('/secrets-pending', issuerOnly, (req, res) => res.json(pendingForIssuer()));
router.post('/secrets/:id/fulfil', issuerOnly, async (req, res) => {
  try { res.json(await fulfilByIssuer(req.agent, Number(req.params.id), req.body && req.body.value)); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});
// GitHub deploy keys, issuer (maestro-admin) only: see services/github.js. Logged.
const gfail = (res, err) => res.status(err.status || 502).json({ error: err.message });
const glog = (req, msg) => { try { getDb().prepare("INSERT INTO activity_log (event_type, agent_id, message) VALUES ('github_deploy_key', ?, ?)").run(req.agent.id, msg); } catch {} };
router.get('/github/keys', issuerOnly, async (req, res) => {
  try { res.json(await listDeployKeys(String(req.query.repo || ''))); } catch (err) { gfail(res, err); }
});
router.post('/github/keys', issuerOnly, async (req, res) => {
  const b = req.body || {};
  try {
    const out = await addDeployKey(String(b.repo || ''), b.key, b.title, { write: b.write === true });
    glog(req, `${req.agent.name} ${out.existed ? 'found existing' : 'added'} deploy key ${out.id} '${out.title}' on ${b.repo} (${out.readOnly ? 'read-only' : 'WRITE'})`);
    res.json(out);
  } catch (err) { gfail(res, err); }
});
router.delete('/github/keys/:id', issuerOnly, async (req, res) => {
  const repo = String(req.query.repo || '');
  try { const out = await removeDeployKey(repo, Number(req.params.id)); glog(req, `${req.agent.name} removed deploy key ${req.params.id} from ${repo}`); res.json(out); }
  catch (err) { gfail(res, err); }
});
router.get('/secrets/:id', (req, res) => {
  try { res.json(requestStatus(req.agent, Number(req.params.id))); } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// --- Sign-ins (maestro-signin): Dave must finish a browser login for the caller.
const sfail = (res, err) => res.status(err.status || 500).json({ error: err.message });
router.post('/signins', (req, res) => {
  try { res.json(requestSignin(req.agent, req.body || {})); } catch (err) { sfail(res, err); }
});
router.get('/signins/:id', (req, res) => {
  try { res.json(signinStatus(req.agent, Number(req.params.id))); } catch (err) { sfail(res, err); }
});
router.post('/signins/:id/done', (req, res) => {
  try { res.json(closeByAgent(req.agent, Number(req.params.id), 'done')); } catch (err) { sfail(res, err); }
});
router.post('/signins/:id/cancel', (req, res) => {
  try { res.json(closeByAgent(req.agent, Number(req.params.id), 'cancelled')); } catch (err) { sfail(res, err); }
});

// --- Email triage (maestro-email) --------------------------------------------------
// Only the agent marked config.emailTriage may call these. They return thread ids and
// Dave's decisions, never card text: see services/emailTriage.js.
const triageOnly = (req, res, next) => (isTriageAgent(req.agent)
  ? next() : res.status(403).json({ error: 'only the email triage agent may use this', code: 'NOT_PERMITTED' }));
router.post('/email/cards', triageOnly, (req, res) => {
  try { res.json(upsertCards(req.body && req.body.cards)); } catch (err) { fail(res, err); }
});
router.get('/email/known', triageOnly, (req, res) => res.json(knownThreads()));
router.get('/email/actions', triageOnly, (req, res) => res.json(pendingActions()));
router.post('/email/actions/:id', triageOnly, (req, res) => {
  try { res.json(finishAction(Number(req.params.id), req.body || {})); } catch (err) { fail(res, err); }
});
router.post('/email/pass-done', triageOnly, (req, res) => res.json(passDone(req.body || {})));

// --- Plan usage: the `/usage` equivalent, reachable from outside the TUI ---------
//
// `/usage` is a slash command, so the numbers it draws are only available to a human
// looking at that pane. An agent deciding whether to start a long job, or asking why
// it just got rate-limited, has no way to see them. These two routes are that view:
// `/usage` for the caller's own plan, `/usage/plans` for every plan in the fleet.
//
// Deliberately read-only and deliberately not a budget. Dave's standing position is
// that a number handed to an agent becomes a target it optimises, so this reports
// and never enforces: no caps, no "you have N left, stop", no advice.
router.get('/usage', async (req, res) => {
  const host = req.agent.host_id ? getHost(req.agent.host_id) : null;
  const configDir = (req.agent.config || {}).claudeConfigDir || '';
  // Copied, not used in place: usageForAccount returns the very object it cached,
  // shared by every agent on that account, and the reason is rewritten below.
  const usage = { ...(await usageForAgent(req.agent, host)) };

  // Say WHY there is no window when there is none. The probe answers "no
  // subscription credential" for a gateway account, which reads as a broken login
  // -- but an API or Bedrock account is billed per token and simply has no plan to
  // report. Only on the failure path, so the normal answer costs nothing extra.
  if (!usage.ok) {
    const account = await accountKindFor(host, configDir);
    if (account && account.kind === 'api' && account.baseUrl) {
      // A gateway account has no plan window, but it does have a monthly cap and a
      // running spend -- the same question in dollars. Costs a ~$0.000025 probe, so
      // it is only reached when there was no plan window to report anyway.
      const g = await gatewayUsage(host, account.dir, account.baseUrl);
      if (g.ok) Object.assign(usage, g);
      else { usage.reason = g.reason; usage.kind = account.kind; }
      usage.detail = account.detail || null;
    } else if (account && account.kind !== 'oauth') {
      usage.reason = `${account.kind} account — billed per token, no plan window`;
      usage.kind = account.kind;
      usage.detail = account.detail || null;
    }
  }

  res.json({
    agent: req.agent.name,
    account: configDir || 'default',
    host: host ? host.name : 'local',
    ...usage,
  });
});

router.get('/usage/plans', async (req, res) => {
  try {
    res.json(await planUsage({ includeAgents: req.query.agents !== '0' }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- What the caller has spent: its own tokens, and its project's AWS ------------
// Same stance as /usage: measurement, never a budget. Tokens are the caller's own
// transcripts priced by pricing.js; AWS is Maestro's meter of resources tagged with
// the caller's project (awsMeter.js), plus the real bill once it is readable.
router.get('/spend', async (req, res) => {
  try {
    const host = req.agent.host_id ? getHost(req.agent.host_id) : null;
    const awsProject = req.query.project || awsProjectFor(req.agent);
    const [tokens, bill] = await Promise.all([
      tokenSpendForAgent(req.agent, host, { force: req.query.fresh === '1' }),
      billed(),
    ]);
    const m = metered(req.query.all === '1' ? null : (awsProject || '\u0000none'));
    res.json({
      agent: req.agent.name,
      tokens,
      aws: {
        project: awsProject,
        ...(awsProject ? {} : { note: 'no AWS resources tagged with a project matching this agent have been seen; set config.awsProject, or pass ?project=' }),
        metered: m,
        billed: bill.ok ? { ...bill, monthToDate: req.query.all === '1' ? bill.monthToDate : { [awsProject]: bill.monthToDate[awsProject] ?? 0 } } : bill,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
