/**
 * Weekly usage across every account in the fleet: tokens and their price, per
 * account, per week, with the agents that drew on each.
 *
 * Plan usage (planUsage.js) answers "how much of each plan's CURRENT window is
 * left"; tokenSpend.js answers "what did THIS agent spend". Neither shows the trend:
 * which account carried the work week by week, and who on it. That is this.
 *
 * Source is the same as tokenSpend: Claude Code's `message.usage` on every reply,
 * plus Codex's `token_count` events. weeklyUsage.py runs on each host (script on
 * stdin, usage fields only, transcript text never leaves the host) and keeps an
 * incremental per-file cache there, so a refresh reads only what was appended.
 *
 * Grouped by login identity exactly as planUsage groups plans -- email for a
 * subscription, key fingerprint for a gateway key, host:dir otherwise -- so a
 * subscription signed in on four hosts is one row.
 *
 * Dollars are tokens x pricing.js. On a subscription they are API-equivalent value,
 * not a bill; an unpriced model is counted in tokens and never guessed.
 * Antigravity (agy) records no token counts, so Gemini accounts are not metered.
 */
import { readFileSync } from 'fs';
import { getHosts, getAgents } from './db.js';
import { listAccounts } from './accounts.js';
import { listGeminiAccounts } from './geminiAccounts.js';
import { execOnHostWithInput } from './hosts.js';
import { costOf } from './pricing.js';

const SCRIPT = readFileSync(new URL('./weeklyUsage.py', import.meta.url), 'utf8');
const WEEKS = 9;                     // the current week plus eight full ones
const TTL_MS = 15 * 60 * 1000;
const dirKey = (d) => String(d || '').replace(/\/+$/, '');

let cached = null;                   // { at, value }
let inflight = null;

/** Monday (Pacific calendar) of the week holding YYYY-MM-DD, as YYYY-MM-DD. */
function weekOf(day) {
  const [y, m, d] = day.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d);
  const dow = (new Date(t).getUTCDay() + 6) % 7;      // Monday = 0
  return new Date(t - dow * 86400000).toISOString().slice(0, 10);
}

const FIELDS = ['in', 'out', 'cw5', 'cw1h', 'read', 'replies'];
const addVals = (dst, vals) => { for (let i = 0; i < 6; i++) dst[i] = (dst[i] || 0) + (vals[i] || 0); };
const asObj = (v) => Object.fromEntries(FIELDS.map((k, i) => [k, v[i] || 0]));

function priceModels(byModel) {
  let usd = 0, usdMax = 0, tokens = 0, replies = 0, unpricedTokens = 0;
  const models = [];
  for (const [model, v] of Object.entries(byModel)) {
    const t = asObj(v);
    const n = t.in + t.out + t.cw5 + t.cw1h + t.read;
    const c = costOf(model, t);
    tokens += n; replies += t.replies;
    if (c.priced) { usd += c.usd; usdMax += c.usdMax; } else unpricedTokens += n;
    models.push({ model, usd: c.priced ? Math.round(c.usd * 100) / 100 : null, tokens: n, replies: t.replies,
                  output: t.out, cacheRead: t.read, cacheWrite: t.cw5 + t.cw1h, input: t.in });
  }
  models.sort((a, b) => (b.usd || 0) - (a.usd || 0) || b.tokens - a.tokens);
  const r2 = (x) => Math.round(x * 100) / 100;
  return { usd: r2(usd), ...(usdMax > usd + 0.005 ? { usdMax: r2(usdMax) } : {}), tokens, replies, unpricedTokens, models };
}

async function scanHost(host) {
  const probeHost = host.ssh_target ? host : null;
  const since = Math.floor(Date.now() / 1000) - WEEKS * 7 * 86400;
  const [accounts, raw, gemini] = await Promise.all([
    listAccounts(probeHost).catch(() => []),
    execOnHostWithInput(probeHost, `python3 - ${since}`, SCRIPT, { timeout: 300000 })
      .then(({ stdout }) => JSON.parse(String(stdout).trim().split('\n').pop())),
    listGeminiAccounts(probeHost).catch(() => []),
  ]);
  return { host, accounts, raw, gemini };
}

async function compute() {
  // One scan per distinct login on a machine: two host rows with the same ssh target
  // would read the same files twice. Windows hosts have no python/transcript path yet.
  const seen = new Set();
  const hosts = getHosts().filter((h) => {
    if (h.os === 'windows') return false;
    const k = h.ssh_target || 'local';
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const results = await Promise.all(hosts.map((h) => scanHost(h).then((r) => ({ ok: true, ...r }),
    (e) => ({ ok: false, host: h, error: String(e.message || e).slice(0, 200) }))));

  const agents = getAgents();
  const byId = new Map();
  const ensure = (identity, init) => {
    let a = byId.get(identity);
    if (!a) { a = { identity, ...init, hosts: new Set(), weeks: {} }; byId.set(identity, a); }
    return a;
  };
  const fold = (acct, hostName, agents) => {
    acct.hosts.add(hostName);
    for (const [agent, days] of Object.entries(agents)) {
      for (const [day, models] of Object.entries(days)) {
        const w = (acct.weeks[weekOf(day)] ||= { byModel: {}, byAgent: {} });
        const ak = `${agent}\u0000${hostName}`;
        const wa = (w.byAgent[ak] ||= {});
        for (const [model, vals] of Object.entries(models)) {
          addVals((w.byModel[model] ||= []), vals);
          addVals((wa[model] ||= []), vals);
        }
      }
    }
  };

  for (const r of results) {
    if (!r.ok) continue;
    const { host, accounts, raw } = r;
    const claudeAcct = (dir, fp) => {
      const acc = accounts.find((a) => dirKey(a.dir) === dirKey(dir)) || {};
      const identity = acc.email || (fp ? `api:${fp}` : `${host.name}:${dirKey(dir)}`);
      return ensure(identity, {
        provider: 'claude',
        kind: acc.kind || (fp ? 'api' : 'oauth'),
        name: acc.email || (fp ? `${acc.label || dir.split('/').pop()} · gateway key` : `${host.name}:${dir}`),
        label: acc.label || null,
      });
    };
    // Maestro agents on this host -> the config dir each is pinned to ('' = default).
    const hostAgents = agents.filter((a) => (a.host_id || null) === (host.ssh_target ? host.id : null)
      || (!host.ssh_target && !a.host_id));
    for (const [dir, v] of Object.entries(raw.claude || {})) {
      if (!Object.keys(v.agents || {}).length) continue;
      const aliases = v.aliases || [];
      if (!aliases.length) { fold(claudeAcct(dir, v.keyFingerprint), host.name, v.agents); continue; }
      // A projects dir shared by several config dirs: each agent's transcripts go to
      // the account that agent is pinned to; anything unmatched stays with the owner.
      const fpOf = { [dirKey(dir)]: v.keyFingerprint, ...Object.fromEntries(aliases.map((a) => [dirKey(a), (v.aliasFingerprints || {})[a]])) };
      const split = {};
      for (const [name, days] of Object.entries(v.agents)) {
        const ag = hostAgents.find((a) => a.name === name);
        let pinned = ag ? dirKey((ag.config || {}).claudeConfigDir) : '';
        if (ag && !pinned) pinned = dirKey(`${raw.home}/.claude`);
        const target = pinned && pinned in fpOf ? pinned : dirKey(dir);
        (split[target] ||= {})[name] = days;
      }
      for (const [d, ags] of Object.entries(split)) fold(claudeAcct(d, fpOf[d]), host.name, ags);
    }
    for (const [dir, v] of Object.entries(raw.codex || {})) {
      if (!Object.keys(v.agents || {}).length) continue;
      const identity = v.email ? `codex:${v.email}` : `${host.name}:${dirKey(dir)}`;
      const acct = ensure(identity, { provider: 'codex', kind: v.plan || 'codex', name: v.email || `${host.name}:${dir}`, label: v.plan || null });
      fold(acct, host.name, v.agents);
    }
  }

  // The week columns, newest first, so a quiet account still shows its zeros.
  const thisWeek = weekOf(new Date(Date.now() - 8 * 3600000).toISOString().slice(0, 10));
  const weeks = [];
  for (let i = 0; i < WEEKS; i++) {
    weeks.push(new Date(Date.parse(`${thisWeek}T00:00:00Z`) - i * 7 * 86400000).toISOString().slice(0, 10));
  }

  const accounts = [...byId.values()].map((a) => {
    const out = {
      identity: a.identity, provider: a.provider, kind: a.kind, name: a.name, label: a.label,
      hosts: [...a.hosts].sort(), weeks: {},
    };
    for (const wk of weeks) {
      const w = a.weeks[wk];
      if (!w) continue;
      const p = priceModels(w.byModel);
      const agents = Object.entries(w.byAgent).map(([k, byModel]) => {
        const [agent, host] = k.split('\u0000');
        const q = priceModels(byModel);
        return { agent, host, usd: q.usd, tokens: q.tokens, replies: q.replies, unpricedTokens: q.unpricedTokens };
      }).sort((x, y) => y.usd - x.usd || y.tokens - x.tokens);
      out.weeks[wk] = { ...p, agents };
    }
    out.total = weeks.reduce((s, wk) => s + ((out.weeks[wk] || {}).usd || 0), 0);
    return out;
  }).filter((a) => Object.keys(a.weeks).length)
    .sort((x, y) => y.total - x.total);

  // Gemini (agy) logins: agy writes no token counts, so there is nothing to meter,
  // but they are accounts the fleet runs on and must not simply be absent. Same
  // identity as Plan usage (agy:<email>) so the live weekly window joins the row.
  const unmetered = new Map();
  for (const r of results) {
    if (!r.ok) continue;
    const hostId = r.host.ssh_target ? r.host.id : null;
    for (const g of r.gemini || []) {
      if (!g.loggedIn) continue;
      const identity = g.email ? `agy:${g.email}` : `${r.host.name}:${dirKey(g.dir)}`;
      const row = unmetered.get(identity) || {
        identity, provider: 'antigravity', kind: g.authMethod || 'google',
        name: g.email || `${r.host.name}:${g.dir}`, hosts: new Set(), agents: new Set(),
        reason: 'agy records no token counts',
      };
      row.hosts.add(r.host.name);
      for (const a of agents) {
        const cfg = a.config || {};
        if (cfg.provider !== 'antigravity' || (a.host_id || null) !== hostId) continue;
        const pinned = dirKey(cfg.agyHome);
        if (pinned ? pinned === dirKey(g.dir) : g.isDefault) row.agents.add(a.name);
      }
      unmetered.set(identity, row);
    }
  }
  const notMeteredAccounts = [...unmetered.values()]
    .map((r) => ({ ...r, hosts: [...r.hosts].sort(), agents: [...r.agents].sort() }))
    .sort((a, b) => b.agents.length - a.agents.length || a.name.localeCompare(b.name));

  return {
    weeks,
    weekStartsOn: 'Monday, Pacific time',
    accounts,
    notMeteredAccounts,
    hostsScanned: results.filter((r) => r.ok).map((r) => r.host.name),
    hostsFailed: results.filter((r) => !r.ok).map((r) => ({ host: r.host.name, error: r.error })),
    notMetered: 'Antigravity (Gemini) records no token counts; Windows hosts are not scanned yet',
    basis: 'tokens x pricing.js list prices; on a subscription this is API-equivalent value, not a bill',
    checkedAt: new Date().toISOString(),
  };
}

/**
 * @param {{force?: boolean}} opts force waits for a fresh scan; otherwise a stale
 *   result is returned at once and refreshed behind it (`refreshing: true`).
 */
export async function weeklyUsage({ force = false } = {}) {
  const fresh = cached && Date.now() - cached.at < TTL_MS;
  if (fresh && !force) return cached.value;
  if (!inflight) {
    inflight = compute()
      .then((value) => { cached = { at: Date.now(), value }; return value; })
      .finally(() => { inflight = null; });
  }
  if (cached && !force) return { ...cached.value, refreshing: true };
  return inflight;
}
