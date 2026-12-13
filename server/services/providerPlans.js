/**
 * Plan windows for the non-Claude providers: Codex (OpenAI) and Antigravity (Gemini).
 *
 * planUsage.js groups Claude logins by identity; this supplies the same rows for the
 * other two, so Plan usage answers "which plan ran out" for every agent in the fleet,
 * not only the Claude ones.
 *
 *   Codex   ~/.codex and ~/.codex-accts/<name> (CODEX_HOME, `config.codexHome`).
 *           A ChatGPT login's windows are the `rate_limits` Codex writes into every
 *           rollout record -- free to read, but only as fresh as the last turn. An API
 *           key home has no window; its key fingerprint lets it join the Claude
 *           gateway plan that holds the same key (one key = one cap).
 *
 *   agy     ~/.gemini (the real home) and ~/.agy-accts/<name> (a whole alternate HOME,
 *           `config.agyHome`). `agy usage --json` (agy >= 1.5) reports two model
 *           groups, each with a 5-hour and a weekly bucket as remaining_fraction. It
 *           makes no model call. Older agy has no such command, and the row says so
 *           rather than showing a number.
 *
 * Both run on the account's own host. Nothing leaves it but emails, plan names,
 * percentages, reset times and a 12-hex key fingerprint.
 */
import { readFileSync } from 'fs';
import { execOnHost, execOnHostWithInput, shellQuote } from './hosts.js';
import { listGeminiAccounts } from './geminiAccounts.js';
import { getSetting } from './db.js';

const CODEX_SCRIPT = readFileSync(new URL('./codexPlans.py', import.meta.url), 'utf8');
const CODEX_TTL_MS = 90 * 1000;
// agy usage asks Google's quota service; usage moves on the scale of minutes and a
// dashboard poll must not become a request per tick.
const AGY_TTL_MS = 5 * 60 * 1000;
const cache = new Map(); // key -> { at, value }

async function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  return value;
}

const minutesLabel = (m) => (m === 300 ? 'fiveHour' : m === 10080 ? 'sevenDay' : null);

/**
 * Codex homes on one host, each with the windows its newest rollout recorded.
 * @param {object|null} host null => local
 * @returns {Promise<{home: string, accounts: Array}>} throws if the host can't answer
 */
export function codexAccounts(host) {
  return cached(`codex:${host ? host.id : 'local'}`, CODEX_TTL_MS, async () => {
    const { stdout } = await execOnHostWithInput(host, 'python3 -', CODEX_SCRIPT, { timeout: 30000 });
    const raw = JSON.parse(String(stdout).trim().split('\n').pop());
    const now = Date.now() / 1000;
    for (const a of raw.accounts || []) {
      // Codex reports whichever windows the plan has: a Plus plan has 5-hour primary
      // and weekly secondary, an edu_pro plan a single weekly primary. Place each by
      // its own window length rather than by its slot.
      a.windows = {};
      const rl = a.rateLimits;
      for (const w of [rl && rl.primary, rl && rl.secondary]) {
        if (!w) continue;
        const slot = minutesLabel(w.windowMinutes) || (a.windows.fiveHour ? 'sevenDay' : 'fiveHour');
        const resetsAt = w.resetsAtEpoch ? new Date(w.resetsAtEpoch * 1000).toISOString() : null;
        // A reading taken before the window turned over says nothing about now: the
        // window has reset since, and what has been used in the new one is unknown.
        const lapsed = w.resetsAtEpoch && w.resetsAtEpoch < now;
        a.windows[slot] = lapsed
          ? { utilization: null, resetsAt: null, lapsed: true }
          : { utilization: w.utilization, resetsAt };
      }
      a.asOf = rl && rl.asOfEpoch ? new Date(rl.asOfEpoch * 1000).toISOString() : null;
    }
    return raw;
  });
}

// One shell line, POSIX sh and zsh alike (the mac's login shell). PATH keeps the REAL
// home's ~/.local/bin, since HOME is about to move. The help check comes first: an agy
// without the subcommand must never be handed "usage" as an argument it might treat
// as something else.
const agyUsageCmd = (dir) =>
  'R="$HOME"; export PATH="$R/.local/bin:$PATH"; '
  + 'command -v agy >/dev/null 2>&1 || { echo MAESTRO_NOAGY; exit 0; }; '
  + 'agy --help 2>&1 | grep -qE "^ +usage " || { echo "MAESTRO_OLD $(agy --version 2>&1 | head -1)"; exit 0; }; '
  + 'T=""; command -v timeout >/dev/null 2>&1 && T="timeout 40"; '
  + `HOME=${shellQuote(dir)} $T agy usage --json 2>&1 | tail -c 40000`;

/**
 * One Antigravity account's quota, from `agy usage --json` run as that account.
 * @returns {Promise<object>} `{ok, groups:[{name, fiveHour, sevenDay}], fiveHour, sevenDay}`
 *   or `{ok:false, reason}`; never throws.
 */
export function agyUsage(host, dir) {
  if (getSetting('usage_probe_disabled') === '1') {
    return Promise.resolve({ ok: false, reason: 'usage probing disabled' });
  }
  return cached(`agy:${host ? host.id : 'local'}:${dir}`, AGY_TTL_MS, async () => {
    let out = '';
    try {
      ({ stdout: out } = await execOnHost(host, agyUsageCmd(dir), { timeout: 60000 }));
    } catch (err) {
      out = (err && err.stdout) || '';
      if (!out) return { ok: false, reason: String((err && err.message) || err).slice(0, 120) };
    }
    out = String(out).trim();
    if (out.startsWith('MAESTRO_NOAGY')) return { ok: false, reason: 'agy is not installed on this host' };
    if (out.startsWith('MAESTRO_OLD')) {
      const v = out.slice('MAESTRO_OLD'.length).trim();
      return { ok: false, reason: `agy ${v || '(old)'} has no \`usage\` command; \`agy update\` adds it (1.5+)` };
    }
    const line = out.split('\n').reverse().find((l) => l.trim().startsWith('{'));
    let body = null;
    try { body = line ? JSON.parse(line) : null; } catch { body = null; }
    const groupsRaw = body && body.command && body.command.data && body.command.data.groups;
    if (!Array.isArray(groupsRaw)) {
      // agy's own refusal, e.g. "Eligibility check failed: This account can't access
      // Antigravity" for a Workspace login without access. Its words, trimmed.
      const msg = (out.split('\n').find((l) => l.trim()) || 'no answer').replace(/^Error:\s*/, '');
      return { ok: false, reason: msg.replace(/\s*For details, see \S+$/, '').slice(0, 160) };
    }
    const groups = groupsRaw.map((g) => {
      const row = { name: g.name || 'Models', fiveHour: null, sevenDay: null };
      for (const bk of g.buckets || []) {
        const slot = bk.window === '5h' ? 'fiveHour' : bk.window === 'weekly' ? 'sevenDay' : null;
        if (!slot || typeof bk.remaining_fraction !== 'number') continue;
        row[slot] = {
          utilization: Math.max(0, Math.min(100, (1 - bk.remaining_fraction) * 100)),
          resetsAt: bk.reset_time || null,
        };
      }
      return row;
    });
    // The plan's headline windows are its most-used group: that is the one that stops
    // work first.
    const worst = (slot) => groups.map((g) => g[slot]).filter(Boolean)
      .sort((a, b) => b.utilization - a.utilization)[0] || null;
    return { ok: true, provider: 'antigravity', groups, fiveHour: worst('fiveHour'), sevenDay: worst('sevenDay'),
             checkedAt: new Date().toISOString() };
  });
}

/** Gemini accounts on a host, each with its quota. Never throws. */
export async function geminiAccountsWithUsage(host) {
  const accounts = await listGeminiAccounts(host);
  return Promise.all(accounts.map(async (a) => ({
    ...a,
    usage: a.loggedIn ? await agyUsage(host, a.dir) : { ok: false, reason: 'not signed in' },
  })));
}

export function forgetProviderPlans() {
  cache.clear();
}
