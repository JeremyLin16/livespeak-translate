// 4.12：新旧对照工具（npm run recheck）：对得上当时的字幕、挑得出不一样的句子、交给翻译引擎的请求和现场一样
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { recheck, matchOld, pick, longestCommon, html } = require('../sim/recheck');
const { readAsrRows } = require('../sim/recording');

const T0 = 1766236430000;
const lines = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;

/** 几句话的识别记录（每 0.3 秒多两个字，说完给定稿）和当时的字幕记录 */
function sermon(sentences) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recheck-'));
  const asr = [];
  const segs = [];
  let t = T0;
  sentences.forEach(([zh, es, gemini, extra], k) => {
    for (let n = 2; n < zh.length; n += 2) {
      t += 300;
      asr.push({ t, type: 'asr', engine: 'azure', sessionId: 's1', utteranceId: k + 1, text: zh.slice(0, n), final: false });
    }
    t += 700;
    asr.push({ t, type: 'asr', engine: 'azure', sessionId: 's1', utteranceId: k + 1, text: `${zh}。`, final: true });
    segs.push({ t: t + 600, id: k + 1, zhRaw: `${zh}。`, zhFixed: `${zh}。`, zh: gemini || `${zh}。`, es, provider: 'gemini', committedAt: t, reason: 'final', ...extra });
    t += 1500;
  });
  const file = path.join(dir, '2026-12-13_14-13-07_asr.jsonl');
  fs.writeFileSync(file, lines(asr));
  fs.writeFileSync(file.replace('_asr', '_segments'), lines(segs));
  return file;
}

test('新旧对照：时间差不多、文字一半以上一样的才算同一句', () => {
  assert.strictEqual(longestCommon('我还可以写了吗', '还可以写了'), 5);
  const old = [
    { at: 1000, key: '我们今天来看', es: 'a' },
    { at: 3000, key: '这一段经文', es: 'b' },
    { at: 90000, key: '我们今天来看', es: 'c' },
  ];
  const got = matchOld([{ zhRaw: '我们今天来看这一段经文。', committedAt: 3100 }, { zhRaw: '哈利路亚。', committedAt: 4000 }], old, 0);
  assert.deepStrictEqual(got[0].map((o) => o.es), ['a', 'b'], '合成一段的：两条都对上；一分半钟以后重复的那句不算');
  assert.deepStrictEqual(got[1], []);
});

test('新旧对照：提醒、纠错的先挑，再从没有变的里面均匀挑几句作对照', () => {
  const segments = Array.from({ length: 40 }, (_, i) => ({ zhRaw: `这是第${i}句很平常的话`, zhFixed: `这是第${i}句很平常的话`, committedAt: i * 1000 }));
  segments[5].doubts = [{ from: '平常', to: ['平安'] }];
  segments[9].zhFixed = '这是改过的一句话';
  segments[20].zhRaw = '这句断得不一样了';
  segments[30].status = 'noise';
  const olds = segments.map((s, i) => [{ key: i === 20 ? '别的断法' : s.zhRaw, zhFixed: `这是第${i}句很平常的话`, es: 'x' }]);
  const got = pick(segments, olds, { limit: 10, control: 4 });
  assert.deepStrictEqual(got.filter((r) => r.why[0] !== '对照').map((r) => [r.i, r.why.join()]), [[5, '提醒：平常→平安'], [9, '纠错'], [20, '断句']]);
  const same = got.filter((r) => r.why[0] === '对照').map((r) => r.i);
  assert.strictEqual(same.length, 4);
  assert.ok(same[0] < 12 && same[3] > 28, `均匀分布：${same}`);
  assert.strictEqual(pick(segments, olds, { limit: 10, control: 4, all: true }).length, 39, '--all：除了杂音碎片都翻');
});

test('新旧对照：整个走一遍——重新断句纠错，带着提醒、上文请翻译引擎重翻，结果和当时的并排', async () => {
  const joy = Array.from({ length: 8 }, (_, i) => [`我们要有大喜乐的心来敬拜神${'一二三四五六七八'[i]}`, `Con gran gozo ${i}`]);
  const file = sermon([
    ...joy,
    ['乌鸦人在野地里看守羊群', 'Los cuervos cuidaban el rebaño'],
    ['我想问你我还可以写了吗', 'Te pregunto si todavía puedo escribir'],
    ['所以我们今天一起来祷告', 'Por eso oramos juntos hoy'],
  ]);
  const calls = [];
  const provider = {
    name: 'gemini',
    translate(text, src, tgt, options) {
      calls.push({ text, options });
      return Promise.resolve({ text: `nuevo: ${calls.length}`, source: text });
    },
  };
  const before = fs.readFileSync(file.replace('_asr', '_segments'), 'utf8');
  const [s] = await recheck({ files: [file], provider, limit: 6, control: 2, delayMs: 0, log: { log() {} } });
  const row = (re) => s.rows.find((r) => re.test(r.zhRaw));
  assert.deepStrictEqual(row(/乌鸦人/).why, ['纠错']);
  assert.match(row(/乌鸦人/).zhFixed, /牧羊人/);
  assert.deepStrictEqual(row(/乌鸦人/).old, ['Los cuervos cuidaban el rebaño']);
  assert.match(row(/写了吗/).why[0], /提醒：写了→喜乐/);
  const asked = calls.find((c) => /写了吗/.test(c.text));
  assert.deepStrictEqual(asked.options.doubts, [{ from: '写了', to: ['喜乐'] }]);
  const prev = asked.options.context.previous;
  assert.strictEqual(prev.length, 3);
  assert.match(prev[2].es, /^nuevo/, '前一句刚重新翻过：上文用新的译文');
  assert.strictEqual(prev[1].es, 'Con gran gozo 7', '没有重翻的：上文用当时的译文');
  assert.strictEqual(s.rows.filter((r) => r.why[0] === '对照').length, 2);
  assert.strictEqual(fs.readFileSync(file.replace('_asr', '_segments'), 'utf8'), before, '不动原来的记录');
  const page = html([s], '<b>试');
  assert.ok(page.includes('&lt;b&gt;试') && page.includes('Los cuervos cuidaban el rebaño'));
  // --dry：不请求
  calls.length = 0;
  await recheck({ files: [file], provider: null, dry: true, limit: 6, control: 2, delayMs: 0, log: { log() {} } });
  assert.strictEqual(calls.length, 0);
});

test('重放旧记录：4.11.1 以前误判成"丢了定稿"的头一个字接回去，后面的编号跟着挪；真的丢了的不动', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rows-'));
  const file = path.join(dir, 'x_asr.jsonl');
  const row = (t, utteranceId, text, final, reason) => ({ t, sessionId: 'a', utteranceId, text, final, ...(reason ? { reason } : {}) });
  fs.writeFileSync(file, lines([
    row(0, 1, '上', false), row(400, 1, '上', true, 'lost-final'), row(400, 2, '上帝', false), row(900, 2, '上帝爱我们。', true),
    row(3000, 3, '它那个灯不是固定一个时间', false), row(6000, 3, '它那个灯不是固定一个时间', true, 'lost-final'), row(6000, 4, '你要', false), row(6500, 4, '你要看。', true),
  ]));
  assert.deepStrictEqual(readAsrRows(file).map((r) => [r.utteranceId, r.text, r.final]), [
    [1, '上', false], [1, '上帝', false], [1, '上帝爱我们。', true],
    [2, '它那个灯不是固定一个时间', false], [2, '它那个灯不是固定一个时间', true], [3, '你要', false], [3, '你要看。', true],
  ]);
});
