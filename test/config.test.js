/** 设置（.env）→ 程序里用的数值：提前翻译的四档（4.13），以前的三个老设置还认 */
const test = require('node:test');
const assert = require('node:assert');
const { loadConfig, translateAhead } = require('../lib/config');

const pick = (a) => [a.name, a.speculate, a.eagerPreview, a.eagerMinChance];

test('TRANSLATE_AHEAD：不写 = normal；max / less / off；写错了当 normal', () => {
  assert.deepStrictEqual(pick(translateAhead({})), ['normal', true, true, 25]);
  assert.deepStrictEqual(pick(translateAhead({ TRANSLATE_AHEAD: 'MAX' })), ['max', true, true, 0]);
  assert.deepStrictEqual(pick(translateAhead({ TRANSLATE_AHEAD: 'less' })), ['less', true, false, 25]);
  for (const v of ['off', '0', 'no']) assert.deepStrictEqual(pick(translateAhead({ TRANSLATE_AHEAD: v })), ['off', false, false, 25], v);
  assert.deepStrictEqual(pick(translateAhead({ TRANSLATE_AHEAD: '随便' })), ['normal', true, true, 25]);
});

test('以前的 .env 不用改：SPECULATE、SEG_EAGER_PREVIEW、SEG_EAGER_MIN 写了的还是以它们为准', () => {
  assert.strictEqual(translateAhead({ SPECULATE: 'off' }).speculate, false);
  assert.strictEqual(translateAhead({ SEG_EAGER_PREVIEW: 'off' }).eagerPreview, false);
  assert.strictEqual(translateAhead({ SEG_EAGER_MIN: '28' }).eagerMinChance, 28);
  assert.strictEqual(translateAhead({ TRANSLATE_AHEAD: 'less', SEG_EAGER_MIN: '0' }).eagerMinChance, 0);
  const cfg = loadConfig({ TRANSLATE_AHEAD: 'less' });
  assert.strictEqual(cfg.ahead, 'less');
  assert.strictEqual(cfg.speculate, true);
  assert.strictEqual(cfg.segmenterProfiles.azure.eagerPreview, false);
});
