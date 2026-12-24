/**
 * 出了意外字幕也不能停（4.14）：纠错、记录、学错字……任何一个小步骤抛错，只影响那一步；
 * 字幕是按编号一条一条发的，少一个编号后面就永远等着，所以每个编号都必须有着落。
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { VirtualClock } = require('../lib/clock');
const { Translator } = require('../lib/translator');
const { Pipeline } = require('../lib/pipeline');
const { Glossary } = require('../lib/glossary');

const files = { glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'), correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt') };

function build({ translate = (text) => `es ${text}`, ...opts } = {}) {
  const clock = new VirtualClock(0);
  const provider = { name: 'p', translate: (text, s, t, o) => Promise.resolve(translate(text, o)) };
  const p = new Pipeline({ clock, glossary: Glossary.load(files), translator: new Translator({ primary: provider, clock }), minGapMs: 0, catchUpGapMs: 0, ...opts });
  const got = { shown: [], skipped: [], faults: [] };
  p.on('fault', (f) => got.faults.push(f.where));
  p.on('caption', (c) => got.shown.push(c.zhRaw));
  p.on('caption-skipped', (c) => got.skipped.push(`${c.status}:${c.zhRaw}`));
  return { clock, p, got };
}
const commit = (p, text) => p._onCommit({ text, reason: 'final', pieces: [], lookahead: '' });

test('纠错的时候抛错：这一段直接翻译识别出来的原文，后面的字幕照常', async () => {
  const { clock, p, got } = build();
  const correct = p.glossary.correct.bind(p.glossary);
  p.glossary.correct = (text, o) => {
    if (text.includes('坏')) throw new Error('boom');
    return correct(text, o);
  };
  for (const t of ['今天我们来看这一段话', '这一句会弄坏纠错的地方', '后面这一句照常出来']) commit(p, t);
  await clock.runUntil(1000);
  assert.deepStrictEqual(got.shown, ['今天我们来看这一段话', '这一句会弄坏纠错的地方', '后面这一句照常出来']);
  assert.deepStrictEqual(got.faults, ['准备翻译']);
});

test('听事件的那一头抛错（记录写不进去之类）：字幕不停', async () => {
  const { clock, p, got } = build();
  p.on('segment', () => { throw new Error('segment'); });
  p.prependListener('caption-skipped', () => { throw new Error('skipped'); });
  let n = 0;
  p.on('caption', () => { if (++n === 1) throw new Error('caption'); });
  for (const t of ['今天我们来看第一段话', '接着再来看后面这一段', '最后还有这么一句话']) commit(p, t);
  await clock.runUntil(1000);
  assert.strictEqual(got.shown.length, 3);
  assert.strictEqual(got.faults.filter((x) => x === '通知 segment').length, 3);
  assert.strictEqual(got.faults.filter((x) => x === '通知 caption').length, 1);
});

test('学识别错字的时候抛错：翻好的译文照样上大屏，不会变成"翻译失败"', async () => {
  const { clock, p, got } = build({ translate: (text) => ({ text: `es ${text}`, source: text.replace('马超', '马槽') }) });
  p.mishearing = { common: new Set(), note() {}, suggest: () => [], learn() {}, setPassage() {} };
  p._learnFrom = () => { throw new Error('learn'); };
  commit(p, '把他放在马超里面');
  await clock.runUntil(1000);
  assert.deepStrictEqual(got.shown, ['把他放在马超里面']);
  assert.deepStrictEqual(got.skipped, []);
  assert.deepStrictEqual(got.faults, ['学识别错字']);
});

test('翻译引擎一直没有着落（正常不会发生）：过了 stuckMs 当作失败，后面的字幕接着走', async () => {
  const { clock, p, got } = build({ stuckMs: 20000 });
  const translate = p.translator.translate.bind(p.translator);
  p.translator.translate = (text, o) => (text.includes('卡住') ? new Promise(() => {}) : translate(text, o));
  commit(p, '这一句翻译会卡住');
  commit(p, '后面这一句等着它');
  await clock.runUntil(19000);
  assert.deepStrictEqual(got.shown, []);
  await clock.runUntil(21000);
  assert.deepStrictEqual(got.skipped, ['failed:这一句翻译会卡住']);
  assert.deepStrictEqual(got.shown, ['后面这一句等着它']);
});

test('翻译引擎同步抛错、断句用的几个函数抛错：都不会让字幕停下来', async () => {
  const { clock, p, got } = build({ punctuate: () => { throw new Error('punct'); }, speculate: true });
  const translate = p.translator.translate.bind(p.translator);
  let bad = true;
  p.translator.translate = (text, o) => {
    if (bad) { bad = false; throw new Error('sync'); }
    return translate(text, o);
  };
  p.glossary.protectedSpans = () => { throw new Error('spans'); };
  p.handleAsr({ sessionId: 's', utteranceId: 1, text: '弟兄姊妹我们今天来看', final: false });
  p.handleAsr({ sessionId: 's', utteranceId: 1, text: '弟兄姊妹我们今天来看这一段经文', final: true });
  p.handleAsr({ sessionId: 's', utteranceId: 2, text: '然后我们再来看后面的那一段经文', final: true });
  await clock.runUntil(5000);
  p.flush();
  await clock.runUntil(9000);
  assert.strictEqual(got.shown.length + got.skipped.length, 2, JSON.stringify(got));
  assert.ok(got.shown.length >= 1);
  assert.ok(got.faults.includes('断句：找术语'));
});
