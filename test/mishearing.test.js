// 4.12：可能听错的词（lib/mishearing.js）、流水线里怎么用它、今天讲的那段经文、没意义的外文碎片
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { VirtualClock } = require('../lib/clock');
const { Translator } = require('../lib/translator');
const { Pipeline } = require('../lib/pipeline');
const { Glossary } = require('../lib/glossary');
const { BibleIndex } = require('../lib/bible');
const { Mishearing, parseMishearings, parseCommonWords, soundLikeness } = require('../lib/mishearing');
const { isLatinNoise, dropHesitation, tidyCaption } = require('../lib/textUtils');
const { buildUserMessage, buildSystemPrompt } = require('../translationProviders/prompt');
const { SessionLog } = require('../lib/sessionLog');

const DATA = path.join(__dirname, '..', 'data');
const glossary = Glossary.load({ glossaryPath: path.join(DATA, 'glossary.tsv'), correctionsPath: path.join(DATA, 'corrections.txt') });
const table = parseMishearings(fs.readFileSync(path.join(DATA, 'mishearings.txt'), 'utf8'));
const common = parseCommonWords(fs.readFileSync(path.join(DATA, 'common-words.txt'), 'utf8'));
const quiet = { log() {}, warn() {} };
const make = (o = {}) => new Mishearing({ glossary, clock: { now: () => 0 }, table, common, ...o });
const brief = (list) => list.map((h) => `${h.from}→${h.to.join('/')}`);

test('可能听错的词：两个文件的格式', () => {
  assert.deepStrictEqual(parseMishearings('# 说明\n艺术 ~ 耶稣\n看懂 ~ 开门 / 看清   @ 敲门 门外  # 备注\n没有波浪号的行\n'), [
    { from: '艺术', to: ['耶稣'], context: null },
    { from: '看懂', to: ['开门', '看清'], context: ['敲门', '门外'] },
  ]);
  assert.deepStrictEqual([...parseCommonWords('# 说明 不算\n我们 这个\n时候\n')], ['我们', '这个', '时候']);
  // 仓库里的表：两边都不空、不重复，右边不是左边
  assert.ok(table.length >= 30);
  assert.strictEqual(new Set(table.map((r) => r.from)).size, table.length);
  for (const r of table) assert.ok(r.from && r.to.every((w) => w && w !== r.from), JSON.stringify(r));
});

test('读音有多像：口音常混的很像，不相干的不像', () => {
  assert.ok(soundLikeness('写了', '喜乐') > 0.75);
  assert.ok(soundLikeness('差异', '诧异') > 0.9);
  assert.ok(soundLikeness('遗憾', '救主') < 0.3);
  assert.strictEqual(soundLikeness('写', '喜乐'), 0, '字数不一样的不比');
});

test('讲员一直在讲"喜乐"：后面写成"写了""洗了"时提醒；没讲过就不提醒', () => {
  const m = make();
  assert.deepStrictEqual(m.suggest('我还可以写了吗'), []);
  for (let i = 0; i < 9; i++) m.note('我们要有大喜乐的信息');
  assert.deepStrictEqual(brief(m.suggest('我还可以写了吗')), ['写了→喜乐']);
  assert.deepStrictEqual(brief(m.suggest('我还可以洗了吗')), ['洗了→喜乐']);
  // 写对了的、日常用词不提醒
  assert.deepStrictEqual(m.suggest('我还可以喜乐吗'), []);
  assert.deepStrictEqual(m.suggest('我们今天开始来看这个事情'), []);
});

test('人工整理的表：右边的词今天说过才提醒；写了 "@ 词" 的，上下文里有其中一个就提醒', () => {
  const m = make();
  assert.deepStrictEqual(m.suggest('艺术是为我降生的吗'), []);
  m.note('耶稣降生在伯利恒');
  assert.deepStrictEqual(brief(m.suggest('艺术就在问我说')), ['艺术→耶稣']);
  // "葬在 → 站在"：讲敲门的那几段才提醒
  assert.deepStrictEqual(m.suggest('他被葬在那里'), []);
  assert.deepStrictEqual(brief(m.suggest('他还是葬在那里', { around: '你给他开门吗' })), ['葬在→站在']);
});

test('翻译引擎改对过一次的，这一场后面再出现就提醒；三个小时以后忘掉；日常用词不学', () => {
  let now = 0;
  const m = make({ clock: { now: () => now } });
  assert.deepStrictEqual(m.suggest('就看到马超里面有一个孩子'), []);
  m.learn('马超', '马槽');
  assert.deepStrictEqual(brief(m.suggest('就看到马超里面有一个孩子')), ['马超→马槽']);
  m.learn('我们', '你们');
  assert.deepStrictEqual(m.suggest('我们一起来'), []);
  now = 4 * 3600 * 1000;
  assert.deepStrictEqual(m.suggest('就看到马超里面有一个孩子'), []);
});

test('以前几场学到的：今天说过那个词、或者改对过三次以上才提醒', () => {
  const m = make({ learned: [{ from: '马超', to: '马槽', count: 1 }, { from: '伪转', to: '回转', count: 4 }] });
  assert.deepStrictEqual(m.suggest('躺在马超里'), []);
  m.note('卧在马槽里');
  assert.deepStrictEqual(brief(m.suggest('躺在马超里')), ['马超→马槽']);
  assert.deepStrictEqual(brief(m.suggest('一个真实的伪转')), ['伪转→回转']);
});

test('"如果……的话"不是"神的话"', () => {
  const m = make();
  for (let i = 0; i < 9; i++) m.note('我们要听神的话');
  assert.deepStrictEqual(m.suggest('如果你登上山的话'), []);
});

/** 一个会记下每次请求的假翻译引擎 */
function recorder(clock, behave = (text) => ({ text: `[es] ${text}` })) {
  return {
    name: 'gemini',
    calls: [],
    translate(text, s, t, options) {
      this.calls.push({ text, options });
      const r = behave(text, this.calls.length);
      return new Promise((resolve) => clock.setTimeout(() => resolve(r), 500));
    },
  };
}

function setup({ behave, bible = null, ...opts } = {}) {
  const clock = new VirtualClock(0);
  const provider = recorder(clock, behave);
  const mishearing = new Mishearing({ glossary, clock, table, common });
  const p = new Pipeline({ clock, glossary, translator: new Translator({ primary: provider, clock }), minGapMs: 0, catchUpGapMs: 0, mishearing, bible, ...opts });
  const shown = [];
  const skipped = [];
  p.on('caption', (c) => shown.push(c));
  p.on('caption-skipped', (c) => skipped.push(c));
  let n = 0;
  const say = async (text) => {
    p.handleAsr({ sessionId: 's', utteranceId: ++n, text, final: true });
    await clock.runUntil(clock.now() + 1500);
  };
  return { clock, provider, p, shown, skipped, say, mishearing };
}

test('流水线：翻译引擎把"马超"改成"马槽"以后，下一次出现"马超"时请求里带上提醒，记录里也留着', async () => {
  const { provider, shown, say } = setup({ behave: (text) => ({ text: `[es] ${text}`, source: text.replace('慕槽', '马槽') }) });
  await say('这个婴孩就卧在慕槽里面。');
  assert.strictEqual(provider.calls[0].options.doubts, undefined);
  await say('他们果然看见慕槽里有一个孩子。');
  const last = provider.calls[provider.calls.length - 1];
  assert.deepStrictEqual(brief(last.options.doubts || []), ['慕槽→马槽']);
  assert.deepStrictEqual(brief(shown[shown.length - 1].doubts), ['慕槽→马槽']);
  assert.strictEqual(shown[0].zh.includes('马槽'), true, '翻译引擎改对的中文留给后面当上下文');
});

test('流水线：没有给 mishearing（MISHEARINGS=off）时请求和以前一样', async () => {
  const { provider, say } = setup({ mishearing: null });
  await say('艺术就在问我说你给他开门吗。');
  assert.ok(provider.calls.length && provider.calls.every((c) => c.options.doubts === undefined));
});

test('"如果你是神的话"：不把"神的话"当成 la palabra de Dios 提示给翻译引擎；平常的"神的话"照样提示', async () => {
  const { provider, say } = setup();
  await say('如果你是神的话你会怎么做。');
  assert.ok(!provider.calls[0].options.hints.some((h) => h.zh === '神的话'));
  await say('我们今天要来听神的话语。');
  assert.ok(provider.calls[provider.calls.length - 1].options.hints.some((h) => h.zh.startsWith('神的话')));
});

test('只说中文时：一两个英文字母拼的碎片（"turn off"）不翻、不上大屏，编号照样往下走；混合模式里照常处理', async () => {
  assert.ok(isLatinNoise('turn off') && isLatinNoise('do you') && isLatinNoise('Who is?'));
  assert.ok(!isLatinNoise('amen') && !isLatinNoise('Aleluya') && !isLatinNoise('buenas tardes') && !isLatinNoise('Feliz Navidad') && !isLatinNoise('Señor') && !isLatinNoise('turn off 手机') && !isLatinNoise('las personas que viven aquí') && !isLatinNoise('2026'));
  const { p, provider, shown, skipped, say, clock } = setup();
  const events = [];
  p.on('debug', (e) => events.push(e.type));
  await say('我们一起来祷告。');
  await say('Turn off.');
  await say('愿神祝福你们。');
  assert.strictEqual(provider.calls.length, 2);
  assert.deepStrictEqual(shown.map((c) => c.zhRaw), ['我们一起来祷告。', '愿神祝福你们。'], '也不会拼到下一句前面');
  assert.ok(events.includes('noise-dropped'));
  // 上一句留着的尾巴（"其实是"）碰上杂音：照旧等下一句
  await say('其实是');
  await say('do you');
  await say('神先来爱我们。');
  assert.strictEqual(shown[shown.length - 1].zhRaw.replace(/\s/g, ''), '其实是神先来爱我们。');
  // 没等到定稿、被强制切下来的也不翻，编号照样往下走
  p.handleAsr({ sessionId: 's', utteranceId: 99, text: 'who is', final: false });
  p._onCommit({ text: 'who is', reason: 'hard', pieces: [], lookahead: '' });
  await clock.runUntil(clock.now() + 100);
  assert.deepStrictEqual(skipped.map((c) => [c.zhRaw, c.status]), [['who is', 'noise']]);
  p.flush('test');
  await say('我们来看今天的经文。');
  assert.strictEqual(shown[shown.length - 1].zhRaw, '我们来看今天的经文。');
  // 后面那一段的上下文里没有这个碎片
  assert.ok(!provider.calls[provider.calls.length - 1].options.context.previous.some((h) => /who|turn|do/i.test(h.zh)));

  const b = setup({ mixed: 'auto' });
  await b.say('turn off');
  b.p.flush('test'); // 短的一句先留着等下一句：直接提交
  await b.clock.runUntil(b.clock.now() + 600);
  assert.strictEqual(b.provider.calls.length, 1);
});

test('"呃""嗯"不交给翻译引擎；译文里单独的 eh 去掉', () => {
  assert.strictEqual(dropHesitation('呃我们今天嗯要讲的是'), '我们今天要讲的是');
  assert.strictEqual(tidyCaption('Eh, hoy vamos a hablar, eh, de la gracia.'), 'Hoy vamos a hablar, de la gracia.');
  assert.strictEqual(tidyCaption('pues, eh, rompieron los cántaros'), 'pues, rompieron los cántaros');
  assert.strictEqual(tidyCaption('¿Eh?'), '', '只有这个的话就不上大屏');
  assert.strictEqual(tidyCaption('Rehén de la fe, ehm.'), 'Rehén de la fe, ehm.');
});

const LUKE = `#book\t42\t路加福音\tLucas
42\t2\t6\t他们在那里的时候，马利亚的产期到了，
42\t2\t7\t就生了头胎的儿子，用布包起来，放在马槽里，因为客店里没有地方。
42\t2\t8\t在伯利恒之野地里有牧羊的人，夜间按着更次看守羊群。
42\t2\t9\t有主的使者站在他们旁边，主的荣光四面照着他们，牧羊的人就甚惧怕。
42\t2\t10\t那天使对他们说：“不要惧怕！我报给你们大喜的信息，是关乎万民的；
42\t2\t11\t因今天在大卫的城里，为你们生了救主，就是主基督。
42\t2\t12\t你们要看见一个婴孩，包着布，卧在马槽里，那就是记号了。”
42\t3\t1\t凯撒提庇留在位第十五年，本丢彼拉多作犹太巡抚，
`;

test('今天讲的那段经文：念到两次以后告诉控制端，前后几节拆成短句给 Azure 当热词；读音像经文里的词时提醒', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'focus-'));
  fs.writeFileSync(path.join(dir, 'bible-cuv.txt'), LUKE);
  const bible = new BibleIndex({ file: path.join(dir, 'bible-cuv.txt'), log: quiet }).loadSync();
  const { p, provider, say } = setup({ bible });
  const focus = [];
  p.on('passage-focus', (x) => focus.push(x));
  assert.deepStrictEqual(p.focusClauses(), []);
  await say('那天使对他们说不要惧怕我报给你们大喜的信息。');
  assert.deepStrictEqual(focus, [], '只念到一次：可能只是顺口引用');
  await say('因今天在大卫的城里为你们生了救主就是主基督。');
  assert.strictEqual(focus.length, 1);
  assert.match(focus[0][0], /^路加福音 2:6-12$/, '同一章里前后几节，不到第 3 章');
  const clauses = p.focusClauses();
  assert.ok(clauses.includes('放在马槽里') && clauses.includes('主的荣光四面照着他们') && !clauses.some((c) => /凯撒/.test(c)), clauses.join('|'));
  assert.ok(clauses.every((c) => c.length >= 4 && c.length <= 16));
  await say('你看到那个硬盘了吗。');
  assert.deepStrictEqual(brief(provider.calls[provider.calls.length - 1].options.doubts || []), ['硬盘→婴孩'], '今天还没说过"婴孩"，但经文里有');
});

test('提示词：可能听错的词放在这一段前面；没有就不写；没有讲章时不发讲章的说明', () => {
  const msg = buildUserMessage({ text: '我还可以写了吗', doubts: [{ from: '写了', to: ['喜乐'] }] });
  assert.match(msg, /写了 → 喜乐/);
  assert.ok(msg.indexOf('写了 → 喜乐') < msg.indexOf('Segment to translate'));
  const plain = buildUserMessage({ text: '我还可以写了吗' });
  assert.ok(!/mishearing/i.test(plain) && !/manuscript/i.test(plain));
  const ms = buildUserMessage({ text: '我们要回转', manuscript: { following: true, lines: [{ zh: '我们要回转。', current: true }] } });
  assert.match(ms, /How to use the manuscript/);
  const sys = buildSystemPrompt({});
  assert.ok(!/How to use the manuscript/.test(sys));
  assert.match(sys, /如果…的话 only means "if"/);
});

test('记录：提醒过的词写进 segments.jsonl 和 transcript', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-'));
  const log = new SessionLog({ dir });
  log.caption({ id: 7, zhRaw: '我还可以写了吗', zhFixed: '我还可以写了吗', zh: '我还可以喜乐吗', es: '¿Aún puedo alegrarme?', shownAt: 1000, committedAt: 500, corrections: [], doubts: [{ from: '写了', to: ['喜乐'] }] });
  await new Promise((r) => log.segments.end(r));
  await new Promise((r) => log.transcript.end(r));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(log.paths.segments, 'utf8')).doubts, ['写了→喜乐']);
  assert.match(fs.readFileSync(log.paths.transcript, 'utf8'), /"写了"可能是"喜乐"/);
});
