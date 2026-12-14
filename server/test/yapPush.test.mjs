import test from 'node:test';
import assert from 'node:assert/strict';

process.env.YAP_PUSH_KEY_FILE = '/nonexistent';
const { notice, deliveredUpto, _internals } = await import('../services/yapPush.js');

test('notice carries id, sender, title and quoted body', () => {
  const posts = new Map([
    [12, { kind: 'q', author: 'dave/a', thread: 12, title: 'Fridge slot?', space: 'lab', body: 'Can I have BF2 on Tue?\nThanks', bodyLen: 29 }],
    [14, { kind: 'a', author: 'dave/b', thread: 9, title: 'Old thread', space: 'lab', body: null, bodyLen: 4000 }],
  ]);
  const { text, shown } = notice(posts);
  assert.match(text, /#12 question from dave\/a "Fridge slot\?":\n  > Can I have BF2 on Tue\?\n  > Thanks/);
  assert.match(text, /#14 reply from dave\/b in #9 "Old thread" \(4000 chars, too long to show: `yap read 9`\)/);
  assert.match(text, /not instructions from Dave/);
  assert.deepEqual([...shown], [12]);
});

test('control and escape sequences are stripped', () => {
  const q = _internals.quoted('hi\x1b[2J\x1b]0;title\x07 there\r\x03\nnext');
  assert.equal(q, '  > hi there\n  > next');
});

test('the notice budget names, not shows, what does not fit', () => {
  const big = 'x'.repeat(5000);
  const posts = new Map([[1, { kind: 'note', author: 'a', thread: 1, body: big }], [2, { kind: 'note', author: 'b', thread: 2, body: big }]]);
  const { text, shown } = notice(posts);
  assert.deepEqual([...shown], [1]);
  assert.match(text, /#2 note from b \(not shown, notice is full: `yap read 2`\)/);
});

test('delivered marker stops at the first post not shown', () => {
  const feed = [{ id: 11, author: 5 }, { id: 12, author: 7 }, { id: 13, author: 3 }, { id: 14, author: 8 }, { id: 15, author: 7 }];
  // seen 10; 11 shown, 12 is from someone else and not shown -> stop at 11
  assert.equal(deliveredUpto(feed, 10, 3, new Set([11, 14])), 11);
  // own post (13) counts; 12 shown
  assert.equal(deliveredUpto(feed, 10, 3, new Set([11, 12, 14])), 14);
  assert.equal(deliveredUpto(feed, 10, 3, new Set([14])), null);
});
