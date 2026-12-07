import express from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { listCards, decide, reopen, status, runNow } from '../services/emailTriage.js';

// Browser side of the email triage board. Admin only: these are Dave's emails.
const router = express.Router();
router.use(requireAuth, requireAdmin);

const wrap = (fn) => (req, res) => {
  try { res.json(fn(req)); } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
};

router.get('/', wrap(() => ({ cards: listCards(), status: status() })));
router.post('/run', wrap(() => runNow()));
router.post('/bulk', wrap((req) => {
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(Number).filter(Number.isInteger).slice(0, 200) : [];
  const type = req.body && req.body.type;
  if (!['archive', 'dismiss'].includes(type)) throw Object.assign(new Error('bulk type must be archive or dismiss'), { status: 400 });
  return { cards: ids.map((id) => decide(id, { type })) };
}));
router.post('/:id/decide', wrap((req) => decide(Number(req.params.id), req.body || {})));
router.post('/:id/reopen', wrap((req) => reopen(Number(req.params.id))));

export default router;
