import express from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { listSignins, closeByDave } from '../services/signins.js';

// Admin only: sign-in requests from agents (services/signins.js), shown in Needs you.
const router = express.Router();
router.use(requireAuth, requireAdmin);
const wrap = (fn) => async (req, res) => {
  try { res.json(await fn(req)); } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
};
router.get('/', wrap(() => ({ requests: listSignins() })));
router.post('/:id/done', wrap((req) => closeByDave(Number(req.params.id), 'done', req.user)));
router.post('/:id/dismiss', wrap((req) => closeByDave(Number(req.params.id), 'cancelled', req.user)));
export default router;
