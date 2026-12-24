const test = require('node:test');
const assert = require('node:assert');
const { pickDisplay, nextDisplay, centeredBounds, displayIndex } = require('../overlay/app/screens');

// 一台电脑：主屏幕（操作用的显示器）、接矩阵的输出、左边还有一个
const MAIN = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 25, width: 1920, height: 1055 } };
const MATRIX = { id: 7, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1080 } };
const LEFT = { id: 9, bounds: { x: -1280, y: 0, width: 1280, height: 720 }, workArea: { x: -1280, y: 0, width: 1280, height: 720 } };

test('全屏字幕放哪个屏幕：只有一个屏幕 → 它，但不整屏盖住（single）', () => {
  assert.deepStrictEqual(pickDisplay([MAIN], 1), { display: MAIN, single: true });
  assert.strictEqual(pickDisplay([], 1), null);
});

test('全屏字幕放哪个屏幕：第一次 → 第一个不是主屏幕的（从左往右）；以后 → 上次放的那个', () => {
  assert.strictEqual(pickDisplay([MAIN, MATRIX], 1).display.id, 7);
  assert.strictEqual(pickDisplay([MAIN, MATRIX, LEFT], 1).display.id, 9);
  assert.strictEqual(pickDisplay([MAIN, MATRIX, LEFT], 1, { id: 7 }).display.id, 7);
  // 编号变了（重新插拔过），按位置和大小认
  assert.strictEqual(pickDisplay([MAIN, { ...MATRIX, id: 70 }, LEFT], 1, { id: 7, bounds: MATRIX.bounds }).display.id, 70);
  // 上次放在主屏幕上（自己挪过去的）：也照样
  assert.strictEqual(pickDisplay([MAIN, MATRIX], 1, { id: 1 }).display.id, 1);
  // 上次的屏幕不在了：第一个不是主屏幕的
  assert.strictEqual(pickDisplay([MAIN, MATRIX], 1, { id: 42, bounds: { x: 5, y: 5, width: 5, height: 5 } }).display.id, 7);
  assert.strictEqual(pickDisplay([MAIN, MATRIX], 1).single, false);
});

test('「换屏幕」：从左往右的下一个，最后一个的下一个是第一个', () => {
  const all = [MAIN, MATRIX, LEFT];
  assert.strictEqual(nextDisplay(all, 9).id, 1);
  assert.strictEqual(nextDisplay(all, 1).id, 7);
  assert.strictEqual(nextDisplay(all, 7).id, 9);
  assert.strictEqual(nextDisplay(all, 12345).id, 9); // 不认识的：从第一个开始
  assert.deepStrictEqual(displayIndex(all, 7), { index: 3, count: 3 });
});

test('只有一个屏幕时：放在屏幕中间、占六成（避开菜单栏、任务栏）', () => {
  assert.deepStrictEqual(centeredBounds(MAIN), { x: 384, y: 236, width: 1152, height: 633 });
});
