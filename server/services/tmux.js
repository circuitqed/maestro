import { randomUUID } from 'crypto';
import { execOnHost, shellQuote, shellFor, isWindows, psQuote } from './hosts.js';
import { windowsTextScripts } from './winText.js';

/**
 * Shell-quoted EXACT target for a tmux `-t` argument.
 *
 * tmux treats `-t <name>` as a PATTERN, not a literal: it prefix-matches, so
 * `-t maestro` silently resolves to a session named `maestro_shell` when no
 * exact `maestro` exists. That made two agents whose names are prefixes of one
 * another share one session (input, capture, kill and attach all hit the wrong
 * one). The `=` prefix forces an exact-name match.
 */
function target(sessionName, host = null) {
  return shellFor(host).target(sessionName);
}

/**
 * Shell-quoted EXACT target for commands taking a target-PANE rather than a
 * target-session (send-keys, paste-buffer, capture-pane).
 *
 * A bare `=name` is not a valid pane target ("can't find pane"); the session must
 * be qualified with a trailing `:` so tmux resolves it to that session's active
 * window/pane — `=name:` — while still matching the session name exactly.
 */
export function paneTarget(sessionName, host = null) {
  return shellFor(host).pane(sessionName);
}

/**
 * Get list of available tmux sessions
 * @param {object|null} host - Host row (null => local)
 */
export async function getTmuxSessions(host = null) {
  try {
    const { stdout } = await execOnHost(host, 'tmux list-sessions -F "#{session_name}:#{session_attached}"');
    const lines = stdout.trim().split('\n').filter(Boolean);

    return lines.map((line) => {
      const [name, attached] = line.split(':');
      return {
        name,
        status: attached === '1' ? 'attached' : 'detached',
      };
    });
  } catch (err) {
    // tmux returns exit code 1 when no sessions exist
    if (err.code === 1 || err.message.includes('no server running')) {
      return [];
    }
    throw err;
  }
}

/**
 * Check if a tmux session exists
 */
export async function sessionExists(sessionName, host = null) {
  try {
    const sh = shellFor(host);
    await execOnHost(host, sh.exitCode(sh.quiet(`tmux has-session -t ${target(sessionName, host)}`)));
    return true;
  } catch (err) {
    // tmux has-session exits 1 when the session/server genuinely doesn't exist.
    // Anything else (ssh 255, ConnectTimeout, execFile timeout) means the host
    // state is unknown — surface it so callers don't treat "unreachable" as "gone".
    if (err.code === 1) return false;
    throw err;
  }
}

// Commands that mean "this pane is sitting at a prompt", i.e. whatever the session
// was supposed to run is not running. Deliberately just the shells: anything else
// (node, python, claude, codex, ssh, vim…) counts as a live program.
const SHELL_COMMANDS = new Set(['bash', 'zsh', 'sh', 'fish', 'dash', 'ksh', 'tcsh', 'csh', 'login', '-zsh', '-bash']);

/**
 * Is this session sitting at a bare shell prompt with nothing running in it?
 *
 * `pane_current_command` alone is NOT enough: a provider is launched as
 * `bash -lc 'claude …; exec bash'`, and tmux reports that pane as **bash** while
 * Claude is running happily inside it. Treating that as idle typed the launch
 * command into a live agent as a chat message. So also require the pane's process
 * to have no children — a bare shell has none, a shell running a provider has the
 * provider as a child.
 *
 * Unknown/unreadable => false, so we never disturb a session we can't inspect.
 */
export async function sessionIsBareShell(sessionName, host = null) {
  if (isWindows(host)) return windowsSessionIsBareShell(sessionName, host);
  try {
    const { stdout } = await execOnHost(
      host,
      // Split with awk, NOT `set -- $info`: ssh runs the host's login shell, which
      // on macOS is zsh — and zsh does not word-split an unquoted expansion. That
      // left the pid empty and the command as the whole "zsh 1234" string, so every
      // Mac session looked non-idle and adoption silently stopped working there.
      `info=$(tmux list-panes -t ${paneTarget(sessionName)} -F '#{pane_current_command} #{pane_pid}' | head -1); ` +
        `cmd=$(printf '%s\\n' "$info" | awk '{print $1}'); ` +
        `pid=$(printf '%s\\n' "$info" | awk '{print $2}'); ` +
        `kids=$(pgrep -P "$pid" 2>/dev/null | head -1); ` +
        `echo "$cmd ${'${kids:-none}'}"`
    );
    const [cmd, kids] = String(stdout).trim().split(/\s+/);
    if (!cmd) return false;
    const isShell = SHELL_COMMANDS.has(cmd.replace(/^-/, '').toLowerCase());
    return isShell && kids === 'none';
  } catch {
    return false;
  }
}

/**
 * Make sure the tmux server is up and any restore-on-start has finished, before
 * we decide whether an agent's session exists.
 *
 * The Mac mini runs tmux-continuum with `@continuum-restore on`. When no server is
 * running, the FIRST tmux command starts one — which fires tmux-resurrect's
 * restore, recreating the whole saved session set as bare shells in their saved
 * directories. That raced with Maestro's own `new-session`: the create hung (one
 * was still stuck after 3 minutes, orphaned on the host because our ssh had
 * already timed out at 15s), and the agent ended up bound to a restored husk
 * sitting in some unrelated project's directory — "it restored a tmux session into
 * a random directory".
 *
 * So start the server deliberately, wait for the session set to stop changing,
 * and only then look. Best-effort: on any failure we just proceed as before.
 */
export async function ensureTmuxServer(host = null) {
  // psmux has no resurrect/continuum restore to wait for.
  if (isWindows(host)) return 0;
  const script = [
    // Already up? Then there is no restore to wait for — report and return.
    `if tmux list-sessions >/dev/null 2>&1; then tmux list-sessions 2>/dev/null | wc -l | tr -d " "; exit 0; fi`,
    // We are starting it, so a restore is likely about to run. Give it a grace
    // period BEFORE watching for stability: the restore takes a moment to begin,
    // and two early polls of "0 sessions" otherwise look stable and we'd return
    // while the restore was still to come — which is exactly what raced before.
    `tmux start-server >/dev/null 2>&1 || true`,
    `sleep 2`,
    `prev=-1; stable=0; i=0; n=0`,
    `while [ "$i" -lt 60 ]; do`,
    `  n=$(tmux list-sessions 2>/dev/null | wc -l | tr -d " ")`,
    `  if [ "$n" = "$prev" ]; then stable=$((stable+1)); else stable=0; fi`,
    `  [ "$stable" -ge 3 ] && break`,
    `  prev=$n; i=$((i+1)); sleep 0.5`,
    `done`,
    `echo "$n"`,
  ].join('\n');
  try {
    const { stdout } = await execOnHost(host, script, { timeout: 60000 });
    return parseInt(String(stdout).trim(), 10) || 0;
  } catch {
    return 0; // never block a start on this
  }
}

/**
 * Create a new tmux session and optionally run a command
 * @param {string} sessionName - Name for the tmux session
 * @param {string} workingDir - Working directory for the session
 * @param {string} command - Command to run in the session
 * @param {object|null} host - Host row (null => local)
 */
export async function createSession(sessionName, workingDir = null, command = null, host = null) {
  await ensureTmuxServer(host); // let any continuum restore settle first
  // Check if session already exists
  if (await sessionExists(sessionName, host)) {
    return { name: sessionName, created: false, message: 'Session already exists' };
  }

  // Build the tmux command
  // Size the window explicitly. A detached session otherwise inherits tmux's
  // default-size and then whatever client attaches — a phone once left a session at
  // 40x6, which renders the agent's TUI unusable AND breaks pane parsing, because a
  // widget's options and footer fall off-screen (only "No, exit" was reachable on a
  // trust prompt). Start wide enough for widgets to draw in full.
  if (isWindows(host)) {
    // psmux runs the command through its default shell (pwsh -Command), and keeps
    // the pane alive itself when that is a -NoExit PowerShell; no `exec bash`.
    await execOnHost(host, windowsNewSession(sessionName, workingDir, command));
    return { name: sessionName, created: true };
  }
  let tmuxCmd = `tmux new-session -d -x ${TMUX_COLS} -y ${TMUX_ROWS} -s ${shellQuote(sessionName)}`;
  // Stamp the session's own name into its environment. Every process in the pane
  // inherits it, including agent shell tools that do not pass $TMUX through (Codex's
  // strips it), which is how `maestro-task` knows which agent is calling without
  // trusting a flag the agent could set.
  tmuxCmd += ` -e MAESTRO_SESSION=${shellQuote(sessionName)}`;

  if (workingDir) {
    tmuxCmd += ` -c ${shellQuote(workingDir)}`;
  }

  if (command) {
    // Run command with exec bash fallback so session stays open
    tmuxCmd += ` ${shellQuote(`${command}; exec bash`)}`;
  }

  await execOnHost(host, tmuxCmd);
  return { name: sessionName, created: true };
}

/**
 * Start a provider agent session with a given command
 * @param {string} sessionName - Name for the tmux session
 * @param {string} command - Shell command to run (e.g. "bash -lc 'claude --dangerously-skip-permissions; exec bash'")
 * @param {string} workingDir - Project path as working directory
 * @param {object|null} host - Host row (null => local)
 */
export async function startProviderSession(sessionName, command, workingDir = null, host = null) {
  await ensureTmuxServer(host); // let any continuum restore settle before we look
  if (await sessionExists(sessionName, host)) {
    // A session with the right NAME is not proof the provider is running in it.
    // The Mac mini restores its whole session set via tmux-continuum, and
    // tmux-resurrect brings panes back as bare shells (it doesn't re-run the
    // programs), so a restored `puzzleparlor-mini` looked "already running" while
    // Claude had never started — the agent showed green and was a plain zsh prompt.
    // Same trap for a session the user made by hand under a colliding name.
    // If the pane is idle at a prompt, launch the provider into it rather than
    // reporting a success that didn't happen. A session with something already
    // running is left strictly alone.
    if (await sessionIsBareShell(sessionName, host)) {
      // cd first: a restored pane keeps whatever directory it was saved in, which
      // need not be this agent's working dir (a restore had `inkglass` sitting in
      // the hot-qubits directory), and the provider must start in the right place.
      const line = isWindows(host)
        ? (workingDir ? `Set-Location -LiteralPath ${psQuote(workingDir)}; ${command}` : command)
        : (workingDir ? `cd ${shellQuote(workingDir)} && ${command}` : command);
      await sendText(sessionName, line, host);
      return { name: sessionName, created: true, adopted: true };
    }
    return { name: sessionName, created: false, alreadyRunning: true };
  }

  if (isWindows(host)) {
    await execOnHost(host, windowsNewSession(sessionName, workingDir, command));
    return { name: sessionName, created: true };
  }

  // Size the window explicitly. A detached session otherwise inherits tmux's
  // default-size and then whatever client attaches — a phone once left a session at
  // 40x6, which renders the agent's TUI unusable AND breaks pane parsing, because a
  // widget's options and footer fall off-screen (only "No, exit" was reachable on a
  // trust prompt). Start wide enough for widgets to draw in full.
  let tmuxCmd = `tmux new-session -d -x ${TMUX_COLS} -y ${TMUX_ROWS} -s ${shellQuote(sessionName)}`;
  // Stamp the session's own name into its environment. Every process in the pane
  // inherits it, including agent shell tools that do not pass $TMUX through (Codex's
  // strips it), which is how `maestro-task` knows which agent is calling without
  // trusting a flag the agent could set.
  tmuxCmd += ` -e MAESTRO_SESSION=${shellQuote(sessionName)}`;

  if (workingDir) {
    tmuxCmd += ` -c ${shellQuote(workingDir)}`;
  }

  tmuxCmd += ` ${shellQuote(command)}`;

  await execOnHost(host, tmuxCmd);
  return { name: sessionName, created: true };
}

/**
 * Start a Claude agent session (backward compatibility)
 */
export async function startAgentSession(sessionName, workingDir = null) {
  const command = "bash -lc '/home/dave/.local/bin/claude --dangerously-skip-permissions; exec bash'";
  return startProviderSession(sessionName, command, workingDir);
}

/**
 * Kill a tmux session
 */
export async function killSession(sessionName, host = null) {
  try {
    // psmux exits 0 for a session that isn't there, so the caller's "killed" is
    // only as good as that; it matches the POSIX outcome (the session is gone).
    await execOnHost(host, shellFor(host).exitCode(`tmux kill-session -t ${target(sessionName, host)}`));
    return { name: sessionName, killed: true };
  } catch (err) {
    if (err.message.includes('session not found') || err.message.includes("can't find session")) {
      return { name: sessionName, killed: false, message: 'Session not found' };
    }
    throw err;
  }
}

/**
 * Inject a literal block of text into a tmux session as if typed, then press Enter.
 *
 * Unlike sendKeys (which interpolates the argument as tmux KEY NAMES, so "Enter"
 * or "C-c" would be interpreted), this pastes `text` verbatim via the tmux paste
 * buffer — words like "Enter", newlines, quotes, and shell metacharacters are all
 * inert. `text` is passed as a single shell-quoted argument so it cannot break out
 * at the local sh (or the remote ssh login shell) layer. A per-call named buffer
 * avoids racing on tmux's global buffer stack when multiple sends overlap.
 *
 * @param {string} sessionName - Target tmux session
 * @param {string} text - Literal text to inject (no trailing newline needed)
 * @param {object|null} host - Host row (null => local)
 */
export async function sendText(sessionName, text, host = null, { verify = true } = {}) {
  if (isWindows(host)) return windowsSendText(sessionName, text, host, { verify });
  const s = paneTarget(sessionName);

  // A fingerprint of the bottom of the pane — the composer plus the status line.
  // Comparing this before/after the paste needs no knowledge of what the TUI chose to
  // show (literal text for a short paste, "[Pasted text #1 +3 lines]" for a bracketed
  // one) and survives wrapping, which defeated matching a single prompt line: once
  // the content is wider than the pane, appending to it leaves that first line
  // unchanged. Bias is deliberate — if the tail is moving for any reason (a spinner
  // while the agent works) we conclude "landed" and submit, i.e. behave as before.
  // Only a completely static tail means the paste truly went nowhere.
  //
  // Blank lines are dropped first. A freshly started TUI draws at the TOP of a tall
  // pane, so the bottom 12 rows were all empty: the fingerprint never moved, every
  // send to a new agent was judged undelivered, pasted twice and never submitted.
  const readTail = async () => {
    try {
      const { stdout } = await execOnHost(
        host,
        `tmux capture-pane -p -t ${s} | grep -v '^[[:space:]]*$' | tail -12 | cksum`
      );
      return String(stdout).trim() || null;
    } catch {
      return null; // can't read it — fall back to a blind send rather than refusing
    }
  };

  // A non-echoing prompt (ssh asking for a password) cannot be verified this way:
  // nothing it accepts ever shows on screen, so the tail is identical afterwards and
  // the check would conclude the paste vanished and withhold the Enter — leaving the
  // password typed but never submitted. Callers that know the prompt is silent pass
  // verify:false and get the old blind paste-and-submit.
  const before = verify ? await readTail() : null;
  let landed = before === null ? null : false;

  // Two attempts. Nothing is submitted until the text is confirmed in the composer,
  // so a retry cannot double-post: at worst the text sits there twice, which is
  // visible, whereas a silently dropped paste is not.
  for (let attempt = 0; attempt < 2 && landed !== true; attempt++) {
    const buf = `maestro-${randomUUID()}`;
    await execOnHost(
      host,
      `tmux set-buffer -b ${shellQuote(buf)} -- ${shellQuote(text)} && ` +
        // -p is essential: it delivers a BRACKETED paste when the TUI has asked for
        // one. Without it tmux replays the buffer as raw keys, so every newline in a
        // multi-line message acts as Enter and submits a fragment — a message with an
        // attachment list arrived as three separate turns with the last @path
        // stranded in the box. Bracketed, the whole thing lands atomically.
        `tmux paste-buffer -d -p -b ${shellQuote(buf)} -t ${s}`
    );
    // The TUIs ingest a bracketed paste asynchronously, so an Enter sent in the same
    // instant can arrive before the paste is committed and be dropped.
    await new Promise((r) => setTimeout(r, 500));
    if (before === null) break;
    const after = await readTail();
    if (after === null) { landed = null; break; }
    if (after !== before) landed = true;
  }

  if (landed === false) return { delivered: false };
  await execOnHost(host, `tmux send-keys -t ${s} Enter`);
  return { delivered: true };
}

/**
 * Answer an interactive numbered select (e.g. Claude Code's AskUserQuestion) by
 * pressing the option's number key, which selects and submits it immediately.
 *
 * @param {string} sessionName - Target tmux session
 * @param {number} choice - The option number (1-9) to press
 * @param {object|null} host - Host row (null => local)
 */
export async function sendAnswer(sessionName, choice, host = null) {
  const digit = String(parseInt(choice, 10));
  if (!/^[1-9]$/.test(digit)) throw new Error('choice must be 1-9');
  const sh = shellFor(host);
  await execOnHost(host, sh.exitCode(`tmux send-keys -t ${paneTarget(sessionName, host)} ${sh.quote(digit)}`));
}

// Keys the chat is allowed to press. A digit answers a numbered select; the
// arrows + Enter drive widgets that AREN'T lists — /effort is a slider
// (low·medium·high·xhigh·max·ultracode) moved with ←/→, which no amount of
// number-pressing can operate. Deliberately a whitelist: this sends keystrokes
// into a live agent, so it must never become an arbitrary-input channel.
// Geometry for new sessions. Wide enough that Claude/Codex widgets render in full —
// the chat parses prompts out of the pane, so a cramped window silently removes
// options (notably "Yes, I trust this folder", leaving only "No, exit" visible).
const TMUX_COLS = 120;
const TMUX_ROWS = 40;

const ALLOWED_KEYS = new Set([
  'Left', 'Right', 'Up', 'Down', 'Enter', 'Escape', 'Space', 'Tab', 'BSpace',
  ...'0123456789abcdefghijklmnopqrstuvwxyz'.split(''),
]);

/**
 * Press a bounded sequence of keys in the agent's pane.
 * Each key is validated against ALLOWED_KEYS and shell-quoted; the sequence is
 * capped so a bad caller can't hold the pane hostage.
 */
export async function sendKeys(sessionName, keys, host = null) {
  const list = (Array.isArray(keys) ? keys : [keys]).map(String);
  if (!list.length) throw new Error('no keys given');
  if (list.length > 40) throw new Error('too many keys (max 40)');
  for (const k of list) {
    if (!ALLOWED_KEYS.has(k)) throw new Error(`key not allowed: ${k}`);
  }
  const sh = shellFor(host);
  const t = paneTarget(sessionName, host);
  // One send-keys per key, chained: tmux treats multiple args as separate keys
  // anyway, but sending them individually keeps the quoting trivial to reason about.
  const cmd = sh.seq(list.map((k) => `tmux send-keys -t ${t} ${sh.quote(k)}`));
  await execOnHost(host, cmd);
}

/**
 * Capture the current visible pane content of a session (for detecting an active
 * interactive prompt that isn't in the transcript yet).
 */
export async function capturePane(sessionName, host = null) {
  const { stdout } = await execOnHost(host, `tmux capture-pane -t ${paneTarget(sessionName, host)} -p`);
  return isWindows(host) ? normalizeWindowsPane(stdout) : stdout;
}

/**
 * psmux's capture-pane drops cells the program skipped with a cursor move instead
 * of writing a space -- and ConPTY sends runs of spaces as exactly such moves -- so
 * a Claude select on Windows can capture as `❯1.Yes,Itrustthisfolder`. The pane
 * parsers (isQuestionWidget, looksLikePrompt) key on `❯ 1. ` at the start of a line,
 * so put back the one space a TUI always draws after the cursor and after an
 * option's number. Nothing else is touched: missing spaces inside text stay missing.
 */
export function normalizeWindowsPane(text) {
  return String(text).split('\n').map((l) => l
    .replace(/^(\s*❯)(?=[^\s])/, '$1 ')
    .replace(/^(\s*(?:❯\s*)?\d+[.)])(?=[^\s\d])/, '$1 ')).join('\n');
}

// ---------------------------------------------------------------------------
// Windows (psmux) specifics. Everything below builds PowerShell, run by execOnHost
// through -EncodedCommand (hosts.windowsCommand), so the only quoting in play is
// PowerShell's own single quotes (psQuote).
// ---------------------------------------------------------------------------

/**
 * new-session on psmux. `command` must be a single PowerShell-safe command line --
 * providers build `powershell -NoLogo -NoExit -EncodedCommand <b64>`, which has no
 * characters that any layer could reinterpret. The session name is charset-checked
 * by every caller, and psmux accepts `-e` and `-c` like tmux.
 */
function windowsNewSession(sessionName, workingDir, command) {
  let cmd = `tmux new-session -d -x ${TMUX_COLS} -y ${TMUX_ROWS} -s ${psQuote(sessionName)}`;
  cmd += ` -e ${psQuote(`MAESTRO_SESSION=${sessionName}`)}`;
  // A trailing backslash before the closing quote PowerShell 5.1 adds around an
  // argument with spaces would escape that quote; a directory never needs one.
  if (workingDir) cmd += ` -c ${psQuote(String(workingDir).replace(/[\\/]+$/, '') || workingDir)}`;
  if (command) cmd += ` ${psQuote(command)}`;
  return `${cmd}; exit $LASTEXITCODE`;
}

// Windows shells, as psmux reports pane_current_command (no .exe).
const WINDOWS_SHELLS = new Set(['pwsh', 'powershell', 'cmd']);

/**
 * sessionIsBareShell for psmux: the pane's process is a shell AND it has no child
 * besides a console host. psmux launches a session's command as `pwsh -Command
 * <cmd>`, so a pane running an agent is pwsh with powershell (then claude) under it.
 */
async function windowsSessionIsBareShell(sessionName, host) {
  const script = [
    `$l = @(tmux list-panes -t ${psQuote(sessionName)} -F '#{pane_current_command} #{pane_pid}')[0]`,
    "if (-not $l) { exit 0 }",
    "$c, $p = -split $l",
    '$k = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$([int]$p)" | ' +
      "Where-Object { $_.Name -ne 'conhost.exe' -and $_.Name -ne 'OpenConsole.exe' })",
    '"$c $(if ($k.Count) { $k[0].ProcessId } else { \'none\' })"',
  ].join('\n');
  try {
    const { stdout } = await execOnHost(host, script, { timeout: 20000 });
    const [cmd, kids] = String(stdout).trim().split(/\s+/);
    if (!cmd) return false;
    return WINDOWS_SHELLS.has(cmd.replace(/\.exe$/i, '').toLowerCase()) && kids === 'none';
  } catch {
    return false;
  }
}

/**
 * sendText for psmux, which has no working paste: `paste-buffer` exits 0 and pastes
 * nothing into a detached session (pippin-meas, psmux 3.3.5). So the text is TYPED
 * with send-keys -l, in pieces that survive psmux's argument handling (winText.js),
 * a line break being Claude's `\` + Enter. Same verify-then-submit contract as the
 * POSIX path: nothing is submitted until the pane is seen to change.
 */
async function windowsSendText(sessionName, text, host, { verify = true } = {}) {
  const t = psQuote(sessionName);
  const readTail = async () => {
    try {
      const { stdout } = await execOnHost(
        host,
        `tmux capture-pane -p -t ${t} | Where-Object { $_.Trim() } | Select-Object -Last 12 | Out-String`
      );
      return String(stdout);
    } catch {
      return null;
    }
  };
  const before = verify ? await readTail() : null;
  // One attempt only: typed keys cannot be told apart from a slow redraw, and a
  // second attempt would type the whole message twice into a composer that took it.
  for (const script of windowsTextScripts(sessionName, text)) {
    await execOnHost(host, script, { timeout: 30000 });
  }
  await new Promise((r) => setTimeout(r, 500));
  if (before !== null) {
    const after = await readTail();
    if (after !== null && after === before) return { delivered: false };
  }
  await execOnHost(host, `tmux send-keys -t ${t} Enter; exit $LASTEXITCODE`);
  return { delivered: true };
}
