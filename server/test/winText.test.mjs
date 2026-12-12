// Typing into psmux (winText.js) and the Windows shell adapter (hosts.js).
// The rules these encode were measured on pippin-meas; see winText.js.
import test from 'node:test';
import assert from 'node:assert/strict';

const { textOps, windowsTextScripts } = await import('../services/winText.js');
const hosts = await import('../services/hosts.js');
const { normalizeWindowsPane } = await import('../services/tmux.js');

const lits = (ops) => ops.map((o) => (o.lit !== undefined ? `L[${o.lit}]` : `K[${o.key}]`)).join(' ');

test('winText: psmux-hostile pieces are split or rewritten', () => {
  // a lone " ; " ends a psmux command: cut after the semicolon
  assert.equal(lits(textOps('a ; b')), 'L[a ;] L[ b]');
  // backslash runs go alone; one is lent to a following dash
  assert.equal(lits(textOps('x\\\\-y')), 'L[x] L[\\] L[\\-y]');
  // a dash at the start of a line is typed after a space that is then deleted
  assert.equal(lits(textOps('-a')), 'L[ -] K[Left] K[BSpace] K[Right] L[a]');
  // newline = "\" + Enter (Claude's composer newline); tab = spaces; ESC dropped
  assert.equal(lits(textOps('a\nb\tc\x1b')), 'L[a] L[\\] K[Enter] L[b    c]');
  // quotes pass through textOps untouched (escaped later, on the command line)
  assert.equal(lits(textOps('say "hi"')), 'L[say "hi"]');
});

test('winText: scripts build exact command lines, no PowerShell binding', () => {
  const [s] = windowsTextScripts('mtest-1', 'it\'s "q"');
  assert.match(s, /function K\(\[string\]\$a\)/);
  // PowerShell single quotes doubled; " escaped C-runtime style inside "..."
  assert.ok(s.includes(`K 'send-keys -t mtest-1 -l "it''s \\"q\\""'`), s);
  assert.throws(() => windowsTextScripts('bad name', 'x'));
  // long text is split across scripts that each stay under the command-line limit
  const many = windowsTextScripts('m', 'a "b" \\ c ; '.repeat(3000));
  assert.ok(many.length > 1);
  for (const sc of many) assert.ok(hosts.windowsCommand(null, sc).length < 32767);
});

test('hosts: shell adapter and PowerShell quoting', () => {
  const win = { ssh_target: 'u@h', os: 'windows' };
  assert.equal(hosts.isWindows(win), true);
  assert.equal(hosts.isWindows({ ssh_target: null, os: 'windows' }), false);
  assert.equal(hosts.psQuote("a'b\u2019c"), "'a''b\u2019\u2019c'");
  assert.equal(hosts.shellFor(win).target('s1'), "'s1'");
  assert.equal(hosts.shellFor(null).target('s1'), "'=s1'");
  assert.ok(hosts.isAbsolutePath('C:\\Users\\x') && hosts.isAbsolutePath('C:/x') && hosts.isAbsolutePath('/x'));
  assert.ok(!hosts.isAbsolutePath('x/y') && !hosts.isAbsolutePath('C:x'));
  const cmd = hosts.remoteWrap(win, "tmux -V");
  assert.match(cmd, /^powershell -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
  const script = Buffer.from(cmd.split(' ').pop(), 'base64').toString('utf16le');
  assert.ok(script.endsWith('tmux -V'));
});

test('tmux: Windows pane normalisation restores option spacing only', () => {
  assert.equal(normalizeWindowsPane('❯1.Yes,Itrust\n2.No\n10.5 GB'), '❯ 1. Yes,Itrust\n2. No\n10.5 GB');
});
