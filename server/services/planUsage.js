/**
 * Every plan in the fleet, and what is drawing on it.
 *
 * `/usage` inside one agent answers "how much of MY plan is left". This answers the
 * question that actually governs the fleet: there are several accounts across four
 * hosts, agents are pinned to them individually, and when work stalls it is usually
 * because one plan hit its five-hour window while another sat idle.
 *
 * The grouping key is the ACCOUNT IDENTITY (the login email), not the host or the
 * config dir, and that is the whole point. The same subscription is signed in on
 * oracle, the mac mini and garage-wsl; those are three config dirs sharing ONE
 * five-hour limit. Keyed by dir, one plan reads as three plans each with its own
 * headroom, which is exactly backwards from the truth -- the three draw each other
 * down. Accounts with no readable email fall back to host:dir, so an unidentified
 * login is listed separately rather than silently merged into another plan.
 *
 * Probes run concurrently and every failure is local: an unreachable host costs that
 * host's accounts their numbers and nothing else. A sleeping mac mini must not be
 * able to blank the view.
 */
import { getAgents, getHosts } from './db.js';
import { listAccounts } from './accounts.js';
import { usageForAccount } from './usage.js';
import { gatewayUsage } from './gatewayUsage.js';
import { codexAccounts, geminiAccountsWithUsage } from './providerPlans.js';

/** Normalise a config dir for comparison: agents store '' for the default account. */
const dirKey = (dir) => String(dir || '').replace(/\/+$/, '');

/**
 * What kind of account a config dir is, for explaining a failed probe.
 *
 * The Claude probe's own answer for a gateway account is "no subscription
 * credential", which reads as a broken login. It is not: an API or Bedrock account
 * is billed per token and has no plan window to report, so there is nothing wrong
 * and nothing to fix. Only consulted when a probe has already failed, so the common
 * path pays no extra host call.
 *
 * @returns {Promise<object|null>} the account row, or null if it cannot be found
 */
export async function accountKindFor(host, configDir = '') {
  try {
    const accounts = await listAccounts(host);
    const want = dirKey(configDir);
    return accounts.find((a) => (want ? dirKey(a.dir) === want : a.isDefault)) || null;
  } catch {
    return null;
  }
}

/**
 * Does this agent's account match this (host, dir) pair?
 *
 * Each provider pins its account with its own config field, and an agent with none
 * runs on that provider's default. Matching on the Claude field alone credited every
 * Codex and Antigravity agent to the host's default Claude login.
 */
const ACCOUNT_FIELD = { claude: 'claudeConfigDir', codex: 'codexHome', antigravity: 'agyHome' };
function agentUsesAccount(agent, host, account, provider = 'claude') {
  const agentHostId = agent.host_id || null;
  const accountHostId = host ? host.id : null;
  if (agentHostId !== accountHostId) return false;
  if (((agent.config || {}).provider || 'claude') !== provider) return false;
  const agentDir = dirKey((agent.config || {})[ACCOUNT_FIELD[provider]]);
  // An agent with no configDir uses the default account, whose dir ends in /.claude.
  if (!agentDir) return Boolean(account.isDefault);
  return agentDir === dirKey(account.dir);
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.includeAgents=true] attach the agents drawing on each plan
 * @returns {Promise<{plans: Array, hostsUnreachable: Array<string>, checkedAt: string}>}
 */
export async function planUsage({ includeAgents = true, includeOthers = true } = {}) {
  const hosts = getHosts();
  const agents = getAgents();

  // One listAccounts per host, concurrently. A host that cannot answer yields no
  // accounts and is named in `hostsUnreachable` instead of throwing.
  const perHost = await Promise.all(
    hosts.map(async (host) => {
      try {
        const accounts = await listAccounts(host.ssh_target ? host : null);
        return { host, accounts, ok: true };
      } catch {
        return { host, accounts: [], ok: false };
      }
    })
  );

  // Probe each signed-in account once. Only an OAuth subscription has plan windows:
  // Bedrock and gateway/API accounts are billed per token and have no /usage at all,
  // so they are listed with `kind` and no utilization rather than as a failure.
  const probes = [];
  for (const { host, accounts } of perHost) {
    for (const account of accounts) {
      const probeHost = host.ssh_target ? host : null;
      probes.push(
        (async () => {
          let usage;
          if (account.kind === 'oauth') {
            usage = account.loggedIn
              ? await usageForAccount(probeHost, account.isDefault ? '' : account.dir, 'claude')
              : { ok: false, reason: 'not signed in' };
          } else if (account.kind === 'api' && account.baseUrl) {
            // A gateway account has no plan window but it does have a budget, which
            // is the same question in different units: a monthly cap, what has been
            // spent against it, and when it turns over.
            usage = await gatewayUsage(probeHost, account.dir, account.baseUrl);
          } else {
            usage = { ok: false, reason: `${account.kind} account — no usage source` };
          }
          return { host, account, usage };
        })()
      );
    }
  }
  const probed = await Promise.all(probes);

  // Fold (host, account) rows into one row per identity.
  const byIdentity = new Map();
  for (const { host, account, usage } of probed) {
    // Identity, in order of how well it pins down the actual billing entity:
    //   oauth -> the login email;
    //   api   -> a fingerprint of the KEY, because one key installed on two hosts is
    //            one monthly cap. Listed per host it showed as two $5,000 budgets,
    //            implying $4,790 of headroom where there was $2,394 -- the same
    //            mistake as keying a subscription by config dir;
    //   else  -> host:dir, so an unidentifiable account is never merged into another.
    const identity = account.email
      || (usage && usage.keyFingerprint ? `api:${usage.keyFingerprint}` : `${host.name}:${dirKey(account.dir)}`);
    let plan = byIdentity.get(identity);
    if (!plan) {
      plan = {
        identity,
        email: account.email || null,
        name: account.email
          || (account.kind === 'api'
            ? `${account.label} · ${String(account.baseUrl || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '')}`
            : null),
        kind: account.kind,
        provider: 'claude',
        providers: ['claude'],
        label: account.label,
        detail: account.detail || null,
        signedInOn: [],
        fiveHour: null,
        sevenDay: null,
        budget: null,
        extraEnabled: false,
        ok: false,
        reason: null,
        checkedAt: null,
        agents: [],
      };
      byIdentity.set(identity, plan);
    }
    plan.signedInOn.push({ host: host.name, dir: account.dir, loggedIn: account.loggedIn });

    // A gateway budget is measured in dollars rather than a percentage of a window,
    // so it lands in its own fields. Same shape of question, different units.
    if (usage && usage.ok && usage.kind === 'gateway') {
      plan.ok = true;
      plan.budget = {
        cap: usage.cap,
        spend: usage.spend,
        remaining: usage.remaining,
        utilization: usage.utilization,
        overBudget: Boolean(usage.overBudget),
        resetsObserved: usage.resetsObserved,
        lastResetAt: usage.lastResetAt,
        resetDayOfMonth: usage.resetDayOfMonth,
        firstSeenAt: usage.firstSeenAt,
      };
      plan.checkedAt = usage.checkedAt || null;
      plan.reason = null;
    }

    // Several hosts report the same plan. Keep the FRESHEST reading, and record when
    // they disagree -- a stale probe on one host would otherwise quietly win and
    // understate a plan that is actually close to its limit.
    if (usage && usage.ok && usage.kind !== 'gateway') {
      const fresher = !plan.checkedAt || String(usage.checkedAt) > String(plan.checkedAt);
      if (plan.ok && plan.fiveHour && usage.fiveHour
          && plan.fiveHour.utilization !== usage.fiveHour.utilization) {
        plan.disagreement = true;
      }
      if (fresher || !plan.ok) {
        plan.ok = true;
        plan.fiveHour = usage.fiveHour || null;
        plan.sevenDay = usage.sevenDay || null;
        plan.extraEnabled = Boolean(usage.extraEnabled);
        plan.checkedAt = usage.checkedAt || null;
        plan.reason = null;
      }
    } else if (!plan.ok && usage) {
      plan.reason = usage.reason || 'unknown';
    }

    if (includeAgents) {
      for (const agent of agents) {
        if (!agentUsesAccount(agent, host.ssh_target ? host : null, account)) continue;
        plan.agents.push({
          id: agent.id,
          name: agent.name,
          status: agent.status,
          host: host.name,
          provider: (agent.config || {}).provider || 'claude',
        });
      }
    }
  }

  if (includeOthers) {
    await addOtherProviders(byIdentity, hosts, agents, includeAgents);
  }

  // Busiest first: that is the one about to stop someone's work. A subscription's
  // five-hour window and a gateway's share of its cap are different units but the
  // same question, so both feed the ranking -- otherwise a gateway at 52% sorts
  // below a subscription sitting at 2%.
  // Whichever window is fullest: a Codex edu plan has only a weekly window, and a
  // weekly window at 95% stops work as surely as a five-hour one.
  const pressure = (p) => {
    const v = [p.fiveHour, p.sevenDay, p.budget]
      .map((w) => (w && typeof w.utilization === 'number' ? w.utilization : -1));
    return Math.max(...v);
  };
  const plans = [...byIdentity.values()].sort((a, b) => {
    const d = pressure(b) - pressure(a);
    return d !== 0 ? d : String(a.identity).localeCompare(String(b.identity));
  });

  return {
    plans,
    hostsUnreachable: [...new Set([
      ...perHost.filter((p) => !p.ok).map((p) => p.host.name),
      ...(byIdentity.unreachable || []),
    ])],
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Codex and Antigravity plans, folded into the same identity map as Claude's.
 *
 * Identities: a ChatGPT login is `codex:<email>` (the key Weekly usage uses, so its
 * "7-day now" column joins); an agy login is `agy:<email>`; a Codex home holding an
 * API key is `api:<fingerprint>`, which is the SAME identity as the Claude gateway
 * account holding that key, so a gateway key used by both harnesses is one cap with
 * both sets of agents under it. Unidentifiable homes stay host:dir.
 */
async function addOtherProviders(byIdentity, hosts, agents, includeAgents) {
  // Windows hosts have neither probe yet (no POSIX shell, no python on PATH).
  const posix = hosts.filter((h) => h.os !== 'windows');
  const unreachable = [];
  const results = await Promise.all(posix.map(async (host) => {
    const probeHost = host.ssh_target ? host : null;
    const [codex, gemini] = await Promise.all([
      codexAccounts(probeHost).catch(() => { unreachable.push(host.name); return null; }),
      geminiAccountsWithUsage(probeHost).catch(() => []),
    ]);
    return { host, probeHost, codex, gemini };
  }));
  byIdentity.unreachable = unreachable;

  const blank = (identity, init) => ({
    identity, email: null, name: null, kind: null, label: null, detail: null,
    signedInOn: [], fiveHour: null, sevenDay: null, budget: null, extraEnabled: false,
    ok: false, reason: null, checkedAt: null, agents: [], ...init,
    providers: [init.provider],
  });
  const attach = (plan, host, probeHost, account, provider) => {
    if (!includeAgents) return;
    for (const agent of agents) {
      if (!agentUsesAccount(agent, probeHost, account, provider)) continue;
      if (plan.agents.some((a) => a.id === agent.id)) continue;
      plan.agents.push({ id: agent.id, name: agent.name, status: agent.status, host: host.name, provider });
    }
  };

  for (const { host, probeHost, codex, gemini } of results) {
    for (const acc of (codex && codex.accounts) || []) {
      const identity = acc.kind === 'oauth' && acc.email ? `codex:${acc.email}`
        : acc.kind === 'api' && acc.keyFingerprint ? `api:${acc.keyFingerprint}`
          : `${host.name}:${dirKey(acc.dir)}`;
      let plan = byIdentity.get(identity);
      if (!plan) {
        plan = blank(identity, {
          provider: 'codex',
          email: acc.email || null,
          name: acc.email || (acc.kind === 'api' ? `${acc.dir.split('/').pop()} · API key` : `${host.name}:${acc.dir}`),
          kind: acc.kind === 'oauth' ? (acc.plan || 'chatgpt') : acc.kind,
          label: acc.isDefault ? 'Default' : acc.dir.split('/').pop(),
          reason: acc.kind === 'api' ? 'API key — billed per token, no plan window' : acc.reason,
        });
        byIdentity.set(identity, plan);
      }
      if (!plan.providers.includes('codex')) plan.providers.push('codex');
      plan.signedInOn.push({ host: host.name, dir: acc.dir, loggedIn: acc.kind !== 'none', provider: 'codex' });
      // Several hosts may hold the same login: keep the newest reading.
      const w = acc.windows || {};
      if (acc.kind === 'oauth' && (w.fiveHour || w.sevenDay)
          && (!plan.asOf || String(acc.asOf) > String(plan.asOf))) {
        plan.ok = true;
        plan.fiveHour = w.fiveHour || null;
        plan.sevenDay = w.sevenDay || null;
        plan.asOf = acc.asOf;
        plan.checkedAt = acc.asOf;
        plan.reason = null;
        plan.limitReached = (acc.rateLimits && acc.rateLimits.limitReached) || null;
        // The windows Codex has not reported (an edu plan has no 5-hour one) are
        // absent, not zero.
        plan.windowsReported = Object.keys(w);
      } else if (!plan.ok && !plan.reason) {
        plan.reason = acc.reason;
      }
      attach(plan, host, probeHost, { dir: acc.dir, isDefault: acc.isDefault }, 'codex');
    }

    for (const acc of gemini || []) {
      const identity = acc.email ? `agy:${acc.email}` : `${host.name}:${dirKey(acc.dir)}`;
      let plan = byIdentity.get(identity);
      if (!plan) {
        plan = blank(identity, {
          provider: 'antigravity',
          email: acc.email || null,
          name: acc.email || `${host.name}:${acc.dir}`,
          kind: acc.authMethod || 'google',
          label: acc.label,
        });
        byIdentity.set(identity, plan);
      }
      plan.signedInOn.push({ host: host.name, dir: acc.dir, loggedIn: acc.loggedIn, provider: 'antigravity' });
      const u = acc.usage || {};
      if (u.ok && !plan.ok) {
        plan.ok = true;
        plan.groups = u.groups;
        plan.fiveHour = u.fiveHour;
        plan.sevenDay = u.sevenDay;
        plan.checkedAt = u.checkedAt;
        plan.reason = null;
      } else if (!plan.ok) {
        // Keep the most useful explanation: a host that has agy but an old one says
        // more than a host where this login merely exists.
        plan.reasons = plan.reasons || [];
        if (u.reason) plan.reasons.push(`${host.name}: ${u.reason}`);
        plan.reason = plan.reasons.join('; ');
      }
      attach(plan, host, probeHost, { dir: acc.dir, isDefault: acc.isDefault }, 'antigravity');
    }
  }
}
