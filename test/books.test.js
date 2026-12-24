/**
 * 4.9：用现场记录补的纠错——
 *  - "第几章"前面认错的书卷名（你心理记第八章 → 尼希米记第八章），只在这卷书今天已经提到过时才改
 *  - 纠错表的 "@@ 词"：今天读的经文里有这个词才改（主的生日 → 主的圣日）
 *  - 新补的纠错条目不会把正常的话改掉
 *  - 翻译引擎的译文里夹着汉字：去掉
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { Glossary } = require('../lib/glossary');
const { VirtualClock } = require('../lib/clock');
const { Translator } = require('../lib/translator');
const { Pipeline } = require('../lib/pipeline');
const MockProvider = require('../translationProviders/mock');
const { parseLlmOutput } = require('../translationProviders/prompt');
const { dropChinese } = require('../lib/textUtils');
const { loadBible } = require('../lib/bible');

const load = () => Glossary.load({ glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'), correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt') });
const glossary = load();
const HOT = { hotBooks: ['尼希米记'] };

test('认错的书卷名：这卷书今天提到过，"第几章"前面那几个字又像它 → 改回来', () => {
  const cases = [
    ['你心理记第八章。', '尼希米记第八章。'],
    ['好像这个零星米记的第八章第六节那边。', '好像这个尼希米记的第八章第六节那边。'],
    ['你心里记得第八章', '尼希米记的第八章'],
    ['你可以选择好像在你心里记第八章的时候', '你可以选择好像在尼希米记第八章的时候'],
    ['在那个时候在你心里记忆的第八章当中', '在那个时候在尼希米记的第八章当中'],
    ['告诉我们在你心笔记里面有好多的人。', '告诉我们在尼希米记里面有好多的人。'],
  ];
  for (const [raw, want] of cases) {
    const r = glossary.correct(raw, HOT);
    assert.strictEqual(r.text, want);
    assert.ok(r.changes.some((c) => c.kind === 'book' && c.to.startsWith('尼希米记')));
  }
});

test('认错的书卷名：今天没提到过这卷书时不改；别的书卷名、正常的话也不动', () => {
  assert.strictEqual(glossary.correct('你心理记第八章。').text, '你心理记第八章。', '没提到过尼希米记：不改');
  for (const ok of ['我们来读利未记第八章', '这是他日记的第八章', '我们上礼拜讲到第八章', '尼希米记第八章', '你要在心里记得第八章说的话', '我们今天来看第八章', '他们在以斯拉记里面', '以斯拉记第八章', '在我们心里面']) {
    assert.strictEqual(glossary.correct(ok, HOT).text, ok, ok);
  }
  // 今日讲道信息里写了这卷书：也算"热"
  const g = load();
  g.setTodayText('题目：靠耶和华而得的喜乐\n经文：尼希米记 8:1-12');
  assert.strictEqual(g.correct('你心理记第八章').text, '尼希米记第八章');
});

function setupPipeline(g = load(), { bible = null } = {}) {
  const clock = new VirtualClock(0);
  const translator = new Translator({ primary: new MockProvider({ clock, latencyMs: 100, jitterMs: 0, glossary: g }), clock });
  const pipeline = new Pipeline({ clock, glossary: g, translator, minGapMs: 0, catchUpGapMs: 0, bible });
  const captions = [];
  pipeline.on('caption', (c) => captions.push(c));
  const tick = clock.setInterval(() => pipeline.tick(), 150);
  let key = 0;
  const say = async (text) => {
    pipeline.handleAsr({ sessionId: 's', utteranceId: ++key, text, final: true });
    await clock.runUntil(clock.now() + 2500);
  };
  return { clock, pipeline, captions, say, stop: () => clock.clearInterval(tick) };
}

test('流水线：这场讲道里书卷名说对过两次以后，后面认错的"第几章"才会按它改', async () => {
  const { captions, say, stop } = setupPipeline();
  await say('你心理记第八章是我们今天要看的。');
  await say('我们很少会读到这段经文尼希米记的第八章。');
  await say('我们会在旧约的尼希米记里面来看到。');
  await say('你心理记第八章是我们今天要看的。');
  stop();
  const zh = captions.map((c) => c.zhFixed);
  assert.ok(zh[0].startsWith('你心理记'), `第一次还没提到过：${zh[0]}`);
  assert.ok(zh[zh.length - 1].startsWith('尼希米记第八章'), `提到过两次以后：${zh[zh.length - 1]}`);
  assert.ok(captions[captions.length - 1].corrections.some((c) => c.kind === 'book'));
});

test('纠错表的 "@@ 词"：今天读的经文里有这个词才改——读过尼希米记 8:10 的那天"主的生日"改成"主的圣日"，别的日子不动', async () => {
  assert.strictEqual(glossary.correct('因为今天是我们的主的生日。').text, '因为今天是我们的主的生日。');
  assert.strictEqual(glossary.correct('因为今天是我们的主的生日。', { scripture: '因为今日是我们主的圣日。你们不要忧愁' }).text, '因为今天是我们的主的圣日。');
  // 经文贴在今日讲道信息里也算
  const g = load();
  g.setTodayText('经文：尼希米记 8:10\n10 又对他们说：你们去吃肥美的，喝甘甜的，有不能预备的就分给他，因为今日是我们主的圣日。');
  assert.strictEqual(g.correct('我们主的生日').text, '我们主的圣日');
  // 整条流水线：讲员念了那一节（整本和合本认出来），后面再说"主的生日"就会改
  const bible = loadBible({ dataDir: path.join(__dirname, '..', 'data'), sync: true, log: { log() {}, warn() {} } });
  if (!bible || !bible.ready) return; // 没有和合本文件：这一半不测
  const { captions, say, stop } = setupPipeline(load(), { bible });
  await say('圣诞节是我们主的生日。');
  await say('你们去吃肥美的喝甘甜的有不能预备的就分给他因为今日是我们主的圣日。');
  await say('所以今天是我们主的生日。');
  stop();
  const zh = captions.map((c) => c.zhFixed).join('|');
  assert.ok(zh.startsWith('圣诞节是我们主的生日'), zh);
  assert.ok(/所以今天是我们主的圣日/.test(zh), zh);
});

test('现场认错的那批词（4.9）：改对；长得像但其实没错的话不动', () => {
  const fix = [
    ['前面两次大家分享金牌的主题', '敬拜的主题'],
    ['我手要手结心轻的来到神的面前', '手洁心清'],
    ['每一次都是神仙开始。', '神先开始'],
    ['我们称颂自大的神', '至大的神'],
    ['他用薄雪洗净我们。', '宝血'],
    ['我们来回应天赋', '回应天父'],
    ['田富爸爸我需要你', '天父爸爸'],
    ['他们脸浮于地那为什么', '脸伏于地'],
    ['他说获灾我是嘴唇不解的人', '祸哉我是嘴唇不洁'],
    ['而当这一些李伟仁', '利未人'],
    ['银慧跟平时我们来到教会有什么不一样', '营会'],
    ['我是不是可以教给我们今天的思慧', '今天的司会'],
    ['我们现在加试报告。', '家事报告'],
    ['来尼希米记第八章的巴结那边。', '第八章的八节'],
  ];
  for (const [raw, want] of fix) assert.ok(glossary.correct(raw).text.includes(want), `${raw} → ${glossary.correct(raw).text}`);
  for (const ok of ['他拿了奥运金牌', '神给你的天赋', '不是求神仙保佑', '今天是我们主的生日', '我最近很烦心', '下了一场薄雪', '大家一起回忆一下', '这个地区获灾很严重']) {
    assert.strictEqual(glossary.correct(ok).text, ok, ok);
  }
});

test('译文里夹着汉字（翻译引擎偶尔把中文原样留下）：去掉；整条都是汉字就是空的，不上大屏', () => {
  assert.strictEqual(dropChinese('支取'), '');
  assert.strictEqual(dropChinese('Dios nos da 支取 su gracia.'), 'Dios nos da su gracia.');
  assert.strictEqual(dropChinese('«求主帮助» Señor, ayúdanos.'), 'Señor, ayúdanos.');
  assert.strictEqual(dropChinese('Todo bien, hermanos.'), 'Todo bien, hermanos.');
  assert.deepStrictEqual(parseLlmOutput('{"zh":"支取","translation":"支取"}'), { text: '', source: '支取', ok: true });
  assert.strictEqual(parseLlmOutput('{"zh":"神的恩典","translation":"La gracia de Dios 恩典."}').text, 'La gracia de Dios.');
});

test('流水线（4.10）：讲道里提到两次约书亚记以后，告诉控制端今天讲的是哪卷书；这卷书里的两个字的人名地名开始按读音改', async () => {
  const bible = loadBible({ dataDir: path.join(__dirname, '..', 'data'), sync: true, log: { log() {}, warn() {} } });
  if (!bible || !bible.ready) return; // 没有和合本文件：不测
  assert.ok(bible.bookText('约书亚记').includes('基遍'));
  assert.strictEqual(bible.bookText('没有这卷书'), '');
  const { pipeline, captions, say, stop } = setupPipeline(load(), { bible });
  const hot = [];
  pipeline.on('hot-books', (b) => hot.push(b.join(' ')));
  await say('他们到了底壁啊。');
  await say('今天我们一起来读约书亚记。');
  await say('约书亚记一共有24章。');
  await say('他们到了底壁啊。');
  stop();
  const zh = captions.map((c) => c.zhFixed);
  assert.ok(zh[0].includes('底壁'), `还不知道今天讲哪卷书：${zh[0]}`);
  assert.ok(zh[zh.length - 1].includes('底璧'), `知道了以后：${zh[zh.length - 1]}`);
  assert.deepStrictEqual(hot, ['约书亚记']);
});

test('约书亚记那场补的纠错（4.10）：改对；长得像但其实没错的话不动（讲约书亚记的时候也不动）', () => {
  const J = { hotBooks: ['约书亚记'] };
  const fix = [
    ['现在天赋，我们仰望你', '现在天父，我们仰望你'],
    ['亲爱的天赋，求你帮助我们', '亲爱的天父，求你帮助我们'],
    ['声音上讲还有很多未得之地', '圣经上讲还有很多未得之地'],
    ['摄影上讲有一个妓女', '圣经上讲有一个妓女'],
    ['最的影响力是非常可怕的', '罪的影响力是非常可怕的'],
    ['透过约书亚记忆', '透过约书亚记'],
    ['上帝的命令是要让抬约柜的技师先到', '上帝的命令是要让抬约柜的祭司先到'],
    ['要行割礼，什么叫行隔离？', '要行割礼，什么叫行割礼？'],
    ['我们必定侍奉约翰。', '我们必定侍奉耶和华。'],
    ['至于我和我家必定要释放耶和华', '至于我和我家必定要事奉耶和华'],
  ];
  for (const [a, b] of fix) assert.strictEqual(glossary.correct(a, J).text, b, a);
  const keep = [
    '这是你的天赋啊', '上帝给我们不同的天赋，我们要好好使用', '疫情的时候我们要隔离', '他是一个汽车技师', '他在矿业公司生活了很多年',
    '他是个胖子', '他在摄影上有一个突破', '从声音上讲这首歌很好听', '公元四世纪', '四世纪的教父奥古斯丁', '南丁格尔是护士',
    '甘地走过很多路', '他的爱车', '约书亚记忆犹新', '这个事件很重要', '我买了五个碗。', '我们两个玩的很开心', '渔夫撒了五个网。', '耶利哥成为废墟',
  ];
  for (const s of keep) assert.strictEqual(glossary.correct(s, J).text, s, s);
});
