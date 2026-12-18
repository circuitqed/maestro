import express from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { allReviews, dismiss, digest, listDigests, tick, nowLines, cardStats } from '../services/shepherd.js';

// Shepherd reviews (services/shepherd.js): per-agent status + "needs Dave" flags,
// and an on-demand fleet digest. Admin only: summaries cover every agent.
const router = express.Router();
router.use(requireAuth, requireAdmin);

router.get('/', (req, res) => {
  res.json({ reviews: allReviews(), digest: listDigests()[0] || null });
});

// Past digests, newest first.
router.get('/digests', (req, res) => {
  res.json({ digests: listDigests() });
});

// What working agents are doing now (board cards). ?ids=1,2,3
router.get('/now', async (req, res) => {
  const ids = String(req.query.ids || '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
  res.json({ now: ids.length ? await nowLines(ids) : {} });
});

router.get('/stats', async (req, res) => {
  const ids = String(req.query.ids || '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
  res.json({ stats: ids.length ? await cardStats(ids) : {} });
});

router.post('/:agentId/dismiss', (req, res) => {
  const ok = dismiss(Number(req.params.agentId));
  res.status(ok ? 200 : 404).json({ ok });
});

router.post('/digest', async (req, res) => {
  try {
    res.json(await digest());
  } catch (err) {
    res.status(502).json({ error: `digest failed: ${err.message}` });
  }
});

router.post('/run', (req, res) => {
  tick().catch(() => {});
  res.json({ started: true });
});

export default router;
