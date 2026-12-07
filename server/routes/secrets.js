import express from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { listRequests, fulfil, cancelRequest, storeDirect } from '../services/secrets.js';

// Admin only. Bodies here carry secret values: never log req.body in this router.
const router = express.Router();
router.use(requireAuth, requireAdmin);
const wrap = (fn) => async (req, res) => {
  try { res.json(await fn(req)); } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
};
router.get('/', wrap(() => ({ requests: listRequests() })));
router.post('/', wrap((req) => storeDirect(req.body || {})));
router.post('/:id/store', wrap((req) => fulfil(Number(req.params.id), req.body && req.body.value)));
router.post('/:id/cancel', wrap((req) => cancelRequest(Number(req.params.id))));
export default router;
