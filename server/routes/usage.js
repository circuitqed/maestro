/**
 * Plan usage for the browser: every account in the fleet and what is drawing on it.
 *
 * The per-agent view already exists at /api/agents/:id/usage and renders as the
 * badge on an agent row. This is the other half -- the question you ask when work
 * has stalled and you want to know which plan ran out, not which agent stopped.
 */
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { planUsage } from '../services/planUsage.js';
import { metered, billed } from '../services/awsMeter.js';
import { weeklyUsage } from '../services/weeklyUsage.js';
import { PRICING_VERIFIED_ON, PRICING_SOURCES, pricedModels } from '../services/pricing.js';

const router = Router();
router.use(requireAuth);

router.get('/plans', async (req, res) => {
  try {
    res.json(await planUsage({ includeAgents: req.query.agents !== '0' }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Week-by-week tokens and their price for every account, with the agents on each.
// Served from a 15-minute cache and refreshed behind it; ?fresh=1 waits for a scan.
router.get('/weekly', async (req, res) => {
  try {
    res.json(await weeklyUsage({ force: req.query.fresh === '1' }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// What this build believes things cost, so a surprising dollar figure can be traced
// to its table rather than argued about.
router.get('/pricing', (_req, res) => {
  res.json({ verifiedOn: PRICING_VERIFIED_ON, sources: PRICING_SOURCES, models: pricedModels() });
});

// AWS spend by project tag: Maestro's own meter, and the bill once readable.
router.get('/aws', async (_req, res) => {
  try {
    res.json({ metered: metered(null), billed: await billed() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
