import express from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { issueClaim, manifest, redeem } from '../services/claims.js';

// PUBLIC (Cloudflare Access bypass on /api/claim): the 256-bit id is the authority.
// Never log bodies or ids here.
export const publicClaims = express.Router();
publicClaims.get('/:id', (req, res) => {
  try { res.json(manifest(req.params.id)); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
publicClaims.post('/:id/redeem', (req, res) => {
  try {
    const ip = req.get('cf-connecting-ip') || req.ip;
    res.type('application/json').send(redeem(req.params.id, { ip, ua: req.get('user-agent') }));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Admin: issue a link.
export const adminClaims = express.Router();
adminClaims.use(requireAuth, requireAdmin);
adminClaims.post('/', async (req, res) => {
  try {
    const b = req.body || {};
    const base = b.base || 'https://maestro.lazybrains.com';
    res.json(await issueClaim({ kind: b.kind, forWhom: b.for, name: b.name, dir: b.dir, withGateway: !!b.withGateway, ttlMin: b.ttlMin }, base));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
