/**
 * One-time claim links for handing a credential to a machine Maestro cannot reach
 * (not a host, not on the tailnet): see /home/projects/docs/secret-handoff.md.
 *
 * Kind 'claude-gateway': a Claude Code settings file holding the Stanford gateway env,
 * meant for `claude --settings <file>` so it applies to ONE session, not the machine.
 *
 * Links live in memory only (a restart kills them, which is fine for 30 minutes),
 * work once, and a second redeem is logged and pushed to admins: that alert is how an
 * intercepted link gets noticed. GET never consumes, so previews can't burn a link.
 */
import crypto from 'crypto';
import fs from 'fs';
import { logActivity } from './db.js';
import { sendToAll } from './push.js';

const TTL_MS = 30 * 60 * 1000;
const claims = new Map();  // id -> { kind, for, createdAt, expiresAt, usedAt, usedFrom }
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

const GATEWAY_SETTINGS = '/home/dave/.claude-accts/stanford-api/settings.json';
const KINDS = {
  'claude-gateway': {
    about: 'Claude Code settings for the Stanford AI gateway (base URL, key, models). Use with `claude --settings <file>` so only that session uses it.',
    file: '~/.claude-gateway/settings.json',
    body() {
      const env = JSON.parse(fs.readFileSync(GATEWAY_SETTINGS, 'utf8')).env || {};
      const keep = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL'];
      const out = {};
      for (const k of keep) if (env[k]) out[k] = env[k];
      if (!out.ANTHROPIC_BASE_URL || !(out.ANTHROPIC_AUTH_TOKEN || out.ANTHROPIC_API_KEY)) throw err('gateway settings not found on oracle', 500);
      return JSON.stringify({ env: out }, null, 2) + '\n';
    },
  },
};

function sweep() { const now = Date.now(); for (const [id, c] of claims) if (now > c.expiresAt + 86400000) claims.delete(id); }

export function issueClaim({ kind = 'claude-gateway', forWhom = '' } = {}, baseUrl) {
  if (!KINDS[kind]) throw err('unknown kind');
  KINDS[kind].body();  // fail now, not when the person is at the other machine
  sweep();
  const id = crypto.randomBytes(32).toString('base64url');
  const c = { kind, for: String(forWhom).slice(0, 80), createdAt: Date.now(), expiresAt: Date.now() + TTL_MS };
  claims.set(id, c);
  logActivity('claim_issued', null, null, `one-time ${kind} link issued for ${c.for || '(unnamed)'}`);
  const url = `${baseUrl}/api/claim/${id}`;
  // Its own CLAUDE_CONFIG_DIR, set for that window only: conversations, settings and state
  // stay apart from whoever else runs claude under the same Windows login (2026-12-11).
  const ps = `$c="$HOME\\.claude-gateway";mkdir -Force $c|Out-Null;Invoke-RestMethod -Method Post "${url}/redeem" -OutFile "$c\\settings.json";$env:CLAUDE_CONFIG_DIR=$c;claude`;
  return { url, expiresAt: new Date(c.expiresAt).toISOString(), powershell: ps };
}

export function manifest(id) {
  const c = claims.get(id);
  if (!c) throw err('no such link', 404);
  const k = KINDS[c.kind];
  return { service: 'maestro', kind: c.kind, for: c.for, about: k.about, file: k.file,
    expires_at: new Date(c.expiresAt).toISOString(), used: !!c.usedAt };
}

export function redeem(id, from) {
  const c = claims.get(id);
  if (!c) throw err('no such link', 404);
  if (c.usedAt) {
    const msg = `one-time ${c.kind} link for ${c.for || '(unnamed)'} tried AGAIN from ${from.ip} (first used ${new Date(c.usedAt).toISOString()} from ${c.usedFrom})`;
    logActivity('claim_reuse', null, null, msg);
    sendToAll({ title: 'Claim link reused', body: msg, tag: 'claim-reuse' }, { admins: true }).catch(() => {});
    throw err('this link was already used', 410);
  }
  if (Date.now() > c.expiresAt) throw err('this link has expired', 410);
  c.usedAt = Date.now(); c.usedFrom = from.ip;  // atomic: single-threaded, set before any await
  logActivity('claim_redeemed', null, null, `one-time ${c.kind} link for ${c.for || '(unnamed)'} redeemed from ${from.ip} (${String(from.ua || '').slice(0, 60)})`);
  return KINDS[c.kind].body();
}
