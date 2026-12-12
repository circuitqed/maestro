/**
 * Claude transcript lookups on a Windows host, in PowerShell -- the counterparts of
 * the find/ls/tail/grep pipelines in transcript.js.
 *
 * Paths come back with FORWARD slashes (C:/Users/slab/.claude-dave/projects/...).
 * PowerShell accepts them everywhere, and transcript.js's path handling (dirname by
 * /[^/]*$/, the id from /<uuid>.jsonl$/) then works unchanged.
 *
 * Claude encodes the cwd the same way on Windows: every non-alphanumeric becomes a
 * dash, so C:\Users\slab\claude-dave-work is projects\C--Users-slab-claude-dave-work
 * (checked on pippin-meas), and encodeCwd() needs no Windows case.
 */
import { execOnHost, psQuote } from './hosts.js';

// The Claude config home: the agent's CLAUDE_CONFIG_DIR, else %USERPROFILE%\.claude.
function homeExpr(configDir) {
  return configDir ? psQuote(configDir) : "(Join-Path $env:USERPROFILE '.claude')";
}

const SLASH = "-replace '\\\\', '/'"; // PowerShell: -replace '\\', '/'

function firstLine(stdout) {
  return String(stdout || '').split('\n').map((s) => s.trim()).find(Boolean) || null;
}

export async function findPinnedTranscript(host, sessionId, configDir = null) {
  const script =
    `$r = Join-Path ${homeExpr(configDir)} 'projects'; ` +
    `Get-ChildItem -LiteralPath $r -Directory -ErrorAction SilentlyContinue | ForEach-Object { ` +
    `$f = Join-Path $_.FullName ${psQuote(`${sessionId}.jsonl`)}; if (Test-Path -LiteralPath $f) { $f ${SLASH} } } | ` +
    'Select-Object -First 1';
  try {
    const { stdout } = await execOnHost(host, script);
    return firstLine(stdout);
  } catch {
    return null;
  }
}

/** Newest *.jsonl in projects/<enc>, or null. `enc` is [A-Za-z0-9-] (checked by the caller). */
export async function newestInEncodedDir(host, configDir, enc) {
  const script =
    `$d = Join-Path (Join-Path ${homeExpr(configDir)} 'projects') ${psQuote(enc)}; ` +
    'Get-ChildItem -LiteralPath $d -Filter *.jsonl -File -ErrorAction SilentlyContinue | ' +
    `Sort-Object LastWriteTime -Descending | Select-Object -First 1 | ForEach-Object { $_.FullName ${SLASH} }`;
  try {
    const { stdout } = await execOnHost(host, script);
    return firstLine(stdout);
  } catch {
    return null;
  }
}

/**
 * For the five newest transcripts in `dir`: "<newest timestamp>|<lines naming
 * pinnedId>|<path>|<agentName>", the same record newerTranscriptInAgentDir reads
 * from its POSIX pipeline. Null on failure.
 *
 * The tail is read with FileShare ReadWrite because Claude holds the live file open
 * for writing; a plain open would be refused.
 */
export async function candidateLines(host, dir, pinnedId) {
  const script = [
    `$pin = ${psQuote(pinnedId)}`,
    `Get-ChildItem -LiteralPath ${psQuote(dir)} -Filter *.jsonl -File -ErrorAction SilentlyContinue |`,
    '  Sort-Object LastWriteTime -Descending | Select-Object -First 5 | ForEach-Object {',
    '  $f = $_.FullName; $t = \'\'',
    '  try {',
    "    $fs = [IO.File]::Open($f, 'Open', 'Read', 'ReadWrite')",
    '    $n = [Math]::Min([long]200000, $fs.Length); $null = $fs.Seek(-$n, \'End\')',
    '    $b = New-Object byte[] $n; $null = $fs.Read($b, 0, $n); $fs.Close()',
    '    $m = [regex]::Matches([Text.Encoding]::UTF8.GetString($b), \'"timestamp":"([0-9T:.Z-]{20,})"\')',
    '    if ($m.Count) { $t = $m[$m.Count - 1].Groups[1].Value }',
    '  } catch {}',
    '  $c = @(Select-String -LiteralPath $f -SimpleMatch -Pattern $pin -ErrorAction SilentlyContinue).Count',
    '  $a = Select-String -LiteralPath $f -Pattern \'"agentName":"([^"]*)"\' -ErrorAction SilentlyContinue | Select-Object -First 1',
    '  $an = if ($a) { $a.Matches[0].Groups[1].Value } else { \'\' }',
    `  "$t|$c|$($f ${SLASH})|$an"`,
    '}',
  ].join('\n');
  try {
    const { stdout } = await execOnHost(host, script, { timeout: 25000 });
    return String(stdout || '').split('\n').map((x) => x.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * PowerShell for `tail -n k [-F] file`, streaming the file's raw bytes to stdout.
 *
 * Not Get-Content: `-Wait` produced no output at all over ssh in testing, and it
 * decodes and re-encodes every line. This copies bytes, so a transcript arrives
 * exactly as written. The start is found by counting newlines back from the end.
 *
 * Following, it has to notice on its own that nobody is reading any more, and
 * neither POSIX trick works on Windows (all measured on pippin-meas):
 *   - Windows OpenSSH leaves a channel's processes running when it closes;
 *   - sshd runs the command under a PowerShell wrapper (`powershell -c "..."`), and
 *     that wrapper neither passes stdin EOF on nor fails our writes -- a heartbeat
 *     kept "succeeding" after the ssh client was killed, as on macOS.
 * What does change is the sshd process: with a connection of its OWN (tailSpawnArgs
 * turns ControlMaster off for this), the per-connection sshd.exe exits when the
 * client goes. So the follower finds its nearest sshd.exe ancestor at start and
 * stops once that process is gone.
 */
export function tailScript(file, k, follow) {
  const n = Math.max(0, Number(k) || 0);
  return [
    // Stop: a write to a closed stdout must END the loop, not be reported and retried.
    "$ErrorActionPreference = 'Stop'",
    `$fs = [IO.File]::Open(${psQuote(file)}, 'Open', 'Read', 'ReadWrite, Delete')`,
    `$n = ${n}; $pos = $fs.Length; $start = 0; $count = 0; $chunk = New-Object byte[] 65536`,
    'while ($pos -gt 0) {',
    '  $sz = [int][Math]::Min(65536, $pos); $pos -= $sz; $null = $fs.Seek($pos, [IO.SeekOrigin]::Begin)',
    '  $r = $fs.Read($chunk, 0, $sz); $hit = $false',
    '  for ($i = $r - 1; $i -ge 0; $i--) { if ($chunk[$i] -eq 10) { $count++; if ($count -gt $n) { $start = $pos + $i + 1; $hit = $true; break } } }',
    '  if ($hit) { break }',
    '}',
    '$null = $fs.Seek($start, [IO.SeekOrigin]::Begin)',
    '$out = [Console]::OpenStandardOutput(); $b = New-Object byte[] 1048576',
    follow
      ? [
        '$sshd = $null; $q = $PID',
        'for ($d = 0; $d -lt 6 -and $q; $d++) {',
        '  $x = Get-CimInstance Win32_Process -Filter "ProcessId=$q"; if (-not $x) { break }',
        "  if ($x.Name -eq 'sshd.exe') { $sshd = $x.ProcessId; break }; $q = $x.ParentProcessId",
        '}',
        '$tick = 0',
      ].join('\n')
      : '',
    'while ($true) {',
    '  $r = $fs.Read($b, 0, $b.Length)',
    '  if ($r -gt 0) { $out.Write($b, 0, $r); $out.Flush(); continue }',
    follow
      ? [
        '  if ((++$tick % 5) -eq 0 -and $sshd -and -not (Get-Process -Id $sshd -ErrorAction SilentlyContinue)) { break }',
        '  if ($fs.Length -lt $fs.Position) { $null = $fs.Seek(0, [IO.SeekOrigin]::Begin) }',
        '  Start-Sleep -Milliseconds 400',
      ].join('\n')
      : '  break',
    '}',
    '$fs.Close()',
  ].filter(Boolean).join('\n');
}

/** The last k lines of `file` as text (cacheKeepalive's tail). */
export async function tailText(host, file, k, opts = {}) {
  const { stdout } = await execOnHost(host, tailScript(file, k, false), { timeout: 15000, maxBuffer: 64 * 1024 * 1024, ...opts });
  return String(stdout || '');
}
