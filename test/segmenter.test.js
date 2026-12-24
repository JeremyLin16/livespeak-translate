const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { VirtualClock } = require('../lib/clock');
const { Segmenter } = require('../lib/segmenter');
const { Glossary } = require('../lib/glossary');

const glossary = Glossary.load({
  glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
  correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
});

function setup(config = {}) {
  const clock = new VirtualClock(0);
  const commits = [];
  const seg = new Segmenter({
    clock,
    config,
    onCommit: (c) => commits.push({ ...c, t: clock.now() }),
    protectedSpans: (t) => glossary.protectedSpans(t),
  });
  const tick = clock.setInterval(() => seg.tick(), 150);
  return { clock, seg, commits, stop: () => clock.clearInterval(tick) };
}

/** 模拟讲员以 rate 字/秒说出 text（中间结果逐字增长），可选最后给 final */
function speak(clock, seg, { key = 1, text, rate = 5, start = 0, final = true, finalDelay = 600 }) {
  let t = start;
  for (let k = 1; k <= text.length; k++) {
    t = start + Math.round((k / rate) * 1000);
    clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: key, text: text.slice(0, k), final: false }), t);
  }
  if (final) clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: key, text, final: true }), t + finalDelay);
  return t + finalDelay;
}

test('一句话说完（final）整句提交一次', async () => {
  const { clock, seg, commits, stop } = setup();
  const end = speak(clock, seg, { text: '今天我们要一起来看路加福音第十五章' });
  await clock.runUntil(end + 2000);
  stop();
  assert.strictEqual(commits.length, 1);
  assert.strictEqual(commits[0].text, '今天我们要一起来看路加福音第十五章');
});

test('讲员一直不停顿：在好的断点提前切，文字不丢不重复，也不切开术语', async () => {
  const { clock, seg, commits, stop } = setup();
  const text = '我们来看第三个比喻就是浪子的比喻一个人有两个儿子小儿子对父亲说父亲请你把我应得的家业分给我但是结果呢他花尽了一切所以弟兄姊妹我们要回到以马内利的神面前';
  const end = speak(clock, seg, { text, rate: 5.5 });
  await clock.runUntil(end + 3000);
  stop();
  assert.ok(commits.length >= 4, `应该切成好几段，实际 ${commits.length} 段`);
  assert.strictEqual(commits.map((c) => c.text).join(''), text);
  for (const c of commits) {
    assert.ok(!c.text.endsWith('以马') && !c.text.startsWith('内利'), `不能把"以马内利"切开：${c.text}`);
    assert.ok(c.text.length <= 36, `一段不应太长：${c.text}`);
  }
  // 第一段不需要等到整句结束
  assert.ok(commits[0].t < end - 5000, '第一段应该在讲员说完之前很久就提交');
});

test('句末剩下几个字（不是完整短句）会先留着，接到下一句开头', async () => {
  const { clock, seg, commits, stop } = setup();
  const e1 = speak(clock, seg, { key: 1, text: '我们今天' });
  const e2 = speak(clock, seg, { key: 2, text: '要一起来学习一个很重要的真理', start: e1 + 300 });
  await clock.runUntil(e2 + 3000);
  stop();
  assert.deepStrictEqual(commits.map((c) => c.text), ['我们今天要一起来学习一个很重要的真理']);
});

test('"阿们"这类完整短句马上提交；纯口头禅不提交', async () => {
  const { clock, seg, commits, stop } = setup();
  const e1 = speak(clock, seg, { key: 1, text: '嗯那个' });
  const e2 = speak(clock, seg, { key: 2, text: '阿们', start: e1 + 500 });
  await clock.runUntil(e2 + 3000);
  stop();
  assert.deepStrictEqual(commits.map((c) => c.text), ['阿们']);
});

test('识别引擎改了已经提交的字：不会重复、也不会漏字', async () => {
  const { clock, seg, commits, stop } = setup();
  const text = '弟兄姊妹这就是悔改悔改不只是难过而是转身回到父亲那里所以我们今天要回家';
  const wrong = text.replace('难过', '南国');
  // 中间结果一直是错的版本，final 时改对
  let t = 0;
  for (let k = 1; k <= wrong.length; k++) {
    t = Math.round((k / 5.5) * 1000);
    clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: wrong.slice(0, k), final: false }), t);
  }
  clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text, final: true }), t + 600);
  await clock.runUntil(t + 3000);
  stop();
  const joined = commits.map((c) => c.text).join('');
  assert.strictEqual(joined.length, text.length, `总字数应一致：${joined}`);
  assert.ok(joined.endsWith('所以我们今天要回家'));
});

test('停顿太久先提交了，讲员接着说同一句：只提交新增的部分', async () => {
  const { clock, seg, commits, stop } = setup();
  const first = '我们一起来看这段经文';
  const more = `${first}耶稣说我就是道路真理生命`;
  for (let k = 1; k <= first.length; k++) clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 7, text: first.slice(0, k) }), k * 200);
  // 5 秒没有任何更新（比如控制端断线），然后同一句继续
  for (let k = first.length + 1; k <= more.length; k++) clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 7, text: more.slice(0, k) }), 7000 + k * 200);
  clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 7, text: more, final: true }), 7000 + more.length * 200 + 500);
  await clock.runUntil(20000);
  stop();
  assert.strictEqual(commits.map((c) => c.text).join(''), more);
});

test('重复收到早已处理过的 final 会被忽略', async () => {
  const { clock, seg, commits, stop } = setup();
  const e1 = speak(clock, seg, { key: 1, text: '神爱世人甚至将他的独生子赐给他们' });
  const e2 = speak(clock, seg, { key: 2, text: '叫一切信他的不至灭亡反得永生', start: e1 + 300 });
  clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: '神爱世人甚至将他的独生子赐给他们', final: true }), e2 + 500);
  await clock.runUntil(e2 + 3000);
  stop();
  assert.strictEqual(commits.length, 2);
});

test('4.14 识别结果忽然缩短到只剩开头（或者变成空的），再长回来：前面已经上过大屏的不会再出来一遍', async () => {
  const text = '我们来看第三个比喻就是浪子的比喻一个人有两个儿子小儿子对父亲说父亲请你把我应得的家业分给我但是结果呢他花尽了一切所以弟兄姊妹我们要回到以马内利的神面前';
  for (const cut of [0, 3, 20]) {
    const { clock, seg, commits, stop } = setup();
    const at = Math.round((55 / 5.5) * 1000) + 40; // 说到第 55 个字，前面已经切走好几段了
    const end = speak(clock, seg, { text, rate: 5.5 });
    clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: text.slice(0, cut), final: false }), at);
    await clock.runUntil(end + 3000);
    stop();
    assert.strictEqual(commits.map((c) => c.text).join(''), text, `缩短到 ${cut} 个字`);
  }
});

test('4.14 识别引擎把整句换成了完全不一样的话（先猜成英语，后来改回中文）：换了以后说的照常出来', async () => {
  const { clock, seg, commits, stop } = setup();
  clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: 'you been busy then you what is that', final: false }), 0);
  await clock.runUntil(6000); // 停了很久：那一串先提交了
  const said = '你要是有这个心就把它放在神的面前';
  for (let k = 3; k <= said.length; k++) clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: said.slice(0, k), final: k === said.length }), 100 + k * 200);
  await clock.runUntil(20000);
  stop();
  const zh = commits.map((c) => c.text).filter((t) => /[\u4e00-\u9fff]/.test(t)).join('');
  assert.ok(zh.endsWith('有这个心就把它放在神的面前'), JSON.stringify(commits.map((c) => c.text)));
});

test('Azure 式定稿（带标点、数字写成阿拉伯数字）接在提前切走的部分后面：不重复、不漏字、开头不留逗号', async () => {
  const { VirtualClock } = require('../lib/clock');
  const { Segmenter } = require('../lib/segmenter');
  const { Glossary } = require('../lib/glossary');
  const path = require('path');
  const g = Glossary.load({ glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'), correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt') });
  const clock = new VirtualClock(0);
  const out = [];
  const seg = new Segmenter({ clock, config: { stableMs: 600, tailGuard: 1 }, onCommit: (s) => out.push(s.text), protectedSpans: (t) => g.protectedSpans(t) });
  const full = '我们今天要来看以弗所书第五章但是我们要先来祷告求神开我们的心';
  let t = 0;
  for (let n = 2; n <= full.length; n += 2) {
    const text = full.slice(0, n);
    clock.setTimeout(() => seg.handleAsr({ utteranceId: 1, text }), t);
    t += 300;
  }
  clock.setTimeout(() => seg.handleAsr({ utteranceId: 1, text: '我们今天要来看以弗所书第5章，但是我们要先来祷告，求神开我们的心。', final: true }), t + 300);
  const iv = clock.setInterval(() => seg.tick(), 150);
  await clock.runUntil(t + 5000);
  clock.clearInterval(iv);
  assert.deepStrictEqual(out, ['我们今天要来看以弗所书第五章', '但是我们要先来祷告，求神开我们的心。']);
});


test('定稿来得比"字稳定"早：剩下这段的开头正是刚预判过（已经在提前翻译）的那一段 → 先把它切出去', async () => {
  const clock = new VirtualClock(0);
  const commits = [];
  const previews = [];
  const seg = new Segmenter({
    clock,
    config: { stableMs: 400, tailGuard: 1 },
    onCommit: (c) => commits.push(c.text),
    protectedSpans: (t) => glossary.protectedSpans(t),
    onPreview: (p) => previews.push(p.text),
  });
  // 中间结果一下子多出"但是你们"：能看出"我们都是罪人"后面可以断；还没等到字稳定，定稿（带标点）就来了
  seg.handleAsr({ sessionId: 's', utteranceId: 1, text: '弟兄姊妹我们都是罪人', final: false });
  seg.handleAsr({ sessionId: 's', utteranceId: 1, text: '弟兄姊妹我们都是罪人但是你们', final: false });
  assert.ok(previews.includes('弟兄姊妹我们都是罪人'), `预判：${previews.join(' | ')}`);
  seg.handleAsr({ sessionId: 's', utteranceId: 1, text: '弟兄姊妹，我们都是罪人，但是你们要悔改。', final: true });
  assert.deepStrictEqual(commits, ['弟兄姊妹，我们都是罪人，', '但是你们要悔改。']);
});

test('讲员停顿 0.3 秒：还没提交的整句先拿去提前翻译；定稿来了正好是这一句 → 整句提交（用上提前翻译的结果）', async () => {
  const clock = new VirtualClock(0);
  const commits = [];
  const previews = [];
  const seg = new Segmenter({
    clock,
    config: { stableMs: 400, tailGuard: 1, pausePreviewMs: 300 },
    onCommit: (c) => commits.push({ text: c.text, at: clock.now() }),
    protectedSpans: (t) => glossary.protectedSpans(t),
    onPreview: (p) => previews.push({ text: p.text, at: clock.now(), pause: Boolean(p.pause) }),
  });
  const tick = clock.setInterval(() => seg.tick(), 150);
  // 讲员说完一句停下来；Azure 的定稿 0.6 秒以后才来
  const end = speak(clock, seg, { text: '我们要彼此相爱彼此饶恕', rate: 5, finalDelay: 600 });
  await clock.runUntil(end + 1500);
  clock.clearInterval(tick);
  const p = previews.find((x) => x.pause);
  assert.ok(p, `停顿时应该提前翻译整句：${JSON.stringify(previews)}`);
  assert.strictEqual(p.text, '我们要彼此相爱彼此饶恕');
  assert.ok(p.at < end, '在定稿到达之前就开始翻译');
  assert.deepStrictEqual(commits.map((c) => c.text), ['我们要彼此相爱彼此饶恕']);
});

test('停顿时如果话明显没说完（"…神的"、"…在"）、或者太短：不提前翻译整句', async () => {
  for (const text of ['我们要来看神的', '我们一起站在', '阿们']) {
    const clock = new VirtualClock(0);
    const previews = [];
    const seg = new Segmenter({
      clock,
      config: { stableMs: 400, tailGuard: 1, pausePreviewMs: 300 },
      onCommit: () => {},
      protectedSpans: (t) => glossary.protectedSpans(t),
      onPreview: (p) => previews.push(p),
    });
    const tick = clock.setInterval(() => seg.tick(), 150);
    const end = speak(clock, seg, { text, rate: 5, final: false });
    await clock.runUntil(end + 1200);
    clock.clearInterval(tick);
    assert.ok(!previews.some((p) => p.pause), `${text}：${JSON.stringify(previews.map((p) => p.text))}`);
  }
});

test('停顿以后讲员接着说同一句：停顿的地方是断点（定稿在那里有逗号）就先切出去（已经在翻译）；不是断点就不在那里切', async () => {
  async function run(finalText) {
    const clock = new VirtualClock(0);
    const commits = [];
    const seg = new Segmenter({
      clock,
      config: { stableMs: 400, tailGuard: 1, pausePreviewMs: 300 },
      onCommit: (c) => commits.push(c.text),
      protectedSpans: (t) => glossary.protectedSpans(t),
      onPreview: () => {},
    });
    const tick = clock.setInterval(() => seg.tick(), 150);
    const [first, second] = finalText.replace(/[，。]/g, '|').split('|').filter(Boolean).length === 2
      ? finalText.replace(/。$/, '').split('，')
      : [finalText.slice(0, 7), finalText.slice(7).replace(/。$/, '')];
    const all = first + second;
    // 说完前半句，停 0.8 秒，再说后半句，最后定稿
    for (let k = 1; k <= first.length; k++) clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: first.slice(0, k), final: false }), k * 200);
    const t1 = first.length * 200 + 800;
    for (let k = first.length + 1; k <= all.length; k++) clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: all.slice(0, k), final: false }), t1 + (k - first.length) * 200);
    const tEnd = t1 + (all.length - first.length) * 200 + 100;
    clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: finalText, final: true }), tEnd);
    await clock.runUntil(tEnd + 2000);
    clock.clearInterval(tick);
    return commits;
  }
  assert.deepStrictEqual(await run('如果你今天很疲倦，你可以来到主的面前。'), ['如果你今天很疲倦，', '你可以来到主的面前。']);
  // "用连结重新充电（停顿）来教我们"：停顿的地方不是断点，整句一起
  assert.deepStrictEqual(await run('保罗用连结重新充电来教我们。'), ['保罗用连结重新充电来教我们。']);
});

test('4.8 马上翻：识别结果一更新、结尾像一个意群说完了，就把到这里为止的整段拿去提前翻译；明显没说完的不翻', async () => {
  const clock = new VirtualClock(0);
  const previews = [];
  const seg = new Segmenter({
    clock,
    config: { stableMs: 300, tailGuard: 0, markRightContext: 2, eagerPreview: true },
    onCommit: () => {},
    protectedSpans: (t) => glossary.protectedSpans(t),
    onPreview: (p) => previews.push({ text: p.text, at: clock.now(), eager: Boolean(p.eager) }),
  });
  const tick = clock.setInterval(() => seg.tick(), 150);
  const end = speak(clock, seg, { text: '我们要彼此相爱彼此饶恕', rate: 5, final: false });
  await clock.runUntil(end + 1000);
  clock.clearInterval(tick);
  const whole = previews.find((p) => p.eager && p.text === '我们要彼此相爱彼此饶恕');
  assert.ok(whole, JSON.stringify(previews));
  assert.strictEqual(whole.at, Math.round((11 / 5) * 1000), '最后一个字一出来就开始翻，不用等后面的字');
  // "…彼此"（会接着说下去）这种结尾也可能翻；但"我们要"（要 → 后面一定还有话）不翻
  assert.ok(!previews.some((p) => p.eager && p.text === '我们要'));

  for (const text of ['我们今天来看神的', '弟兄姊妹我们一起站在', '这个世界很黑暗所以', '我们今天要讲的是那些']) {
    const c2 = new VirtualClock(0);
    const got = [];
    const s2 = new Segmenter({
      clock: c2,
      config: { stableMs: 300, tailGuard: 0, eagerPreview: true },
      onCommit: () => {},
      protectedSpans: (t) => glossary.protectedSpans(t),
      onPreview: (p) => got.push(p),
    });
    const e2 = speak(c2, s2, { text, rate: 5, final: false });
    await c2.runUntil(e2 + 100);
    assert.ok(!got.some((p) => p.eager && p.text === text), `${text}：${JSON.stringify(got.map((p) => p.text))}`);
  }
});

test('4.8 马上翻默认关闭（只有 Azure 的断句参数打开）', () => {
  const { DEFAULTS } = require('../lib/segmenter');
  assert.strictEqual(DEFAULTS.eagerPreview, false);
  const { loadConfig } = require('../lib/config');
  assert.strictEqual(loadConfig({}).segmenterProfiles.azure.eagerPreview, true);
});

test('4.12 省请求：结尾的字很少是一段的结尾（"我们、我以"）时先不翻，讲员停顿 0.3 秒还是会翻；"了、吗"照样马上翻', async () => {
  async function run(text, eagerMinChance) {
    const clock = new VirtualClock(0);
    const got = [];
    const peeked = [];
    const seg = new Segmenter({
      clock,
      config: { stableMs: 300, tailGuard: 0, markRightContext: 2, eagerPreview: true, eagerMinChance, pausePreviewMs: 300 },
      onCommit: () => {},
      protectedSpans: (t) => glossary.protectedSpans(t),
      onPreview: (p) => got.push({ text: p.text, at: clock.now(), kind: p.eager ? 'eager' : p.pause ? 'pause' : 'pre' }),
      onPeek: (t) => peeked.push(t),
    });
    const tick = clock.setInterval(() => seg.tick(), 50);
    const end = speak(clock, seg, { text, rate: 5, final: false });
    await clock.runUntil(end + 1000);
    clock.clearInterval(tick);
    return { whole: got.filter((p) => p.text === text), end, skipped: seg.stats.eagerSkipped, n: got.length, peeked };
  }
  const before = await run('今天上帝要来祝福我们', 0);
  assert.strictEqual(before.whole[0].kind, 'eager');
  const now = await run('今天上帝要来祝福我们', 25);
  assert.strictEqual(now.whole.length, 1);
  assert.strictEqual(now.whole[0].kind, 'pause');
  assert.ok(now.whole[0].at - before.whole[0].at >= 250 && now.whole[0].at - before.whole[0].at <= 400, `${before.whole[0].at} → ${now.whole[0].at}`);
  assert.ok(now.skipped > 0 && now.n < before.n, `${before.n} → ${now.n}`);
  assert.strictEqual(now.peeked.length, now.skipped, '先不翻的也让流水线看一眼（认经文用）');
  assert.ok(now.peeked.includes('今天上帝要来祝福我们'));
  // "了"多半是一段的结尾：和以前一样马上翻
  const end = await run('主耶稣已经复活了', 25);
  assert.strictEqual(end.whole[0].kind, 'eager');
  assert.strictEqual(end.whole[0].at, Math.round((8 / 5) * 1000));
});

test('4.12 结尾的机会表：每个字只出现一次，都是汉字；没收的字按平均算', () => {
  const { endChance, AVERAGE } = require('../lib/endings');
  assert.ok(endChance('我们') < 25 && endChance('我所以') < 25);
  assert.ok(endChance('是不是这样吗') > 60 && endChance('他已经来了') > 50);
  assert.ok(endChance('我想') < endChance('思想'), '两个字的比一个字的准');
  assert.strictEqual(endChance('龘'), AVERAGE);
  assert.strictEqual(endChance(''), AVERAGE);
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'endings.js'), 'utf8');
  const ones = src.slice(src.indexOf('const LAST_ONE'), src.indexOf('const LAST_TWO')).match(/'([^']*)'/g).map((x) => x.slice(1, -1)).join('');
  assert.strictEqual(new Set(ones).size, ones.length);
  assert.match(ones, /^[\u4e00-\u9fff]+$/);
  const { loadConfig } = require('../lib/config');
  assert.strictEqual(loadConfig({}).segmenterProfiles.azure.eagerMinChance, 25);
  assert.strictEqual(loadConfig({ SEG_EAGER_MIN: '0' }).segmenterProfiles.azure.eagerMinChance, 0);
});

test('4.12 不在会把意思说反、说错的地方切：原来切的地方分数降下来，换到旁边对的地方', () => {
  const { cutQuality } = require('../lib/segmenter');
  // [原来切成的前半句, 后半句]：都是现场切错过的
  const bad = [
    ['其实你们成为神儿女的资格没有', '那么困难'], // 上了大屏的是"没有资格"
    ['比起新约应该没有', '那么熟悉所以你要认真听'],
    ['这个世界是神', '他自己创造的对吧'], // "este mundo es Dios"
    ['所以亲爱的年轻人们神', '其实早就知道你的心'],
    ['每一个人停留在这个惧怕', '里面他立刻就把这个大喜的信息'],
  ];
  const good = [
    ['其实你们成为神儿女的资格', '没有那么困难'],
    ['比起新约应该没有那么熟悉', '所以你要认真听'],
    ['所以亲爱的年轻人们', '神其实早就知道你的心'],
    ['每一个人停留在这个惧怕里面', '他立刻就把这个大喜的信息'],
  ];
  const q = ([a, b]) => cutQuality(a + b, a.length, 8, null, undefined);
  for (const x of bad) assert.ok(q(x) < 0, `${x.join('｜')} ${q(x)}`);
  for (const x of good) assert.ok(q(x) >= 0, `${x.join('｜')} ${q(x)}`);
  // 长得像、但本来就是断点的不受影响
  assert.ok(q(['你们到底有没有', '那么今天我们来看']) > q(['其实你们的资格没有', '那么困难']));
  assert.ok(q(['你要知道他就是神', '所以我们要敬拜他']) >= 40);
  assert.ok(q(['你知道什么叫苦毒吗', '里面有很多的怨恨']) >= 40);
});

/** 说到一半断线：头 cut 个字已经认出来了，SDK 把声音再发一遍，识别结果从头很快地再长一遍（again：第二遍认出来的） */
async function dropAndReplay(text, { cut, step = 3, every = 80, again = text, gap = 300 }) {
  const { clock, seg, commits, stop } = setup({ stableMs: 300 });
  const send = (t, x, final) => clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: x, final }), t);
  let t = 0;
  for (let k = 3; k <= cut; k += 3) send((t += 180), text.slice(0, k), false);
  t += gap;
  for (let k = step; k < again.length + step; k += step) send((t += every), again.slice(0, k), false);
  send(t + 300, `${again}。`, true);
  await clock.runUntil(t + 9000);
  stop();
  return commits.map((c) => c.text);
}

test('4.14 说到一半和 Azure 的连接断了一下（SDK 把声音再发一遍，识别从头再来）：上过大屏的那半句不会再出一遍，也不丢字', async () => {
  const text = '以色列人又行耶和华眼中看为恶的事耶和华就把他们交在米甸人手里七年';
  for (const cut of [12, 15, 18, 21, 24, 27]) {
    for (const step of [1, 2, 3, 5, 8]) {
      for (const [every, gap] of [[40, 300], [150, 300], [60, 6000]]) {
        const out = await dropAndReplay(text, { cut, step, every, gap });
        assert.strictEqual(out.join('').replace(/[，。]/g, ''), text, `断在第 ${cut} 个字，每次多 ${step} 个字：${JSON.stringify(out)}`);
      }
    }
  }
  // 第二遍认出来的稍微不一样：多了口头语、改了一两个字、把重复的话认干净了
  const long = '弟兄姐妹我们今天要来看神的话语神的话语是我们脚前的灯是我们路上的光';
  for (const again of [`那么${long}`, `这个这个${long}`, long.replace('神的话语神的话语', '神的话神的话语')]) {
    for (const cut of [15, 21, 30]) {
      const out = (await dropAndReplay(long, { cut, again })).join('').replace(/[，。]/g, '');
      assert.ok(Math.abs(out.length - long.length) <= 4 && out.endsWith('我们路上的光'), `${again.slice(0, 6)}… 断在第 ${cut} 个字：${out}`);
    }
  }
});

test('4.14 刚开口时先猜成英文、已经上了大屏，再整句改回中文：中文从第一个字起都在', async () => {
  for (const [guess, said] of [['you been busy then you what is that', '你要是有这个心就把它放在神的面前'], ['we know what he is doing for us', '阿们'], ['reno hunto', '这时候我请你把你的手举到最高']]) {
    const { clock, seg, commits, stop } = setup({ stableMs: 300 });
    seg.handleAsr({ sessionId: 's', utteranceId: 1, text: guess, final: false });
    await clock.runUntil(7000);
    let t = 0;
    for (let k = 2; k < said.length + 2; k += 2) clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: said.slice(0, k), final: false }), (t += 200));
    clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: `${said}。`, final: true }), t + 400);
    await clock.runUntil(20000);
    stop();
    const zh = commits.map((c) => c.text.replace(/[^\u4e00-\u9fff]/g, '')).join('');
    assert.strictEqual(zh, said, JSON.stringify(commits.map((c) => c.text)));
  }
});
