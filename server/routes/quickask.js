import express from 'express';
import { getAgent, getAgents, getHost, getSetting, logActivity, updateAgentUserActivity } from '../services/db.js';
import { sendText } from '../services/tmux.js';
import { isValidSessionName } from '../services/hosts.js';

/**
 * Quick ask (⌘J): a one-line request to the orchestrator agent from anywhere in the
 * dashboard, e.g. "help this one with its AWS credential".
 *
 * Dave kept wanting to hand the orchestrator a job about some OTHER agent while looking
 * at that agent, and doing it meant opening the orchestrator's chat, typing the other
 * agent's name and how to reach it, then finding his way back. The box sends one line,
 * and names the agent he had open (id, session, host) so "this one" is unambiguous.
 *
 * The orchestrator is setting `quick_ask_agent` (an agent id), else the agent whose
 * tmux session is `maestro`. Delivered like the chat send box (typed into its pane,
 * queued by Claude if it is mid-turn). Admin only: userGate denies it to everyone else.
 */
const router = express.Router();

function target() {
  const pinned = Number(getSetting('quick_ask_agent'));
  if (pinned) {
    const a = getAgent(pinned);
    if (a) return a;
  }
  const all = getAgents();
  return all.find((a) => a.screen_session === 'maestro' && !a.host_id)
    || all.find((a) => a.screen_session === 'maestro') || null;
}

function describe(agent) {
  if (!agent) return null;
  const host = agent.host_id ? getHost(agent.host_id) : null;
  return `${agent.name} (agent ${agent.id}, tmux session ${agent.screen_session || '-'} on ${host ? host.name : 'oracle'}${agent.working_dir ? `, ${agent.working_dir}` : ''})`;
}

router.get('/target', (req, res) => {
  const t = target();
  res.json(t ? { id: t.id, name: t.name, status: t.status } : { id: null });
});

router.post('/', async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text) return res.status(400).json({ error: 'Type what you need.' });
  if (text.length > 4000) return res.status(400).json({ error: 'Too long for a quick ask (4000 characters).' });
  const t = target();
  if (!t) return res.status(404).json({ error: 'No orchestrator agent: set quick_ask_agent, or run an agent in a tmux session named maestro.' });
  if (!isValidSessionName(t.screen_session)) return res.status(400).json({ error: `${t.name} has no valid session.` });
  if (t.status === 'stopped') return res.status(409).json({ error: `${t.name} is stopped; start it first.` });

  const about = req.body?.aboutAgentId ? getAgent(Number(req.body.aboutAgentId)) : null;
  const ctx = about && about.id !== t.id ? `\n(Dave had ${describe(about)} open when he sent this.)` : '';
  const msg = `[quick ask from Dave] ${text}${ctx}`;
  try {
    const host = t.host_id ? getHost(t.host_id) : null;
    const sent = await sendText(t.screen_session, msg, host);
    updateAgentUserActivity(t.id);
    logActivity('quick_ask', t.project_id, t.id, `quick ask${about ? ` re ${about.name}` : ''}`, req.user?.id ?? null);
    res.json({ success: true, delivered: sent?.delivered !== false, to: t.name });
  } catch (err) {
    res.status(502).json({ error: `Could not reach ${t.name}: ${err.message}` });
  }
});

export default router;
