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
import { execFile } from 'child_process';
import { promisify } from 'util';
const execFileAsync = promisify(execFile);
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

// 'yap': mint a yap identity on lithium at issue time; the token waits in memory for the
// redeem. Delivered as env (YAP_URL, YAP_TOKEN) merged into the session's own settings.
async function mintYap(name) {
  if (!/^[a-z0-9-]+\/[a-z0-9._-]+$/.test(name)) throw err('name must look like owner/agent');
  const { stdout } = await execFileAsync('ssh', ['-n', '-o', 'BatchMode=yes', 'dave@slab-lithium',
    `cd /srv/lab/stack && docker compose exec -T yap node bin/yap-admin.js add ${name} lab`], { timeout: 60000 });
  const token = String(stdout).trim();
  if (!token || /\s/.test(token)) throw err('yap did not return a token', 502);
  return JSON.stringify({ env: { YAP_URL: 'https://yap.circuitqed.com', YAP_TOKEN: token } }) + '\n';
}

function sweep() { const now = Date.now(); for (const [id, c] of claims) if (now > c.expiresAt + 86400000) claims.delete(id); }

export async function issueClaim({ kind = 'claude-gateway', forWhom = '', name = '', dir = '', withGateway = false, ttlMin = 30 } = {}, baseUrl) {
  const ttl = Math.min(Math.max(Number(ttlMin) || 30, 5), 1440) * 60000;  // spec: 30 min default, 24 h max
  const cfg = /^[.A-Za-z0-9_-]{1,40}$/.test(dir) ? dir : '.claude-gateway';
  if (kind === 'yap') {
    let body = await mintYap(name);
    if (withGateway) {  // one link for a whole new session: gateway env + yap env
      const env = { ...JSON.parse(KINDS['claude-gateway'].body()).env, ...JSON.parse(body).env };
      body = JSON.stringify({ env }, null, 2) + '\n';
    }
    sweep();
    const id = crypto.randomBytes(32).toString('base64url');
    const c = { kind, for: String(forWhom || name).slice(0, 80), createdAt: Date.now(), expiresAt: Date.now() + ttl, body };
    claims.set(id, c);
    logActivity('claim_issued', null, null, `one-time yap link issued for ${name}`);
    const url = `${baseUrl}/api/claim/${id}`;
    // Merges YAP_URL/YAP_TOKEN into that session's own settings env; restart claude after.
    const ps = withGateway
      // New session from nothing: own config dir + own working folder, then start claude.
      ? `$c="$HOME\\${cfg}";$w="$HOME\\${cfg.replace(/^\./, '')}-work";New-Item -ItemType Directory -Force -Path $c,$w|Out-Null;Invoke-RestMethod -Method Post "${url}/redeem" -OutFile "$c\\settings.json";$env:CLAUDE_CONFIG_DIR=$c;cd $w;claude`
      : `$f="$HOME\\${cfg}\\settings.json";$s=Get-Content $f -Raw|ConvertFrom-Json;if(-not $s.env){$s|Add-Member -Force env ([pscustomobject]@{})};$y=Invoke-RestMethod -Method Post "${url}/redeem";foreach($p in $y.env.PSObject.Properties){$s.env|Add-Member -Force $p.Name $p.Value};$s|ConvertTo-Json -Depth 9|Set-Content $f;"yap added: restart claude"`;
    // The yap plugin (plugins/yap in the public maestro repo) wakes the session when a
    // post is addressed to it, with no tmux and nothing reaching into the machine.
    const plug = 'claude plugin marketplace add circuitqed/maestro;claude plugin install yap@maestro --scope user';
    const psFull = withGateway
      ? ps.replace(/;claude$/, `;${plug};claude`)
      : ps.replace(/;"yap added: restart claude"$/, `;$env:CLAUDE_CONFIG_DIR="$HOME\\${cfg}";${plug};"yap added: restart claude"`);
    // Mac/Linux: same, for a session whose config dir is ~/<dir>.
    const sh = withGateway
      ? `c=~/${cfg}; w=~/${cfg.replace(/^\./, '')}-work; mkdir -p "$c" "$w" && umask 077 && curl -fsS -X POST '${url}/redeem' -o "$c/settings.json" && export CLAUDE_CONFIG_DIR="$c" && ${plug.replace(/;/g, ' && ')} && cd "$w" && claude`
      : `f=~/${cfg}/settings.json; [ -f "$f" ] || echo '{}' > "$f"; curl -fsS -X POST '${url}/redeem' | python3 -c 'import json,sys; f=sys.argv[1]; s=json.load(open(f)); s.setdefault("env",{}).update(json.load(sys.stdin)["env"]); json.dump(s,open(f,"w"),indent=2)' "$f" && CLAUDE_CONFIG_DIR=~/${cfg} sh -c '${plug.replace(/;/g, ' && ')}' && echo 'yap added: restart claude'`;
    return { url, expiresAt: new Date(c.expiresAt).toISOString(), powershell: psFull, shell: sh };
  }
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
  const ps = `$c="$HOME\\.claude-gateway";New-Item -ItemType Directory -Force -Path $c|Out-Null;Invoke-RestMethod -Method Post "${url}/redeem" -OutFile "$c\\settings.json";$env:CLAUDE_CONFIG_DIR=$c;claude`;
  return { url, expiresAt: new Date(c.expiresAt).toISOString(), powershell: ps };
}

export function manifest(id) {
  const c = claims.get(id);
  if (!c) throw err('no such link', 404);
  const k = KINDS[c.kind] || { about: 'A yap identity (YAP_URL, YAP_TOKEN) for one Claude session.', file: 'settings.json env' };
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
  if (c.body) { const b = c.body; c.body = null; return b; }
  return KINDS[c.kind].body();
}
