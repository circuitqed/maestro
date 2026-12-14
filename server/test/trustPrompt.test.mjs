import test from 'node:test';
import assert from 'node:assert/strict';
import { trustAnswer } from '../services/trustPrompt.js';
import { isHomeDir } from '../services/agentStart.js';

test('unnumbered Claude dialog with the cursor on "No, exit"', () => {
  const pane = [
    ' Accessing workspace:', ' /home/projects/arxiver', '',
    ' Quick safety check: Is this a project you created or one you trust?',
    ' Claude Code will be able to read, edit, and execute files here.',
    ' Trusting this folder loads .claude/settings.json.', ' Security guide',
    ' ❯ No, exit', '   Yes, I trust this folder', ' enter to confirm · esc to cancel',
  ].join('\n');
  assert.deepEqual(trustAnswer(pane), ['Down', 'Enter']);
});

test('numbered dialog presses the Yes number', () => {
  const pane = 'Do you trust the files in this folder?\n\n❯ 1. Yes, I trust this folder\n  2. No, exit\n';
  assert.deepEqual(trustAnswer(pane), ['1']);
  const codex = 'Do you trust the contents of this directory?\n› x\n  1. Yes, continue\n❯ 2. No, quit\n';
  assert.deepEqual(trustAnswer(codex), ['1']);
});

test('cursor already on Yes just confirms', () => {
  assert.deepEqual(trustAnswer('Do you trust this folder?\n❯ Yes, I trust this folder\n  No, exit'), ['Enter']);
});

test('anything else is left alone', () => {
  assert.equal(trustAnswer('Do you want to proceed?\n❯ 1. Yes\n  2. No'), null); // permission prompt
  assert.equal(trustAnswer('Accessing workspace:\n❯ No, exit\n'), null); // Yes cut off
  assert.equal(trustAnswer('I trust this folder is fine.\n❯ \n'), null); // composer
  assert.equal(trustAnswer('Yes, I trust this folder\n❯ hello'), null); // no question
});

test('home directories are never pre-trusted', () => {
  for (const d of ['/home/dave', '/home/dave/', '/Users/dave', '/root', '/']) assert.equal(isHomeDir(d), true, d);
  for (const d of ['/home/projects/arxiver', '/Users/dave/dev/x', '/home/dave/x']) assert.equal(isHomeDir(d), false, d);
});

test('a reply quoting the dialog above the composer is left alone', () => {
  const pane = 'Do you trust this folder?\n❯ Yes, I trust this folder\n──────────────\n❯ \n──────────────';
  assert.equal(trustAnswer(pane), null);
});
