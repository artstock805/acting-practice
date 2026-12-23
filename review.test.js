// 실행: node --test
const test = require('node:test');
const assert = require('node:assert');
const R = require('./review.js');

const T = '2026-12-23';

test('day keys use the local date and can be moved by whole days', () => {
  assert.strictEqual(R.dayKey(new Date(2026, 11, 23, 23, 59)), T);
  assert.strictEqual(R.addDays(T, 1), '2026-12-24');
  assert.strictEqual(R.addDays('2026-12-30', 3), '2027-01-02');
});

test('a line practiced for the first time comes back tomorrow', () => {
  assert.deepStrictEqual(R.schedule(undefined, 0.9, 0.7, T), { box: 1, due: '2026-12-24' });
  assert.deepStrictEqual(R.schedule(undefined, 0.3, 0.7, T), { box: 0, due: '2026-12-24' });
});

test('passing on the review day stretches the gap: 3, 7, 14, then 30 days', () => {
  let e = { box: 1, due: T };
  const dues = [];
  for (let i = 0; i < 5; i++) { e = R.schedule(e, 1, 0.7, e.due); dues.push(e.due); }
  assert.deepStrictEqual(dues, ['2026-12-26', '2027-01-02', '2027-01-16', '2027-02-15', '2027-03-17']);
  assert.strictEqual(e.box, 5);
});

test('a miss sends the line back to tomorrow, practicing early does not stretch the gap', () => {
  assert.deepStrictEqual(R.schedule({ box: 4, due: T }, 0.2, 0.7, T), { box: 0, due: '2026-12-24' });
  const early = { box: 3, due: '2026-12-30' };
  assert.strictEqual(R.schedule(early, 1, 0.7, T), early);               // 미리 통과해도 그대로
  assert.deepStrictEqual(R.schedule(early, 0.1, 0.7, T), { box: 0, due: '2026-12-24' });
});

test('today\'s review lists only my lines that are due, oldest first', () => {
  const review = { 2: { box: 1, due: '2026-12-20' }, 5: { box: 2, due: T }, 7: { box: 3, due: '2026-12-25' }, 9: { box: 1, due: '2026-12-21' } };
  assert.deepStrictEqual(R.dueIndexes(review, [2, 5, 7], T), [2, 5]);
  assert.deepStrictEqual(R.dueIndexes(undefined, [1], T), []);
  assert.deepStrictEqual(R.dueIndexes({ 1: 'broken' }, [1], T), []);
});
