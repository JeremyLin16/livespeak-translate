/**
 * 延迟分析（sim/latency.js）的测试：从识别记录和字幕记录算出每一步花了多久，
 * 旧版记录（没有 committedAt）也能分析，429 / 备用引擎 / 等太久 会给出对应的建议。
 */
const test = require('node:test');
const assert = require('node:assert');
const { analyzeLatency, formatLatencyReport } = require('../sim/latency');

const asrRows = [
  { t: 1000, sessionId: 's', utteranceId: 1, text: '其实梦游', final: false },
  { t: 1400, sessionId: 's', utteranceId: 1, text: '其实梦游在医学上', final: false },
  { t: 1900, sessionId: 's', utteranceId: 1, text: '其实梦游在医学上跟心理学上呢', final: false },
  { t: 2600, sessionId: 's', utteranceId: 1, text: '其实梦游在医学上跟心理学上呢，叫做状态解离。', final: true, words: [['其实', 0, 400], ['梦游', 400, 500], ['在', 900, 100], ['医学', 1000, 300], ['上', 1300, 100], ['跟', 1400, 100], ['心理学', 1500, 400], ['上', 1900, 100], ['呢', 2000, 100], ['叫做', 2100, 200], ['状态', 2300, 200], ['解离', 2500, 200]] },
];

test('延迟分析：识别出字 → 切成一段 → 翻译好 → 发到大屏，每一步分开算', () => {
  const captions = [
    { id: 1, zhRaw: '其实梦游在医学上', reason: 'soft', pieces: [{ key: 's:1', start: 0, end: 8 }], committedAt: 2500, requestedAt: 2100, translatedAt: 2900, shownAt: 2900, provider: 'gemini', spec: true, es: 'De hecho,' },
    { id: 2, zhRaw: '跟心理学上呢，叫做状态解离。', reason: 'final', pieces: [{ key: 's:1', start: 8, end: 22 }], committedAt: 2600, requestedAt: 2600, translatedAt: 3600, shownAt: 3600, provider: 'deepl', fellBack: true, primaryError: 'Gemini 请求太频繁或额度用完（429）', es: 'se llama...' },
  ];
  const a = analyzeLatency({ captions, asrRows, audioStartWall: 500 });
  const [c1, c2] = a.rows;
  assert.strictEqual(c1.seenAt, 1400, '第一段的最后一个字（上）在 1400 时第一次出现');
  assert.strictEqual(c2.seenAt, 2600, '第二段最后几个字到定稿才出现');
  assert.strictEqual(c1.spokenAt, 500 + 1400, '"上"说完的时刻 = 音频开始 + 1400ms');
  assert.strictEqual(c2.spokenAt, 500 + 2700);
  assert.deepStrictEqual(a.stage.segment, [1100, 0]);
  assert.deepStrictEqual(a.stage.translate, [400, 1000]);
  assert.deepStrictEqual(a.stage.api, [800, 1000]);
  assert.strictEqual(a.specHits, 1);
  const md = formatLatencyReport(a);
  assert.match(md, /讲员说完 → 识别出这些字/);
  assert.match(md, /429（请求太频繁 \/ 额度用完） 1 次/);
  assert.match(md, /开通付费/);
});

test('延迟分析：4.2 版的旧记录（只有 waitMs、translateMs）也能分析', () => {
  const captions = [{ id: 1, zhRaw: '其实梦游在医学上', reason: 'soft', pieces: [{ key: 's:1', start: 0, end: 8 }], committedAt: 2900 - 900, shownAt: 2900, translateMs: 850, es: 'x' }];
  const a = analyzeLatency({ captions, asrRows });
  assert.deepStrictEqual(a.stage.afterCommit, [900]);
  assert.deepStrictEqual(a.stage.api, [850]);
  assert.strictEqual(a.stage.translate.length, 0);
  const md = formatLatencyReport(a);
  assert.match(md, /切成一段 → 字幕发到大屏/);
  assert.doesNotMatch(md, /其中：切成一段 → 翻译好/);
});
