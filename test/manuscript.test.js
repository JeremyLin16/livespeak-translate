const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Manuscript, spokenCjk, intToZh } = require('../lib/manuscript');
const { PassageMatcher } = require('../lib/passage');
const { ManuscriptPrep, makeGroups, parseLines, sameLine } = require('../lib/manuscriptPrep');
const { buildUserMessage } = require('../translationProviders/prompt');
const { buildPhraseList } = require('../lib/azureSpeech');
const { VirtualClock } = require('../lib/clock');
const { Translator } = require('../lib/translator');
const { Pipeline } = require('../lib/pipeline');
const { Glossary } = require('../lib/glossary');

const TEXT = `一、 引言
今天的主题叫做“来吧，让我们讲讲理吧”，这是引用《以赛亚书》第一章第18节：

“耶和华说：你们来，我们彼此辩论。你们的罪虽像朱红，必变成雪白；虽红如丹颜，必白如羊毛。”（以赛亚书 1:18）

《以赛亚书》可以说是整个旧约里面最关键的一卷书，就像新约的《罗马书》是最关键的一卷书一样。书里讲到一位君王，祂是“受苦的仆人”。

2. 先知以赛亚与时代背景
以赛亚当了60多年的先知，跨越了四个君王：乌西雅、约坦、亚哈斯、希西家，时间大约在主前740年到680年之间。
当时有一个强国叫做亚述，是他们的仇敌。他们不只是面对外在的危机，还有内在的腐败。

主题一：我们真正依靠的到底是谁？（赛 30:15-18）
“主耶和华以色列的圣者曾如此说：‘你们得救在乎归回安息，你们得力在乎平静安稳。’你们竟自不肯！”
当危机来到的时候，我们第一个寻找的到底是谁？第一个电话要打给谁？
`;

function load() {
  const m = new Manuscript();
  m.setText(TEXT);
  return m;
}

test('讲章：分句、标题、引号里的经文，单独的出处并到前一句', () => {
  const m = load();
  assert.ok(m.active);
  const st = m.stats();
  assert.strictEqual(st.sentences, m.sentences.length);
  assert.ok(st.sentences >= 10);
  // 标题行不算句子，但记在后面每一句上
  assert.ok(!m.sentences.some((s) => /^一、|^2\.|^主题一/.test(s.text)));
  const s18 = m.sentences.find((s) => s.text.includes('必白如羊毛'));
  assert.strictEqual(s18.heading, '一、 引言');
  assert.ok(s18.text.endsWith('（以赛亚书 1:18）'), s18.text);
  assert.ok(s18.quote);
  assert.ok(!m.sentences.find((s) => s.text.includes('最关键的一卷书')).quote);
  assert.strictEqual(m.sentences.find((s) => s.text.includes('第一个电话')).heading, '主题一：我们真正依靠的到底是谁？（赛 30:15-18）');
  // 引文：至少 8 个汉字的才算；去掉出处
  const q = m.quoteText().split('\n');
  assert.ok(q.some((l) => l.startsWith('耶和华说：你们来，我们彼此辩论。')));
  assert.ok(q.some((l) => l.includes('你们得救在乎归回安息')));
  assert.ok(q.every((l) => !l.includes('1:18')));
});

test('跟稿用的文字：数字换成读法，去掉出处', () => {
  assert.deepStrictEqual([10, 18, 66, 105, 740].map(intToZh), ['十', '十八', '六十六', '一百零五', '七百四十']);
  assert.strictEqual(spokenCjk('当了60多年，主前740年到680年（以赛亚书 1:18）'), '当了六十多年主前七百四十年到六百八十年');
  assert.strictEqual(spokenCjk('在1948年'), '在一九四八年');
});

test('热词：书名、引号里强调的短词', () => {
  const terms = load().keyTerms();
  for (const t of ['以赛亚书', '罗马书', '受苦的仆人']) assert.ok(terms.includes(t), t);
  // 带逗号的长引文不算（它们按标点拆成短句，另外加进热词）
  assert.ok(!terms.includes('来吧让我们讲讲理吧'));
  assert.ok(terms.every((t) => t.length <= 12));
});

test('跟稿：照着讲章讲、识别有错字也找得到；讲员自己发挥时位置不动', () => {
  const m = load();
  let loc = m.locateRecent([], '以赛亚当了六十多年的先知跨越了四个君王');
  assert.ok(loc && loc.following);
  assert.ok(m.position().text.startsWith('以赛亚当了60多年的先知'));
  loc = m.locateRecent(['以赛亚当了六十多年的先知跨越了四个君王'], '有乌西亚有约旦有亚哈斯还有西西江');
  assert.ok(loc, '识别错字也能跟上');
  const before = m.pointer;
  loc = m.locateRecent(['有乌西亚有约旦有亚哈斯还有西西江'], '各位你知道吗我小时候家里很穷');
  assert.strictEqual(loc, null);
  assert.strictEqual(m.pointer, before);
  assert.strictEqual(m.position().following, false);
  loc = m.locateRecent([], '你们得就在乎归回安息你们得利在乎平静安稳');
  assert.ok(loc && loc.following && !loc.jumped);
  assert.ok(m.position().text.includes('以色列的圣者'));
});

test('跟稿：讲员回头讲前面的内容时跟回去；只是看看（commit=false）不改变位置', () => {
  const m = load();
  m.locateRecent([], '当危机来到的时候我们第一个寻找的到底是谁');
  const end = m.pointer;
  const peek = m.locateRecent([], '耶和华说你们来我们彼此辩论你们的罪虽像朱红必变成雪白', { commit: false });
  assert.ok(peek && peek.end < end);
  assert.strictEqual(m.pointer, end);
  m.locateRecent([], '耶和华说你们来我们彼此辩论你们的罪虽像朱红必变成雪白');
  assert.ok(m.pointer < end);
  assert.ok(m.position().text.includes('朱红'));
});

test('跟稿：离当前位置很远的地方，只有对得很好才跳过去', () => {
  const filler = Array.from({ length: 80 }, (_, i) => `这是第${i + 1}段说明文字，讲的是另外一件完全不相干的事情。`).join('\n');
  const m = new Manuscript();
  m.setText(`${TEXT}\n${filler}\n最后我们来看大山可以挪开，小山可以迁移；但我的慈爱必不离开你，我平安的约也不迁移。`);
  m.locateRecent([], '以赛亚当了六十多年的先知跨越了四个君王');
  const at = m.pointer;
  // 只有几个字对得上：不跳
  assert.strictEqual(m.locateRecent([], '大山呢可以'), null);
  assert.strictEqual(m.pointer, at);
  // 整句对得上：跳过去
  const loc = m.locateRecent([], '大山可以挪开小山可以迁移但我的慈爱必不离开你');
  assert.ok(loc && loc.jumped);
  assert.ok(m.position().text.includes('我的慈爱必不离开你'));
});

test('翻译参考：讲到的这一句、前一句、后面一两句；预先翻好的西语只给到讲到的这一句', () => {
  const m = load();
  const s = m.sentences.find((x) => x.text.includes('你们得救在乎归回安息'));
  const next = m.sentences[s.index + 1];
  m.setTranslations({ [s.key]: 'Así dijo Jehová el Señor, el Santo de Israel', [next.key]: 'Y no quisisteis' });
  const loc = m.locateRecent([], '主耶和华以色列的圣者曾如此说你们得救在乎归回安息');
  const ex = m.excerpt(loc);
  assert.ok(ex.following);
  assert.strictEqual(ex.heading, '主题一：我们真正依靠的到底是谁？（赛 30:15-18）');
  const cur = ex.lines.find((l) => l.current);
  assert.ok(cur.zh.includes('以色列的圣者'));
  assert.strictEqual(cur.es, 'Así dijo Jehová el Señor, el Santo de Israel');
  assert.ok(ex.lines.length >= 2);
  assert.ok(ex.lines.reduce((n, l) => n + l.zh.length, 0) < 300);
  // 后面几句的译文不给（免得翻译引擎把还没说的话也翻出来）
  const after = ex.lines.slice(ex.lines.indexOf(cur) + 1);
  assert.ok(after.length >= 1 && after.every((l) => l.es === undefined));
  // 没有讲章时什么都不给
  const empty = new Manuscript();
  assert.strictEqual(empty.excerpt(null), null);
  assert.strictEqual(empty.locate('随便说几句话试试看'), null);
});

test('讲章里的经文：读经纠错；接着往下读时一半是错字也能改对', () => {
  const pm = new PassageMatcher();
  pm.setText('他砍伐香柏树，又取柞树和橡树，在树林中选定一棵。他栽种松树，得雨长养。这树，人可用以烧火。\n便不耐烦了。你们举手祷告，我必遮眼不看；就是你们多多地祈祷，我也不听。');
  // 没在读经时：错得太多，不改（免得把讲员自己的话改成经文）
  assert.strictEqual(pm.correct('他栽种宋树德与养养').text, '他栽种宋树德与养养');
  // 上一段刚读到"在树林中选定一棵"，这一段接着往下读：改
  pm.observe(pm.correct('在树林中选定一棵').text);
  assert.strictEqual(pm.correct('他栽种宋树德与养养').text, '他栽种松树得雨长养');
  // 两头的语气词不会被改成经文里的字
  const pm2 = new PassageMatcher();
  pm2.setText('便不耐烦了。你们举手祷告，我必遮眼不看；就是你们多多地祈祷，我也不听。');
  assert.strictEqual(pm2.correct('他说呢你们举手祷告我闭遮眼不看').text, '他说呢你们举手祷告我必遮眼不看');
});

test('讲章预译：分组（经文一句一组）、解析回复、核对抄回来的中文', () => {
  const m = load();
  const groups = makeGroups(m.sentences, () => false, { maxLines: 3, maxChars: 80 });
  assert.ok(groups.every((g) => g.items.length <= 3));
  assert.strictEqual(groups.reduce((n, g) => n + g.items.length, 0), m.sentences.length);
  // 引号里的经文/引文：一句一组，单独翻
  for (const g of groups) {
    if (g.items.some((s) => s.quote)) {
      assert.strictEqual(g.items.length, 1);
      assert.ok(g.solo);
    }
  }
  const some = makeGroups(m.sentences, (s) => s.index % 2 === 0);
  assert.strictEqual(some.reduce((n, g) => n + g.items.length, 0), m.sentences.filter((s) => s.index % 2 === 1).length);
  assert.deepStrictEqual(parseLines('```json\n{"lines": [{"zh": "甲", "es": "a "}, {"zh": "乙", "es": "b"}]}\n```'), [{ zh: '甲', es: 'a' }, { zh: '乙', es: 'b' }]);
  assert.deepStrictEqual(parseLines('{"lines": ["a"]}'), [{ zh: null, es: 'a' }]);
  assert.strictEqual(parseLines('no json'), null);
  assert.ok(sameLine('“耶和华说：你们来，我们彼此辩论。', '耶和华说你们来我们彼此辩论'));
  assert.ok(!sameLine('你们的罪虽像朱红，必变成雪白；', '虽红如丹颜，必白如羊毛。'));
});

/** 假的预译引擎：照着请求里的编号句子回 { zh, es }；behave 可以改写回复 */
function fakePrepProvider(behave) {
  return {
    name: 'fake',
    model: 'fake-1',
    address: 'vosotros',
    calls: [],
    async complete({ system, user }) {
      const lines = user.split('\n').filter((l) => /^\d+\. /.test(l)).map((l) => l.replace(/^\d+\. /, ''));
      this.calls.push({ lines, user });
      assert.ok(/Nueva Versión Internacional/.test(system)); // 默认 NVI（SPANISH_BIBLE）
      const items = behave(lines, this.calls.length, user);
      if (items instanceof Error) throw items;
      return JSON.stringify({ lines: items });
    },
  };
}
const echo = (lines) => lines.map((l) => ({ zh: l, es: `ES:${l.slice(0, 6)}` }));

test('讲章预译：经文一句一句单独翻（带前后句作参考）；讲员的话一组一组翻；出错重试；同样的句子不重翻', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-prep-'));
  const file = path.join(dir, 'manuscript-es.json');
  const m = load();
  const provider = fakePrepProvider((lines, n) => (n === 1 ? new Error('网络抖动') : echo(lines)));
  const prep = new ManuscriptPrep({ provider, file, log: { warn() {} }, sleep: async () => {}, retryDelaysMs: [1] });
  const progress = [];
  prep.on('progress', (st) => progress.push(st));
  const st = await prep.start(m, { sermonInfo: '题目：测试', concurrency: 1 });
  assert.strictEqual(st.running, false);
  assert.strictEqual(st.done, m.sentences.length);
  assert.ok(progress.length >= 2);
  for (const s of m.sentences) assert.strictEqual(prep.lines[s.key], `ES:${s.text.slice(0, 6)}`);
  // 经文那几句是单独翻的，请求里带着前后句作参考；单独翻、核对过的才算可以直接用
  const quotes = m.sentences.filter((s) => s.quote);
  for (const q of quotes) {
    const call = provider.calls.find((c) => c.lines.length === 1 && c.lines[0] === q.text);
    assert.ok(call, `单独翻：${q.text}`);
    assert.match(call.user, /Context (before|after) \(do not translate\)/);
    assert.ok(prep.solo.has(q.key));
  }
  assert.ok(provider.calls.some((c) => c.lines.length > 1), '讲员自己的话一组一组翻');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(saved.version, 2);
  assert.strictEqual(Object.keys(saved.lines).length, m.sentences.length);
  assert.strictEqual(saved.solo.length, quotes.length);
  // 再来一次：都翻过了，不再请求
  const calls = provider.calls.length;
  await prep.start(m);
  assert.strictEqual(provider.calls.length, calls);
  // 讲章改了一句：只翻新的那一句；旧的不用的译文清掉
  const m2 = new Manuscript();
  m2.setText(TEXT.replace('第一个电话要打给谁？', '你第一个打电话给谁？'));
  const prep2 = new ManuscriptPrep({ provider, file, log: { warn() {} }, sleep: async () => {} });
  await prep2.start(m2);
  assert.deepStrictEqual(provider.calls[provider.calls.length - 1].lines, ['你第一个打电话给谁？']);
  assert.ok(!Object.values(prep2.lines).includes('ES:第一个电话要'));
  // 第 1 版（4.4.0）存的译文可能错位：不用，重新翻
  fs.writeFileSync(file, JSON.stringify({ version: 1, lines: { [m.sentences[0].key]: 'viejo' } }));
  const prep3 = new ManuscriptPrep({ provider, file, log: { warn() {} } });
  assert.deepStrictEqual(prep3.lines, {});
  fs.rmSync(dir, { recursive: true, force: true });
});

test('讲章预译：一组里抄回来的中文对不上（错开了一句）就拆开一句一句重翻；经文译文太长就提醒再翻一次', async () => {
  const m = load();
  const provider = fakePrepProvider((lines, n, user) => {
    if (lines.length > 1) {
      // 模拟模型把一组错开了一句：第一句抄的是第二句的中文
      return lines.map((l, i) => ({ zh: lines[Math.min(i + 1, lines.length - 1)], es: `ES:${(lines[i + 1] || l).slice(0, 6)}` }));
    }
    const l = lines[0];
    // 经文：第一次把下一句也翻进来（太长），收到提醒后只翻这一句
    if (/必变成雪白/.test(l) && !/Translate only line 1 itself/.test(user)) return [{ zh: l, es: 'x'.repeat(400) }];
    return [{ zh: l, es: `ES:${l.slice(0, 6)}` }];
  });
  const prep = new ManuscriptPrep({ provider, file: null, log: { warn() {} }, sleep: async () => {} });
  const st = await prep.start(m, { concurrency: 1 });
  assert.strictEqual(st.done, m.sentences.length);
  for (const s of m.sentences) assert.strictEqual(prep.lines[s.key], `ES:${s.text.slice(0, 6)}`, s.text);
  const verse = m.sentences.find((s) => /必变成雪白/.test(s.text));
  assert.ok(prep.solo.has(verse.key));
  assert.ok(provider.calls.filter((c) => c.lines[0] === verse.text).length === 2, '太长：提醒以后又翻了一次');
});

test('讲章预译：翻译引擎不支持（DeepL）时不做，状态里说明', async () => {
  const prep = new ManuscriptPrep({ provider: { name: 'deepl', translate() {} }, file: null, log: { warn() {} } });
  const st = await prep.start(load());
  assert.strictEqual(st.available, false);
  assert.ok(st.error);
});

test('翻译提示词：讲章参考（有译文时附上）；没有讲章时没有这一节', () => {
  const ms = {
    heading: '主题一',
    following: true,
    quote: true,
    lines: [{ zh: '你们得救在乎归回安息', es: 'En descanso y en reposo seréis salvos', current: true }, { zh: '你们竟自不肯！' }],
  };
  const withMs = buildUserMessage({ text: '你们得救在乎归回安息', manuscript: ms });
  assert.ok(withMs.includes("pastor's prepared manuscript"));
  assert.ok(withMs.includes('reading or quoting'));
  assert.ok(withMs.includes('- 你们得救在乎归回安息\n  Spanish: En descanso y en reposo seréis salvos'));
  assert.ok(withMs.includes('- 你们竟自不肯！'));
  assert.ok(withMs.indexOf('manuscript') < withMs.indexOf('Segment to translate'));
  const free = buildUserMessage({ text: 'x', manuscript: { ...ms, following: false } });
  assert.ok(free.includes('speaking freely'));
  assert.ok(!buildUserMessage({ text: 'x' }).includes('manuscript'));
});

test('热词：讲章里的书名和强调的词也加进去', () => {
  const list = buildPhraseList({ glossary: null, clauses: ['你们得救在乎归回安息'], extra: ['死海古卷', '受苦的仆人', 'x'] });
  assert.ok(list.includes('死海古卷'));
  assert.ok(list.includes('受苦的仆人'));
  assert.ok(!list.includes('x'));
});

test('流水线：讲章模式下跟稿、把讲章参考交给翻译引擎、按讲章里的经文纠错', async () => {
  const glossary = Glossary.load({
    glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
    correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
  });
  const clock = new VirtualClock(0);
  const seen = [];
  const provider = {
    name: 'fake',
    translate(text, s, t, options) {
      seen.push({ text, ms: options.context.manuscript });
      return Promise.resolve(`ES ${text}`);
    },
  };
  const translator = new Translator({ primary: provider, clock });
  const pipeline = new Pipeline({ clock, glossary, translator, minGapMs: 0, catchUpGapMs: 0, manuscript: TEXT });
  const positions = [];
  pipeline.on('manuscript-pos', (p) => positions.push(p));
  const segments = [];
  pipeline.on('segment', (s) => segments.push(s));
  const say = (id, text) => pipeline.handleAsr({ sessionId: 's', utteranceId: id, text, final: true });
  say(1, '以赛亚当了六十多年的先知跨越了四个君王');
  say(2, '耶和华说你们来我们彼此辩论你们的醉虽像朱红必变成雪白');
  await clock.runUntil(5000);
  assert.ok(seen.length >= 2);
  assert.ok(seen.every((x) => x.ms && x.ms.lines.length));
  // 读经：按讲章里的经文改正
  const reading = segments.find((s) => s.zhRaw.includes('朱红'));
  assert.ok(reading.zh.includes('你们的罪虽像朱红'), reading.zh);
  assert.ok(reading.manuscript && reading.manuscript.following);
  assert.ok(positions.length >= 2);
  assert.ok(positions[positions.length - 1].text.includes('彼此辩论') || positions[positions.length - 1].text.includes('朱红'));
  // 清除讲章：不再给参考
  pipeline.setManuscript('');
  say(3, '我们再来看下一段经文好不好');
  await clock.runUntil(10000);
  assert.strictEqual(seen[seen.length - 1].ms, undefined);
});

test('流水线：这一段正好是讲章里完整的一句、又有预先翻好的译文：直接用，不等翻译引擎', async () => {
  const glossary = Glossary.load({
    glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
    correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
  });
  const m = load();
  const verse = m.sentences.find((s) => s.text === '你们的罪虽像朱红，必变成雪白；');
  assert.ok(verse);
  const clock = new VirtualClock(0);
  const calls = [];
  const provider = { name: 'fake', translate: (text) => (calls.push(text), Promise.resolve(`ES ${text}`)) };
  const translator = new Translator({ primary: provider, clock });
  const pipeline = new Pipeline({
    clock,
    glossary,
    translator,
    minGapMs: 0,
    catchUpGapMs: 0,
    manuscript: TEXT,
    manuscriptTranslations: { [verse.key]: 'si vuestros pecados fueren como la grana, como la nieve serán emblanquecidos;' },
    manuscriptSolo: [verse.key],
  });
  const captions = [];
  pipeline.on('caption', (c) => captions.push(c));
  pipeline.handleAsr({ sessionId: 's', utteranceId: 1, text: '你们的醉虽像朱红必变成雪白', final: true });
  pipeline.handleAsr({ sessionId: 's', utteranceId: 2, text: '这是一个非常清楚的应许', final: true });
  await clock.runUntil(3000);
  const direct = captions.find((c) => c.provider === 'manuscript');
  assert.ok(direct, '读经这一段直接用预先翻好的译文');
  assert.strictEqual(direct.es, 'si vuestros pecados fueren como la grana, como la nieve serán emblanquecidos;');
  assert.ok(!calls.some((t) => t.includes('朱红')), '这一段没有再交给翻译引擎');
  assert.ok(calls.some((t) => t.includes('应许')), '讲员自己的话照常翻译');
  // 只是一句的一部分：照常交给翻译引擎（带着讲章参考）
  m.setTranslations({ [verse.key]: 'X' }, [verse.key]);
  assert.strictEqual(m.exactTranslation('你们的罪虽像朱红必变成雪白'), 'X');
  // 几句一起翻的（没核对过）不直接用
  m.setTranslations({ [verse.key]: 'X' }, []);
  assert.strictEqual(m.exactTranslation('你们的罪虽像朱红必变成雪白'), '');
  m.setTranslations({ [verse.key]: 'X' }, [verse.key]);
  assert.strictEqual(m.exactTranslation('你们的罪虽像朱红'), '');
  assert.strictEqual(m.exactTranslation('我说你们的罪虽像朱红必变成雪白'), '');
});

test('繁体字讲章：提醒先转成简体', () => {
  assert.strictEqual(load().stats().traditional, false);
  const t = new Manuscript();
  t.setText('今天的主題叫做「來吧，讓我們講講理吧」，這是引用《以賽亞書》第一章第18節。我們來看這段經文，聖經說：你們來，我們彼此辯論。你們的罪雖像朱紅，必變成雪白。');
  assert.strictEqual(t.stats().traditional, true);
});

test('讲章预译：请求一直没有回应时超时跳过，不会一直卡住', async () => {
  const m = new Manuscript();
  m.setText('第一句话在这里说完。第二句话也在这里说完。');
  const provider = {
    name: 'hang',
    complete: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')))),
  };
  const prep = new ManuscriptPrep({ provider, file: null, log: { warn() {} }, sleep: async () => {}, retryDelaysMs: [], timeoutMs: 30 });
  const st = await prep.start(m);
  assert.strictEqual(st.running, false);
  assert.strictEqual(st.done, 0);
  assert.ok(st.failed > 0 && st.error);
});

test('讲章预译：额度用完（402）时马上停下来，不再一组一组地重试', async () => {
  const m = load();
  let calls = 0;
  const provider = {
    name: 'gemini',
    async complete() {
      calls++;
      throw new Error('Gemini 预付费额度用完了（402）：这个账号的所有 key 都停了');
    },
  };
  const prep = new ManuscriptPrep({ provider, file: null, log: { warn() {} }, sleep: async () => {}, retryDelaysMs: [1, 1] });
  const st = await prep.start(m, { concurrency: 3 });
  assert.ok(calls <= 3, `最多同时发出的那几个请求（实际 ${calls} 个）`);
  assert.strictEqual(st.running, false);
  assert.strictEqual(st.done, 0);
  assert.strictEqual(st.failed, m.sentences.length);
  assert.match(st.error, /402/);
});
