const test = require('node:test');
const assert = require('node:assert');
const { PassageMatcher } = require('../lib/passage');

const INFO = `题目：梦游症候群（以弗所书系列19）
经文：以弗所书 5:6-14
6 不要被人虚浮的话欺哄；因这些事，神的忿怒必临到那悖逆之子。
7 所以，你们不要与他们同伙。
8 从前你们是暗昧的，但如今在主里面是光明的，行事为人就当像光明的子女。
9 光明所结的果子就是一切良善、公义、诚实。
10 总要察验何为主所喜悦的事。
11 那暗昧无益的事，不要与人同行，倒要责备行这事的人；
12 因为他们暗中所行的，就是提起来也是可耻的。
13 凡事受了责备，就被光显明出来，因为一切能显明的就是光。
14 所以主说：你这睡着的人当醒过来，从死里复活，基督就要光照你了。
王牧师=pastor Wang`;

const pm = new PassageMatcher();
pm.setText(INFO);

test('经文取自讲道信息里的经文行（题目行、术语行不算）', () => {
  assert.ok(pm.active);
  assert.ok(pm.passage.startsWith('不要被人虚浮的话欺哄'));
  assert.ok(!pm.passage.includes('梦游症候群'));
  assert.ok(!pm.passage.includes('王牧师'));
});

test('读经时识别错的字按经文原文改正', () => {
  const cases = [
    ['不要被人屈服的话欺哄因这些事神的愤怒必淋到那被逆之死', '不要被人虚浮的话欺哄因这些事神的忿怒必临到那悖逆之子'],
    ['所以主说你这睡着的人刚醒过来', '所以主说你这睡着的人当醒过来'],
    ['凡是受的责备就被光写明出来', '凡事受了责备就被光显明出来'],
    ['光明所结的果子就是一切良善公益诚实', '光明所结的果子就是一切良善公义诚实'],
  ];
  for (const [input, expected] of cases) {
    assert.strictEqual(pm.correct(input).text, expected);
  }
});

test('带标点的文字：改字但保留标点', () => {
  const r = pm.correct('从前你们是暧昧的，但如今在主里面是光明的。');
  assert.strictEqual(r.text, '从前你们是暗昧的，但如今在主里面是光明的。');
  assert.strictEqual(r.changes[0].kind, 'passage');
});

test('讲员自己的话、改写经文的话不会被"改回"经文', () => {
  const normal = [
    '我们今天要学习怎样醒过来',
    '你有没有发现你的班有问题',
    '我今天早上很早就醒过来了',
    '保罗说你们要像光明的子女一样生活',
    '你不要跟他们同伙因为你同伙你会失去分辨力',
    '所以不要被虚浮的话继续欺哄你',
    // 真实录音里讲员的说法（和经文只差一两个字，但那是讲员自己的话）
    '因为他们在暗中所行的',
    '他说你要责备行这个事的',
    '的果子就是一切良善公义诚实从暗',
  ];
  for (const s of normal) assert.strictEqual(pm.correct(s).text, s, s);
});

test('讲员自己的话碰巧和经文上一句的最后一个字读音像：不改、不加标点（"这才叫|学了他的真理"）；真的在念照样改', () => {
  const m = new PassageMatcher();
  m.setText('经文：以弗所书 4:20-21\n20 你们学了基督，却不是这样。\n21 如果你们听过他的道，领了他的教，学了他的真理，');
  assert.strictEqual(m.correct('当中这才叫学了他的真理').text, '当中这才叫学了他的真理');
  const marks = m.marks('当中这才叫学了他的真理');
  assert.ok(!marks || !marks.marks.has(5), '不在"叫"后面加逗号');
  // 真的在念这一节：照样改
  assert.strictEqual(m.correct('领了他的叫学了他的真理').text, '领了他的教学了他的真理');
});

test('读经时上一段在一句话中间切开，这一段从那句的最后一个字开始：照样改（"看见他的时|候，也无美貌"）', () => {
  const m = new PassageMatcher();
  m.setText('经文：以赛亚书 53:2\n2 他在耶和华面前生长如嫩芽，像根出于干地。他无佳形美容；我们看见他的时候，也无美貌使我们羡慕他。');
  m.observe('他无佳形美容我们看见他的时');
  assert.strictEqual(m.correct('后也无美貌使我们羡慕他').text, '候也无美貌使我们羡慕他');
});

test('没有贴经文时什么都不做', () => {
  const empty = new PassageMatcher();
  empty.setText('题目：浪子回头\n经文：路加福音 15:11-32');
  assert.ok(!empty.active);
  assert.strictEqual(empty.correct('不要被人屈服的话欺哄').text, '不要被人屈服的话欺哄');
});

test('读经时按经文原文的标点断句（不会切成"不要被人虚浮的话 | 欺哄因这些事"）', async () => {
  const path = require('path');
  const { VirtualClock } = require('../lib/clock');
  const { Translator } = require('../lib/translator');
  const { Pipeline } = require('../lib/pipeline');
  const { Glossary } = require('../lib/glossary');
  const glossary = Glossary.load({
    glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
    correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
  });
  const clock = new VirtualClock(0);
  const provider = { name: 'fake', translate: (text) => Promise.resolve(`es:${text}`) };
  // 故意给一个"标点模型"，它把逗号放错在"虚浮的话"后面（真实录音里就是这样）
  const wrongModel = (t) => {
    const m = new Map();
    const k = t.indexOf('虚浮的话');
    if (k >= 0) m.set(k + 4, '，');
    return m;
  };
  const pipeline = new Pipeline({ clock, glossary, translator: new Translator({ primary: provider, clock }), sermonInfo: INFO, punctuate: wrongModel });
  const segs = [];
  pipeline.on('segment', (s) => segs.push(s));
  const text = '不要被人虚浮的话欺哄因这些事神的忿怒必临到那悖逆之子所以你们不要与他们同伙';
  for (let k = 1; k <= text.length; k++) {
    clock.setTimeout(() => pipeline.handleAsr({ sessionId: 's', utteranceId: 1, text: text.slice(0, k), final: false }), Math.round((k / 5) * 1000));
  }
  const tick = clock.setInterval(() => pipeline.tick(), 150);
  await clock.runUntil(Math.round((text.length / 5) * 1000) + 5000);
  clock.clearInterval(tick);
  pipeline.flush('end');
  await clock.runUntil(clock.now() + 1000);
  assert.strictEqual(segs.map((s) => s.zhRaw).join(''), text);
  assert.ok(!segs.some((s) => s.zhRaw.endsWith('虚浮的话')), `不应断在"虚浮的话"后面：${segs.map((s) => s.zhRaw).join(' | ')}`);
  assert.ok(segs.some((s) => /欺哄；/.test(s.zh)), `交给翻译的中文应带经文的标点：${segs.map((s) => s.zh).join(' | ')}`);
});

test('4.8 段尾的错字：后面的话正好接着经文往下念时照样改（只改这一段里的字）；后面不是经文就不改', () => {
  const p = new PassageMatcher();
  p.setText(`经文：以赛亚书 1:19-20
19 你们若甘心听从，必吃地上的美物；
20 若不听从，反倒悖逆，必被刀剑吞灭。这是耶和华亲口说的。`);
  p.observe('若是不听从，反倒悖逆，');
  // 只看这一段：最后一个字"没"和经文"灭"读音不像，又在段尾，不敢改
  assert.strictEqual(p.correct('必被刀剑吞没。').text, '必被刀剑吞没。');
  // 讲员接着念"这是耶和华亲口说的"：说明"吞没"在经文中间，改
  assert.strictEqual(p.correct('必被刀剑吞没。', { following: '这是耶和华亲' }).text, '必被刀剑吞灭。');
  // 后面是讲员自己的话：不改
  assert.strictEqual(p.correct('必被刀剑吞没。', { following: '然后我们来看' }).text, '必被刀剑吞没。');
  // 后面的字不会被加进这一段
  assert.ok(!p.correct('必被刀剑吞没。', { following: '这是耶和华亲' }).text.includes('这是'));
});
