// 4.12：翻译引擎用了多少、大约花了多少钱（lib/usage.js）
const test = require('node:test');
const assert = require('node:assert');
const { newUsage, addUsage, usageCost, usageText, priceOf } = require('../lib/usage');
const { ClaudeProvider, GeminiProvider } = (() => {
  const c = require('../translationProviders/claude');
  const g = require('../translationProviders/gemini');
  return { ClaudeProvider: c.ClaudeProvider || c, GeminiProvider: g.GeminiProvider || g };
})();

test('估算费用：按官网标价；带日期的模型名也认得；不认识的模型只显示用量', () => {
  const env = {};
  assert.deepStrictEqual(priceOf('gemini-3.5-flash-lite', env), [0.3, 2.5]);
  assert.deepStrictEqual(priceOf('claude-haiku-4-5-20251001', env), [1, 5]);
  assert.strictEqual(priceOf('gemini-3.5-flash', env), null, '不能拿 flash-lite 的价钱当 flash 的');
  assert.strictEqual(priceOf('gemini-3.5-flash-lite-preview-x', env), null);
  const u = newUsage('gemini-3.5-flash-lite');
  assert.strictEqual(usageCost(u, env), null, '还没用过');
  addUsage(u, { input: 1_000_000, output: 100_000, cached: 200 });
  addUsage(u, { input: 0, output: 0, audio: true });
  assert.strictEqual(u.requests, 2);
  assert.strictEqual(u.audioRequests, 1);
  assert.strictEqual(u.cachedTokens, 200);
  assert.ok(Math.abs(usageCost(u, env) - 0.55) < 1e-9);
  assert.strictEqual(usageCost({ ...u, model: 'some-new-model' }, env), null);
});

test('估算费用：.env 里写了 TRANSLATION_PRICE 就用它（价钱变了、模型不认得时）', () => {
  assert.deepStrictEqual(priceOf('whatever', { TRANSLATION_PRICE: '0.5, 3' }), [0.5, 3]);
  assert.deepStrictEqual(priceOf('gemini-3.5-flash-lite', { TRANSLATION_PRICE: '1/2' }), [1, 2]);
  assert.deepStrictEqual(priceOf('gemini-3.5-flash-lite', { TRANSLATION_PRICE: 'abc' }), [0.3, 2.5], '写错了不管它');
});

test('记录里的那一句：请求次数、每条字幕几次、大约多少美元', () => {
  const u = newUsage('gemini-3.5-flash-lite');
  for (let i = 0; i < 230; i++) addUsage(u, { input: 1500, output: 40 });
  const text = usageText('gemini', u, 100, {});
  assert.match(text, /230 次请求（100 条字幕，每条 2\.3 次）/);
  assert.match(text, /输入 34\.5 万、输出 9200 token/);
  assert.match(text, /约 0\.13 美元/);
  assert.ok(!/美元/.test(usageText('x', { ...u, model: '?' }, 100, {})));
});

test('Claude 也记用量（换成 Claude 以后控制端照样显示）', async () => {
  const p = new ClaudeProvider({ apiKey: 'test-key', model: 'claude-haiku-5-5' });
  assert.strictEqual(p.usage.model, 'claude-haiku-5-5');
  assert.strictEqual(p.usage.requests, 0);
  const g = new GeminiProvider({ apiKey: 'test-key' });
  assert.strictEqual(g.usage.model, 'gemini-3.5-flash-lite');
});
