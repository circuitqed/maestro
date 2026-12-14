import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGuard, classify, agentJobs } from '../services/hostGuard.js';

const MAC = `os=Darwin
mem=8
swapfree=-1
disk=/System/Volumes/Data|245000000000|3200000000
pane=mtg-deckbuilder 100
pane=lazykey 200
p=100 1 100 3000 -bash
p=101 100 100 400000 /Users/dave/.local/bin/claude
p=102 101 102 3000 /bin/bash
p=103 102 102 50000 cargo
p=104 103 102 5600000 rustc
p=105 103 102 2000000 rustc
p=106 101 106 90000 node
p=200 1 200 3000 -bash
p=201 200 200 300000 /Users/dave/.local/bin/claude
p=300 1 300 1500000 Google Chrome
`;

test('parses and classifies a critical mac', () => {
  const g = parseGuard(MAC);
  assert.equal(g.mem, 8);
  assert.equal(g.panes.length, 2);
  const c = classify(g);
  assert.equal(c.state, 'critical');
  assert.match(c.why.join(), /memory 8%/);
});

test('picks the whole build group, never the agent CLI or Chrome', () => {
  const jobs = agentJobs(parseGuard(MAC));
  assert.equal(jobs[0].pgid, 102);
  assert.equal(jobs[0].session, 'mtg-deckbuilder');
  assert.equal(jobs[0].procs, 4);
  assert.equal(jobs[0].top.pid, 104);
  assert.ok(!jobs.some((j) => j.pgid === 100 || j.pgid === 200 || j.pgid === 300));
});

test('linux thresholds', () => {
  const lin = (mem, swap, avail) => classify(parseGuard(`os=Linux\nmem=${mem}\nswapfree=${swap}\ndisk=/|100000000000|${avail}\n`)).state;
  assert.equal(lin(3, -1, 50e9), 'critical');
  assert.equal(lin(3, 80, 50e9), 'between'); // swap still has room
  assert.equal(lin(40, -1, 50e9), 'clear');
  assert.equal(lin(40, -1, 1e9), 'critical'); // disk
  assert.equal(lin(40, -1, 6e9), 'between');
});
