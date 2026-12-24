const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { marksFromPunctuated, createPunctuator } = require('../lib/punctuator');
const { VirtualClock } = require('../lib/clock');
const { Segmenter, withMarks } = require('../lib/segmenter');
const { Glossary } = require('../lib/glossary');

test('标点模型的输出对回原文位置', () => {
  const m = marksFromPunctuated('你好吗我很好谢谢', '你好吗？我很好，谢谢。');
  assert.deepStrictEqual([...m], [[3, '？'], [6, '，'], [8, '。']]);
  // 半角标点换成全角；英文大小写被模型改了也能对上
  const m2 = marksFromPunctuated('我们说amen好', '我们说Amen, 好.');
  assert.deepStrictEqual([...m2], [[7, '，'], [8, '。']]);
});

test('把标点插回文字里（已有标点的地方不重复）', () => {
  const marks = new Map([[3, '？'], [6, '，'], [8, '。']]);
  assert.strictEqual(withMarks('你好吗我很好谢谢', marks, 0), '你好吗？我很好，谢谢。');
  assert.strictEqual(withMarks('我很好谢谢', marks, 3), '我很好，谢谢。');
  // 文字本身已经有标点的地方，不再重复加
  assert.strictEqual(withMarks('你好吗？', new Map([[3, '？']]), 0), '你好吗？');
});

test('没有安装标点模型时自动退回关键词断句（不报错）', () => {
  const quiet = { log() {}, warn() {} };
  const p = createPunctuator({ modelDir: path.join(__dirname, 'no-such-model-dir'), log: quiet });
  assert.strictEqual(p, null);
});

test('有标点模型时：断在模型预测的句子/意群结尾，交给翻译的中文带标点', async () => {
  const glossary = Glossary.load({
    glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
    correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
  });
  // 假的"标点模型"：在"孩子"后面、"改变"后面加标点
  const text = '上帝看我们像看自己的孩子一样他一直在等我们回头只要你愿意他就会改变你的生命';
  const punctuate = (t) => {
    const m = new Map();
    for (const [w, p] of [['孩子一样', '，'], ['回头', '。'], ['愿意', '，'], ['生命', '。']]) {
      const k = t.indexOf(w);
      if (k >= 0) m.set(k + w.length, p);
    }
    return m;
  };
  const clock = new VirtualClock(0);
  const commits = [];
  const seg = new Segmenter({ clock, onCommit: (c) => commits.push(c), protectedSpans: (t) => glossary.protectedSpans(t), punctuate });
  const tick = clock.setInterval(() => seg.tick(), 150);
  for (let k = 1; k <= text.length; k++) {
    clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: text.slice(0, k), final: false }), Math.round((k / 5) * 1000));
  }
  await clock.runUntil(Math.round((text.length / 5) * 1000) + 4000);
  clock.clearInterval(tick);
  seg.flush('end');
  assert.strictEqual(commits.map((c) => c.text).join(''), text);
  assert.ok(commits.length >= 2);
  // 每一段都应该结束在模型预测的标点位置
  const ends = new Set(['孩子一样', '回头', '愿意', '生命']);
  for (const c of commits) assert.ok([...ends].some((w) => c.text.endsWith(w)), `应该断在标点处：${c.text}`);
  assert.ok(commits.some((c) => /[，。]/.test(c.textPunct)), '交给翻译的中文应带标点');
});
