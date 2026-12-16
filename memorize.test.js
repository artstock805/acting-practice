// 실행: node --test
const test = require('node:test');
const assert = require('node:assert');
const M = require('./memorize.js');

test('there are five stages from listening to reciting without looking', () => {
  assert.deepStrictEqual(M.STAGES.map((s) => s.key), ['listen', 'read', 'initials', 'fade', 'recall']);
  assert.strictEqual(M.stageOf({}, 3), 0);            // 처음 보는 대사는 ① 듣기부터
  assert.strictEqual(M.stageOf({ 3: 2 }, 3), 2);
  assert.strictEqual(M.stageOf({ 3: 99 }, 3), 4);     // 망가진 값은 범위 안으로
});

test('passing moves a line up one stage, up to the last', () => {
  assert.strictEqual(M.nextStage(0, 0.9, 0.7), 1);
  assert.strictEqual(M.nextStage(3, 0.7, 0.7), 4);
  assert.strictEqual(M.nextStage(4, 1, 0.7), 4);
});

test('a near miss keeps the stage, a clear miss goes back one', () => {
  assert.strictEqual(M.nextStage(3, 0.6, 0.7), 3);
  assert.strictEqual(M.nextStage(3, 0.3, 0.7), 2);
  assert.strictEqual(M.nextStage(0, 0.1, 0.7), 0);
});

test('half-fading hides every other word and keeps spaces and punctuation', () => {
  const parts = M.fadeParts('나는 오늘 너를 만나러 왔어.');
  assert.deepStrictEqual(parts.map((p) => (p.masked ? `[${p.text}]` : p.text)).join(''), '나는 [오늘] 너를 [만나러] 왔어.');
  assert.ok(M.fadeParts('').every((p) => !p.masked));
  assert.deepStrictEqual(M.fadeParts('네.'), [{ text: '네.', masked: false }]);   // 한 낱말은 가리지 않음
});

test('the progress counts how many of my lines reached each stage', () => {
  const p = M.progress({ 1: 4, 3: 2, 5: 4 }, [1, 3, 5, 7]);
  assert.deepStrictEqual(p, { total: 4, mastered: 2, counts: [1, 0, 1, 0, 2] });
});
