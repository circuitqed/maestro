import * as childProcess from 'child_process';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { updateHostStatus } from './db.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

// Default PATH prefix for remote hosts (e.g. macOS where non-interactive
// SSH gets a bare PATH and tmux/claude live in /opt/homebrew/bin)
export const DEFAULT_PATH_PREFIX = '/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin';

// Ensure the SSH ControlMaster socket directory exists
try {
  fs.mkdirSync(path.join(os.homedir(), '.ssh', 'sockets'), { recursive: true, mode: 0o700 });
} catch (e) { /* best effort */ }

/**
 * A host is remote when it has an ssh_target; NULL => local
 */
export function isRemote(host) {
  return !!(host && host.ssh_target);
}

/**
 * A Windows host: OpenSSH with PowerShell as the login shell and psmux (a Windows
 * tmux clone that answers to `tmux`) as the multiplexer. Every command for it is a
 * POWERSHELL script, not sh -- see windowsCommand() and shellFor().
 */
export function isWindows(host) {
  return !!(host && host.ssh_target && host.os === 'windows');
}

/**
 * An absolute path, POSIX (`/home/x`) or Windows (`C:\Users\x`, `C:/Users/x`).
 * Paths are spliced into commands, so a relative one would silently resolve
 * against whatever directory the remote shell starts in.
 */
export function isAbsolutePath(p) {
  const s = typeof p === 'string' ? p.trim() : '';
  return s.startsWith('/') || /^[A-Za-z]:[\\/]/.test(s);
}

/**
 * Session names get spliced into shell commands, so restrict them strictly
 */
export function isValidSessionName(name) {
  return /^[A-Za-z0-9._-]+$/.test(name || '');
}

/**
 * Single-quote a string for POSIX shells
 */
export function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * Single-quote a string for PowerShell. Inside '...' nothing expands; the only
 * escape is doubling the quote -- and PowerShell also treats the typographic single
 * quotes (U+2018..U+201B) as quote characters, so those are doubled too, or a pasted
 * ’ would end the string early.
 */
export function psQuote(s) {
  return `'${String(s).replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
}

// Prepended to every Windows script. Without the encodings, PowerShell 5.1 decodes a
// native program's output (psmux's capture-pane, which carries the composer's ❯) in
// the OEM code page and re-encodes it on the way out, so it arrives as mojibake. The
// progress preference stops a "Preparing modules for first use" CLIXML blob on stderr.
const PS_PRELUDE =
  "$ProgressPreference='SilentlyContinue'; " +
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; ' +
  '$OutputEncoding = [Console]::OutputEncoding; ';

/**
 * The command line that runs PowerShell `script` on a Windows host.
 *
 * -EncodedCommand takes the script as base64 UTF-16LE, so nothing in it ever meets
 * a quoting layer: not ssh's, not the remote login shell's (PowerShell or cmd), not
 * PowerShell's own command-line parser. The result is [A-Za-z0-9+/= -] only.
 * Windows caps a command line at 32767 chars, so a script must stay under ~12k
 * chars (the base64 of UTF-16 is ~2.7x); callers that send big text chunk it.
 */
export function windowsCommand(host, script, { profile = false } = {}) {
  const prefix = host && host.path_prefix
    ? `$env:PATH = ${psQuote(host.path_prefix)} + ';' + $env:PATH; `
    : '';
  const b64 = Buffer.from(PS_PRELUDE + prefix + script, 'utf16le').toString('base64');
  return `powershell ${profile ? '' : '-NoProfile '}-NonInteractive -EncodedCommand ${b64}`;
}

/**
 * The command a psmux session runs to host an agent on Windows: PowerShell, kept
 * open after `script` ends (-NoExit, the counterpart of the trailing `exec bash`, so
 * the pane survives the agent exiting and anything typed there inherits the same
 * environment). Encoded for the same reason as windowsCommand: psmux hands the
 * command to `pwsh -Command`, one more parser that would otherwise see the quotes.
 */
export function windowsLaunchCommand(script) {
  return `powershell -NoLogo -NoExit -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
}

/**
 * The per-host shell adapter: the few constructs Maestro's commands need, spelled
 * for the host's shell. Callers build a command from these instead of branching on
 * the OS themselves, where the command is the same apart from its plumbing.
 *
 *   quote(s)          a literal argument
 *   target(name)      a tmux -t for a SESSION
 *   pane(name)        a tmux -t for a session's active PANE
 *   seq(cmds)         run in order, stop at the first failure, exit with its code
 *   sleep(seconds)
 *   quiet(cmd)        discard stderr
 *   exitCode(cmd)     run cmd, exit with ITS exit code
 *   dirExists(path)   exit 0 if a directory, 1 if not
 *   mkdirP(path)
 *
 * psmux differs from tmux on targets: it has NO prefix matching (so a bare name is
 * already exact), and it does not understand tmux's `=name` exact-match syntax on
 * every command -- `kill-session -t =name` returns 0 and kills nothing, and
 * `attach -t =name` says the session doesn't exist. So Windows targets are bare.
 */
const POSIX_SHELL = {
  kind: 'posix',
  quote: (s) => shellQuote(s),
  target: (name) => shellQuote(`=${name}`),
  pane: (name) => shellQuote(`=${name}:`),
  seq: (cmds) => cmds.join(' && '),
  sleep: (sec) => `sleep ${Number(sec)}`,
  quiet: (cmd) => `${cmd} 2>/dev/null`,
  exitCode: (cmd) => cmd,
  dirExists: (p) => `test -d ${shellQuote(p)}`,
  mkdirP: (p) => `mkdir -p ${shellQuote(p)}`,
};

const WINDOWS_SHELL = {
  kind: 'windows',
  quote: (s) => psQuote(s),
  target: (name) => psQuote(name),
  pane: (name) => psQuote(name),
  // PowerShell 5.1 has no &&. A native program's status is $LASTEXITCODE; the
  // explicit exit makes the script's own exit code that of the last command, so
  // callers can tell "tmux said no" (1) from "ssh failed" (255) as on POSIX.
  seq: (cmds) => cmds.map((c) => `${c}; if ($LASTEXITCODE) { exit $LASTEXITCODE }`).join('; ') + '; exit 0',
  sleep: (sec) => `Start-Sleep -Milliseconds ${Math.round(Number(sec) * 1000)}`,
  quiet: (cmd) => `${cmd} 2>$null`,
  exitCode: (cmd) => `${cmd}; exit $LASTEXITCODE`,
  dirExists: (p) => `if (Test-Path -LiteralPath ${psQuote(p)} -PathType Container) { exit 0 } else { exit 1 }`,
  mkdirP: (p) => `$null = New-Item -ItemType Directory -Force -Path ${psQuote(p)}; if (-not $?) { exit 1 }`,
};

export function shellFor(host) {
  return isWindows(host) ? WINDOWS_SHELL : POSIX_SHELL;
}

/**
 * Base ssh args: batch mode, short timeout, connection multiplexing
 */
export function sshBaseArgs(host) {
  const controlPath = path.join(os.homedir(), '.ssh', 'sockets', 'maestro-%r@%h-%p');
  return [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=5',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${controlPath}`,
    '-o', 'ControlPersist=600',
  ];
}

/**
 * Prefix a remote command with a PATH export so tmux/claude resolve
 * under the bare non-interactive SSH environment
 */
export function remoteWrap(host, command) {
  if (isWindows(host)) return windowsCommand(host, command);
  const prefix = host.path_prefix || DEFAULT_PATH_PREFIX;
  return `export PATH=${prefix}:$PATH; ${command}`;
}

/**
 * Run a shell command on a host (local exec or remote via ssh).
 * Resolves {stdout, stderr}; throws on non-zero exit with err.code set,
 * matching promisified exec semantics.
 */
export async function execOnHost(host, command, opts = {}) {
  if (!isRemote(host)) {
    return execAsync(command, { timeout: 15000, ...opts });
  }
  return execFileAsync(
    'ssh',
    [...sshBaseArgs(host), host.ssh_target, remoteWrap(host, command)],
    { timeout: 15000, ...opts }
  );
}

/**
 * Did this fail because we couldn't reach the host at all (as opposed to the
 * remote command itself failing)? ssh exits 255 for every transport-level
 * failure — connect timeout, refused, DNS, auth, host key — and our own
 * execFile timeout shows up as a kill.
 */
/**
 * Run a command on `host` with `input` on its stdin.
 *
 * execOnHost uses execFile, which cannot feed stdin, so anything large or secret
 * had to go in argv -- where it is world-readable from /proc and may blow the
 * command-length limit. A swarm worker's prompt is both large and
 * attacker-influenceable, so it rides stdin instead.
 */
export function execOnHostWithInput(host, command, input, opts = {}) {
  const { spawn } = childProcess;
  const [file, args] = isRemote(host)
    ? ['ssh', [...sshBaseArgs(host), host.ssh_target, remoteWrap(host, command)]]
    : ['sh', ['-c', command]];
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('timed out')); },
      opts.timeout || 20000);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve({ stdout, stderr });
      const e = new Error(`exit ${code}`);
      e.stdout = stdout; e.stderr = stderr; e.code = code;
      reject(e);
    });
    child.stdin.on('error', () => { /* closed early; the close handler reports it */ });
    child.stdin.end(input);
  });
}

export function isHostUnreachable(err) {
  if (!err) return false;
  if (err.code === 255) return true;
  if (err.killed || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT') return true;
  return /Connection timed out|Connection refused|Could not resolve hostname|No route to host|Host is down|Operation timed out|Network is unreachable|Connection closed by remote host/i.test(
    `${err.message || ''} ${err.stderr || ''}`
  );
}

/**
 * A message safe and useful to show a user for a failed host command.
 *
 * execFile stringifies the ENTIRE argv into err.message ("Command failed: ssh -o
 * BatchMode=yes … tmux set-buffer -b … -- 'how did things go?' …"), so returning
 * err.message raw dumped the whole internal ssh invocation — including the text
 * the user had just typed — into the UI, while never actually saying the host was
 * asleep. Report the condition instead, and never echo the command.
 */
// A Windows login shell (PowerShell) writes its progress records to stderr as a
// CLIXML blob ("#< CLIXML" then <Objs ...>), which is never the error worth showing.
function isClixml(line) {
  return line.startsWith('#< CLIXML') || line.startsWith('<Objs ');
}

export function describeHostError(err, host) {
  const name = (host && host.name) || 'the host';
  if (isHostUnreachable(err)) {
    return `Can't reach host ${name} — it looks offline or asleep. The agent's session is untouched and will still be there when the host is back.`;
  }
  const stderr = String((err && err.stderr) || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !isClixml(l));
  if (stderr.length) return `Host ${name}: ${stderr[stderr.length - 1]}`;
  return `Host ${name}: command failed`;
}

/**
 * Build the {file, args} pair for pty.spawn to attach to a tmux session
 */
export function attachSpawnArgs(host, sessionName) {
  if (isWindows(host)) {
    // psmux attaches fine over `ssh -t` (verified on pippin-meas: renders, takes
    // input, resizes, and the session survives the ssh being killed), but only by
    // the BARE name -- see shellFor().
    return {
      file: 'ssh',
      args: [...sshBaseArgs(host), '-t', host.ssh_target,
        windowsCommand(host, `tmux attach-session -t ${psQuote(sessionName)}`)],
    };
  }
  // `=` forces an EXACT session match — tmux otherwise prefix-matches `-t`, so
  // attaching to `maestro` would land in `maestro_shell`. See tmux.js target().
  const exact = `=${sessionName}`;
  if (!isRemote(host)) {
    return { file: 'tmux', args: ['attach-session', '-t', exact] };
  }
  return {
    file: 'ssh',
    args: [
      ...sshBaseArgs(host),
      '-t',
      host.ssh_target,
      remoteWrap(host, `exec tmux attach-session -t ${shellQuote(exact)}`),
    ],
  };
}

/**
 * Test connectivity + tmux availability on a host; persists hosts.status
 */
export async function testHost(host) {
  try {
    const { stdout } = await execOnHost(host, 'tmux -V', { timeout: 10000 });
    updateHostStatus(host.id, 'online');
    return { ok: true, version: stdout.trim() };
  } catch (err) {
    updateHostStatus(host.id, 'offline');
    const raw = (err.stderr || err.message || 'Connection failed').toString().trim();
    const line = raw.split('\n').map((l) => l.trim()).find((l) => l && !isClixml(l));
    return { ok: false, error: line || 'Connection failed' };
  }
}
