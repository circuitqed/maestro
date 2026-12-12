/**
 * Typing arbitrary text into a psmux (Windows tmux) pane.
 *
 * psmux has no usable paste: `paste-buffer` exits 0 and inserts nothing into a
 * detached session, so text has to go in as `send-keys -l` -- and psmux's argument
 * handling is not tmux's. Measured on pippin-meas (psmux 3.3.5, PowerShell 5.1
 * calling it), each finding below is a rule this file follows:
 *
 *   an argument starting with `-`         dropped, parsed as a flag (even after --)
 *   ` ; ` (a lone semicolon token)        ends the command; the rest is dropped
 *   a newline                             truncates the argument there
 *   a tab                                 removed
 *   `\\` in an argument that has a `"`     collapsed to one backslash
 *
 * PowerShell 5.1 is a hazard of its own: it builds a native program's command line
 * without escaping `"`, and decides whether to wrap an argument in quotes by
 * scanning for spaces OUTSIDE quotes it sees -- so `\"a b` reached psmux as two
 * words. So the command line is built HERE, exactly, and handed to
 * Diagnostics.Process with no PowerShell argument binding at all: every text piece
 * is wrapped in "..." with `"` as \" (C runtime rules), a backslash run goes bare.
 *   everything else -- ' $ % ` # {} ~ unicode, #{formats}, \ on its own, \\\ runs,
 *   \" -- arrives literally.
 *
 * So a line is split into pieces: runs of backslashes on their own, and plain text
 * (no backslash) with every `"` written as `\"`, cut after any `;` that is followed
 * by whitespace. A plain piece never starts with `-` except at the start of a line
 * (after a backslash run the last backslash is moved onto it, `\-x`, which is
 * safe); there it is typed as " -..." and the space removed with Left/BSpace/Right.
 * A line break is `\` + Enter, which Claude Code's composer turns into a newline
 * (on every terminal) instead of submitting.
 */

const MAX_PIECE = 800;        // characters of text per send-keys
const MAX_SCRIPT = 9000;      // characters of PowerShell per execOnHost (32767-char cmdline, base64 of UTF-16)

function psq(s) {
  return `'${String(s).replace(/['‘’‚‛]/g, '$&$&')}'`;
}

// Split a plain run (no backslash/newline/tab) so no piece contains "; " and none is
// longer than MAX_PIECE, never cutting where the next piece would begin with `-`,
// `;` or whitespace-then-`;`.
function splitPlain(run) {
  const out = [];
  let cur = '';
  for (let i = 0; i < run.length; i++) {
    cur += run[i];
    const next = run[i + 1];
    const cutAfterSemi = run[i] === ';' && next !== undefined && /\s/.test(next);
    const tooLong = cur.length >= MAX_PIECE && next !== undefined && /[A-Za-z0-9]/.test(next);
    if (cutAfterSemi || tooLong) { out.push(cur); cur = ''; }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * The send-keys operations for `text`: a list of { lit } (typed literally) and
 * { key } (a tmux key name). Exported for tests.
 */
export function textOps(text) {
  const ops = [];
  const clean = String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    // Other control characters would be typed as keystrokes (ESC, ^C...). Drop them.
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  const lines = clean.split('\n');
  lines.forEach((line, li) => {
    const parts = line.split(/(\\+)/).filter((p) => p !== '');
    let atLineStart = true;
    for (let k = 0; k < parts.length; k++) {
      let part = parts[k];
      if (part[0] === '\\') {
        const nextPlain = parts[k + 1];
        if (nextPlain && nextPlain[0] === '-') {
          // Lend the last backslash to the following piece: `\-x` is safe, `-x` is not.
          if (part.length > 1) ops.push({ lit: part.slice(0, -1) });
          parts[k + 1] = `\\${nextPlain}`;
        } else {
          ops.push({ lit: part });
        }
        atLineStart = false;
        continue;
      }
      if (atLineStart && part[0] === '-') {
        const dashes = /^-+/.exec(part)[0];
        ops.push({ lit: ` ${dashes}` });
        for (let i = 0; i < dashes.length; i++) ops.push({ key: 'Left' });
        ops.push({ key: 'BSpace' });
        for (let i = 0; i < dashes.length; i++) ops.push({ key: 'Right' });
        part = part.slice(dashes.length);
      }
      atLineStart = false;
      if (!part) continue;
      // A piece that starts with a backslash (lent above) carries no `"` problem
      // unless it has a `\\`, which it cannot: it holds exactly one backslash.
      for (const p of splitPlain(part)) ops.push({ lit: p });
    }
    if (li < lines.length - 1) {
      // (A lone `\` arg is safe; see the measurements above.)
      ops.push({ lit: '\\' });
      ops.push({ key: 'Enter' });
    }
  });
  return ops;
}

// One argument, as the C runtime will parse it back. Pieces hold no backslash except
// a run on its own (bare: backslashes not followed by `"` are literal) or the single
// lent one before a `-`, so `"` is the only character needing an escape.
function crtArg(piece) {
  if (/^\\+$/.test(piece)) return piece;
  return `"${piece.replace(/"/g, '\\"')}"`;
}

// Starts tmux with a command line given verbatim (no PowerShell argument binding).
const PS_RAW_FN = [
  '$tmuxExe = (Get-Command tmux -ErrorAction Stop).Source',
  'function K([string]$a) {',
  '  $i = New-Object System.Diagnostics.ProcessStartInfo $tmuxExe, $a',
  '  $i.UseShellExecute = $false; $i.CreateNoWindow = $true',
  '  $p = [System.Diagnostics.Process]::Start($i); $p.WaitForExit()',
  '  if ($p.ExitCode) { exit $p.ExitCode }',
  '}',
].join('\n');

/**
 * PowerShell scripts that type `text` into the psmux session `name` (validated
 * [A-Za-z0-9._-], so it needs no quoting on a command line), split so each stays
 * well under the Windows command-line limit. Run them in order.
 */
export function windowsTextScripts(name, text) {
  if (!/^[A-Za-z0-9._-]+$/.test(name || '')) throw new Error('invalid session name');
  const scripts = [];
  let cur = [PS_RAW_FN];
  let size = PS_RAW_FN.length;
  for (const op of textOps(text)) {
    const line = op.lit !== undefined
      ? `K ${psq(`send-keys -t ${name} -l ${crtArg(op.lit)}`)}`
      : `K ${psq(`send-keys -t ${name} ${op.key}`)}`;
    if (size + line.length > MAX_SCRIPT && cur.length > 1) {
      scripts.push(cur.join('\n'));
      cur = [PS_RAW_FN];
      size = PS_RAW_FN.length;
    }
    cur.push(line);
    size += line.length + 1;
  }
  if (cur.length > 1) scripts.push(cur.join('\n'));
  return scripts;
}
