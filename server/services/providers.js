/**
 * Provider registry for agent CLI tools.
 * Each provider defines how to build the tmux command for its CLI.
 */
import { isWindows, isAbsolutePath, psQuote, windowsLaunchCommand } from './hosts.js';

// Quote `s` for splicing into a `bash -lc '...'` template: sh-single-quote,
// then re-escape every ' for the outer SQ context.
function quoteForBashLc(s) {
  const sqQuoted = `'${String(s).replace(/'/g, `'\\''`)}'`;
  return sqQuoted.replace(/'/g, `'\\''`);
}

/**
 * The Claude config directory an agent should run under, or null for the default.
 *
 * Claude Code keeps BOTH the OAuth credentials and the account identity inside its
 * config home, so pointing CLAUDE_CONFIG_DIR somewhere else is what lets a second
 * Anthropic account run on a host that is already signed in to another one. Set it
 * per agent via `config.claudeConfigDir`.
 *
 * Store a PATH here, never a token: a failing start surfaces the whole command in
 * the error message (agentStart re-throws it and the route returns err.message), and
 * the command line is visible to `ps` on the host. A directory path is inert there.
 *
 * Throws rather than falling back on a bad value. Silently reverting to the default
 * would run the agent as the WRONG ACCOUNT, which is both wrong and invisible --
 * much worse than refusing to start.
 */
export function claudeConfigDir(config) {
  const raw = config && config.claudeConfigDir;
  if (raw === undefined || raw === null || raw === '') return null;
  const dir = String(raw).trim();
  if (!isAbsolutePath(dir)) {
    throw new Error(
      `claudeConfigDir must be an absolute path (got ${JSON.stringify(raw)}). ` +
        'Claude Code rejects a relative config dir.'
    );
  }
  if (/[\r\n]/.test(dir)) throw new Error('claudeConfigDir must not contain newlines');
  return dir;
}

/**
 * The HOME an Antigravity agent should run under, or null for the default account.
 *
 * Same contract as claudeConfigDir -- a PATH only, never a token, and it THROWS on a
 * bad value rather than falling back. Reverting silently to the default would run the
 * agent as the wrong Google account, which is both wrong and invisible.
 *
 * Unlike CLAUDE_CONFIG_DIR this is a whole home directory, because agy has no
 * config-dir knob (see the antigravity buildCommand). Expect it to point at
 * ~/.agy-accts/<name>, scaffolded by scripts/add-gemini-account.sh.
 */
export function agyHome(config) {
  const raw = config && config.agyHome;
  if (raw === undefined || raw === null || raw === '') return null;
  const dir = String(raw).trim();
  if (!dir.startsWith('/')) {
    throw new Error(
      `agyHome must be an absolute path (got ${JSON.stringify(raw)}).`
    );
  }
  if (/[\r\n]/.test(dir)) throw new Error('agyHome must not contain newlines');
  return dir;
}

/**
 * The Codex config home an agent should run under, or null for the default.
 *
 * CODEX_HOME is Codex's equivalent of CLAUDE_CONFIG_DIR: it relocates config.toml,
 * which is where a custom model_provider (e.g. the Stanford AI API Gateway) lives.
 * Set per agent via `config.codexHome`.
 *
 * Throws rather than falling back, as claudeConfigDir does. Quietly reverting to
 * the default home would run the agent against the wrong provider -- and here the
 * wrong BILLING -- which is worse than refusing to start.
 */
export function codexHome(config) {
  const raw = config && config.codexHome;
  if (raw === undefined || raw === null || raw === '') return null;
  const dir = String(raw).trim();
  if (!dir.startsWith('/')) {
    throw new Error(`codexHome must be an absolute path (got ${JSON.stringify(raw)})`);
  }
  if (/[\r\n]/.test(dir)) throw new Error('codexHome must not contain newlines');
  return dir;
}

// Who this Codex agent is, and the warning that matters most for it: siblings share
// its working directory, so repo state is not evidence about its own past work.
function codexIdentity(agentName) {
  const name = String(agentName || '').replace(/[\r\n]/g, ' ').trim();
  if (!name) return '';
  return (
    `You are the agent named "${name}", one of several agents orchestrated by Maestro. ` +
    `Other agents share this working directory and git repository, so uncommitted changes, ` +
    `running jobs and recent commits are often theirs, not yours. Never adopt work you find ` +
    `in the repo as your own: if your conversation has no history of it, say the context is ` +
    `not yours and ask, rather than reconstructing a task from repo state.`
  );
}

const PROVIDERS = {
  claude: {
    id: 'claude',
    name: 'Claude Code',
    icon: 'claude',
    defaultFlags: '--dangerously-skip-permissions',
    envVars: ['ANTHROPIC_API_KEY'],
    monitorable: true,
    buildCommand(config, agentName, host) {
      if (isWindows(host)) return windowsClaudeCommand(config, agentName);
      // Remote hosts rely on the PATH prefix (see hosts.js); local uses the absolute path
      const binary = config.binaryPath || (host && host.ssh_target ? 'claude' : '/home/dave/.local/bin/claude');
      const flags = config.flags ?? this.defaultFlags;
      const nameFlag = agentName ? `--name ${quoteForBashLc(agentName)} ` : '';
      // Pin the transcript session id when the caller supplies one. The id is a
      // validated UUID (hex + dashes only), so it needs no quoting; guard anyway.
      // First start creates the session with --session-id; a restart must --resume
      // the same id instead (Claude rejects a --session-id that already exists).
      const sid = config.claudeSessionId;
      const validSid = sid && /^[0-9a-fA-F-]{36}$/.test(sid);
      const sessionFlag = validSid
        ? (config.claudeResume ? `--resume ${sid} ` : `--session-id ${sid} `)
        : '';
      // `export`, not a bare VAR=val prefix: the trailing `exec bash` keeps the pane
      // alive after claude exits, and that shell (where a human may well type
      // `claude` again by hand) must inherit the same account rather than silently
      // falling back to the default one.
      const cfgDir = claudeConfigDir(config);
      let envPrefix = cfgDir ? `export CLAUDE_CONFIG_DIR=${quoteForBashLc(cfgDir)}; ` : '';
      // A pinned model. --model alone is not enough for a non-Anthropic model behind
      // the gateway (DeepSeek): Claude Code still sends background work (titles,
      // summaries) to its haiku alias and subagents to sonnet/opus, so a "DeepSeek
      // agent" quietly ran part of every turn on Claude at Claude prices -- the very
      // thing the trial is meant to measure against. modelEverywhere points every
      // alias at the pinned model too. Off for Claude models, where routing a haiku
      // background call to opus would be the waste.
      const model = config.model ? String(config.model).replace(/[\r\n]/g, ' ').trim() : '';
      const modelFlag = model ? `--model ${quoteForBashLc(model)} ` : '';
      if (model && config.modelEverywhere) {
        const q = quoteForBashLc(model);
        envPrefix += ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
          'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']
          .map((v) => `export ${v}=${q}; `).join('');
      }
      return `bash -lc '${envPrefix}${binary} ${nameFlag}${sessionFlag}${modelFlag}${flags}; exec bash'`;
    },
  },
  codex: {
    id: 'codex',
    name: 'OpenAI Codex',
    icon: 'codex',
    // NOT --dangerously-bypass-approvals-and-sandbox any more. From 0.153.4 the
    // enterprise "regulated-workspace" baseline disallows approval_policy=never and
    // sandbox_mode=danger-full-access, so that flag is silently downgraded — the
    // agent prints two warnings at startup and then begins asking for approval on
    // ordinary commands, which is fatal for agents meant to run unattended.
    // workspace-write is the most permissive mode still permitted; the writable
    // roots and network access that make it behave like the old flag are set in
    // each host's ~/.codex/config.toml.
    defaultFlags: '--sandbox workspace-write',
    envVars: ['OPENAI_API_KEY'],
    monitorable: true,
    buildCommand(config, agentName) {
      const binary = config.binaryPath || 'codex';
      const flags = config.flags ?? this.defaultFlags;
      // Resuming the pinned rollout, so a restart keeps the conversation instead of
      // silently starting an empty one — the Codex equivalent of claude --resume.
      // `codex resume <SESSION_ID>` takes the id as a positional BEFORE the options,
      // and the id is a validated UUID (hex + dashes), so it needs no quoting.
      const rid = config.codexResumeId;
      const resume = rid && /^[0-9a-fA-F-]{36}$/.test(rid) ? `resume ${rid} ` : '';
      // A resumed session keeps the model it was created with, which is how an agent
      // silently stays on an old model across restarts. Pin it when configured.
      const model = config.model ? `-m ${quoteForBashLc(config.model)} ` : '';
      // Codex has no `--name`, so without this a Codex agent has no idea which agent
      // it is. Asked "where were we" with a fresh session, it reconstructs context from
      // the repo — and since the project convention is one SHARED working dir, the
      // uncommitted work it finds is usually a sibling's. (Observed: the
      // qubit-designer-sonnet agent reporting the transducer agent's v37/v39 campaign
      // as its own.) developer_instructions rides in as a developer message, so it
      // costs no turn. JSON.stringify emits a valid TOML basic string; the whole
      // key=value is one shell word so `-c` still gets its own argv.
      const identity = codexIdentity(agentName);
      const idFlag = identity ? `-c ${quoteForBashLc(`developer_instructions=${JSON.stringify(identity)}`)} ` : '';
      // A custom provider needs two things in the environment: CODEX_HOME so codex
      // reads the right config.toml, and that provider's env_key. The key is read
      // from a 0600 file by the shell at launch rather than spliced into the command,
      // so the secret never appears in argv or in `ps`.
      const home = codexHome(config);
      let envPrefix = '';
      if (home) {
        const q = quoteForBashLc(home);
        const keyVar = quoteForBashLc(config.codexKeyEnv || 'STANFORD_API_KEY');
        envPrefix = `export CODEX_HOME=${q}; `
          + `if [ -r ${q}/key ]; then export ${keyVar}="$(cat ${q}/key)"; fi; `;
      }
      return `bash -lc '${envPrefix}${binary} ${resume}${model}${idFlag}${flags}; exec bash'`;
    },
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    icon: 'antigravity',
    // Google's terminal agent (binary name `agy`, installed to ~/.local/bin by
    // https://antigravity.google/cli/install.sh). Same shape as the other two:
    // unattended agents cannot answer permission prompts, so approvals are skipped.
    defaultFlags: '--dangerously-skip-permissions',
    envVars: [],
    monitorable: true,
    buildCommand(config, agentName, host) {
      const binary = config.binaryPath || 'agy';
      const flags = config.flags ?? this.defaultFlags;
      // agy resumes with --continue (most recent) or --conversation <id>. The id is
      // not known until a conversation exists, so a restart continues the latest —
      // the closest equivalent to claude --resume without a pinned id to point at.
      const resume = config.agyResume ? '--continue ' : '';
      const model = config.model ? `--model ${quoteForBashLc(config.model)} ` : '';
      const effort = config.effort ? `--effort ${quoteForBashLc(config.effort)} ` : '';

      // Per-account isolation, and it has to be done the blunt way: agy keeps ONE
      // credential at $HOME/.gemini/antigravity-cli/antigravity-oauth-token and
      // offers no --config-dir or --account. Both plausible env vars were tested on
      // 1.4.7 and neither works -- ANTIGRAVITY_CONFIG_REL_DIR relocates nothing,
      // and AGY_ACCOUNT is ignored (a bogus value still authenticated). Overriding
      // HOME does work: agy then builds a fresh profile there and correctly says
      // "Please sign in".
      //
      // But HOME moves EVERYTHING, so two things must be repaired or the agent
      // breaks in ways that look unrelated to accounts:
      //   PATH  -- `bash -l` sources the new HOME's profile, which does not exist,
      //            so ~/.local/bin drops off and `agy` itself stops resolving.
      //   git/ssh -- scaffoldAgyHome symlinks .ssh/.gitconfig back to the real home,
      //            otherwise an agent can no longer push.
      // The real home is captured before HOME is reassigned, so PATH points at the
      // actual binaries rather than the account dir.
      const home = agyHome(config);
      const envPrefix = home
        ? `export AGY_REAL_HOME="$HOME"; export HOME=${quoteForBashLc(home)}; `
          + 'export PATH="$AGY_REAL_HOME/.local/bin:$PATH"; '
        : '';
      return `bash -lc '${envPrefix}${binary} ${resume}${model}${effort}${flags}; exec bash'`;
    },
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    icon: 'gemini',
    defaultFlags: '',
    envVars: ['GOOGLE_API_KEY'],
    monitorable: true,
    buildCommand(config) {
      const binary = config.binaryPath || 'gemini';
      const flags = config.flags ?? this.defaultFlags;
      return `bash -lc '${binary} ${flags}; exec bash'`;
    },
  },
  aider: {
    id: 'aider',
    name: 'Aider',
    icon: 'aider',
    defaultFlags: '',
    envVars: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
    monitorable: true,
    buildCommand(config) {
      const binary = config.binaryPath || 'aider';
      const flags = config.flags ?? this.defaultFlags;
      const model = config.model ? `--model ${config.model}` : '';
      return `bash -lc '${binary} ${model} ${flags}; exec bash'`.replace(/  +/g, ' ');
    },
  },
  custom: {
    id: 'custom',
    name: 'Custom',
    icon: 'custom',
    defaultFlags: '',
    envVars: [],
    monitorable: true,
    buildCommand(config) {
      if (!config.customCommand) throw new Error('Custom command is required');
      return `bash -lc '${config.customCommand}; exec bash'`;
    },
  },
  shell: {
    id: 'shell',
    name: 'Shell',
    icon: 'shell',
    defaultFlags: '',
    envVars: [],
    monitorable: false,
    buildCommand() {
      return null; // shell uses createSession(), not startProviderSession()
    },
  },
};

// Only Claude knows how to launch on a Windows host so far. The others build bash
// command lines; refusing is better than typing bash into PowerShell.
for (const p of Object.values(PROVIDERS)) {
  if (p.id === 'claude' || p.id === 'shell') continue;
  const build = p.buildCommand;
  p.buildCommand = function buildCommand(config, agentName, host) {
    if (isWindows(host)) throw new Error(`${p.name} agents are not supported on Windows hosts yet`);
    return build.call(this, config, agentName, host);
  };
}

/**
 * The Claude launch on a Windows host: the same flags as the bash form, with the
 * environment set the PowerShell way and every value in PowerShell single quotes.
 */
function windowsClaudeCommand(config, agentName) {
  const binary = config.binaryPath || 'claude';
  const flags = config.flags ?? PROVIDERS.claude.defaultFlags;
  const lines = [];
  const cfgDir = claudeConfigDir(config);
  if (cfgDir) lines.push(`$env:CLAUDE_CONFIG_DIR = ${psQuote(cfgDir)}`);
  const model = config.model ? String(config.model).replace(/[\r\n]/g, ' ').trim() : '';
  if (model && config.modelEverywhere) {
    for (const v of ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) {
      lines.push(`$env:${v} = ${psQuote(model)}`);
    }
  }
  const sid = config.claudeSessionId;
  const validSid = sid && /^[0-9a-fA-F-]{36}$/.test(sid);
  const args = [
    agentName ? `--name ${psQuote(agentName)}` : '',
    validSid ? (config.claudeResume ? `--resume ${sid}` : `--session-id ${sid}`) : '',
    model ? `--model ${psQuote(model)}` : '',
    flags,
  ].filter(Boolean).join(' ');
  lines.push(`& ${psQuote(binary)} ${args}`);
  return windowsLaunchCommand(lines.join('\n'));
}

export function getProvider(id) {
  return PROVIDERS[id] || PROVIDERS.custom;
}

/**
 * Does this provider id actually exist?
 *
 * getProvider() falls back to `custom` for anything unknown, which is right when
 * building a command (an unrecognised agent still gets a shell) and wrong for
 * validation -- it is never falsy, so `if (!getProvider(x))` rejects nothing. A
 * typo'd provider would have been stored verbatim and the agent would launch the
 * custom provider with no customCommand.
 */
export function hasProvider(id) {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, id);
}

export function getProviderList() {
  return Object.values(PROVIDERS);
}
