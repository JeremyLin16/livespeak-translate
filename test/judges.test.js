/**
 * 4.13：讲士师记——控制端选"今天的经文"以后，人名地名从第一句起就认得准；正常的话不会被改掉。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { spanishBible, glossaryFiles } = require('../lib/spanishBible');
const { Glossary } = require('../lib/glossary');
const { loadBible, parseVerseSpec } = require('../lib/bible');
const { loadMishearing } = require('../lib/mishearing');
const { VirtualClock } = require('../lib/clock');
const { Pipeline } = require('../lib/pipeline');
const { Translator } = require('../lib/translator');
const { buildPhraseList } = require('../lib/azureSpeech');
const { makeTempDataDir } = require('../sim/tempData');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const quiet = { log() {}, warn() {} };
const bible = loadBible({ dataDir: DATA, sync: true, log: quiet });
const noBible = !(bible && bible.ready) && '缺少 data/bible-cuv.txt';

function setup(book = '', spec = '') {
  const clock = new VirtualClock(0);
  const glossary = Glossary.load(glossaryFiles(DATA, spanishBible({})));
  const sent = [];
  const primary = { name: 'llm', translate: (text, s, t, o) => { sent.push({ text, ...o }); return new Promise((r) => clock.setTimeout(() => r(`es:${text}`), 200)); } };
  const p = new Pipeline({ clock, glossary, translator: new Translator({ primary, clock }), bible, passage: { book, spec }, mishearing: loadMishearing({ dataDir: DATA, glossary, clock }) });
  return { clock, glossary, p, sent };
}

test('章节的写法：6、6-8、6:1-16、6:1-7:25、全角、"第六章1到16节"；写反了、看不懂的不算', () => {
  const r = (c1, v1, c2, v2) => ({ c1, v1, c2, v2 });
  assert.deepStrictEqual(parseVerseSpec('6'), r(6, 1, 6, 999));
  assert.deepStrictEqual(parseVerseSpec('6-8'), r(6, 1, 8, 999));
  assert.deepStrictEqual(parseVerseSpec('6:1-16'), r(6, 1, 6, 16));
  assert.deepStrictEqual(parseVerseSpec(' ６：１－１６ '), r(6, 1, 6, 16));
  assert.deepStrictEqual(parseVerseSpec('6:1-7:25'), r(6, 1, 7, 25));
  assert.deepStrictEqual(parseVerseSpec('6:11'), r(6, 11, 6, 11));
  assert.deepStrictEqual(parseVerseSpec('第六章1到16节'), r(6, 1, 6, 16));
  assert.deepStrictEqual(parseVerseSpec('第十六章'), r(16, 1, 16, 999));
  for (const bad of ['', '六到', 'abc', '8-6', '6:16-1', '0']) assert.strictEqual(parseVerseSpec(bad), null, bad);
});

test('找经文：士师记有 21 章；超出的章节找不到；没有这卷书也找不到', { skip: noBible }, () => {
  const label = (book, spec) => {
    const r = bible.findPassage(book, spec);
    return r && bible.describe(bible.verseRange(r[0])[0], bible.verseRange(r[1])[1]).zh;
  };
  assert.strictEqual(label('士师记', '6:1-16'), '士师记 6:1-16');
  assert.strictEqual(label('士师记', '22'), null);
  assert.strictEqual(label('士师书', '6'), null);
  assert.ok(bible.findPassage('士师记'), '不写章节：整卷书');
});

// 常见的认错 → 应该改成
const FIX = [
  ['我们今天开始看事实记第一章', '我们今天开始看士师记第一章'], ['我们今天开始看四世纪第六章', '我们今天开始看士师记第六章'], ['打开圣经逝世记第二章', '打开圣经士师记第二章'],
  ['神就为他们兴起事实', '神就为他们兴起士师'], ['神兴起了一位史诗来拯救他们', '神兴起了一位士师来拯救他们'], ['他作以色列的事实四十年', '他作以色列的士师四十年'], ['在事实时代没有王', '在士师时代没有王'],
  ['神呼召机电的时候', '神呼召基甸的时候'], ['鸡店他很害怕', '基甸他很害怕'], ['几点对神说求你给我一个证据', '基甸对神说求你给我一个证据'], ['几点带着三百人', '基甸带着三百人'],
  ['米店人就来攻打他们', '米甸人就来攻打他们'], ['餐孙的头发', '参孙的头发'], ['三孙和大丽拉', '参孙和大利拉'], ['迪波拉是一位女先知', '底波拉是一位女先知'],
  ['以户是左手便利的', '以笏是左手便利的'], ['压抑拿了帐棚的橛子', '雅亿拿了帐棚的橛子'], ['嘻嘻拉逃跑了', '西西拉逃跑了'],
  ['耶夫塔是一个大能的勇士', '耶弗他是一个大能的勇士'], ['亚门人来攻打以色列', '亚扪人来攻打以色列'], ['一基伦是摩押的王', '伊矶伦是摩押的王'],
  ['他们去拜巴黎', '他们去拜巴力'], ['拆毁巴黎的坛', '拆毁巴力的坛'], ['耶路巴黎就是基甸', '耶路巴力就是基甸'],
  ['事件人就立他作王', '示剑人就立他作王'], ['约谈讲了荆棘的寓言', '约坦讲了荆棘的寓言'], ['亚比米乐杀了七十个弟兄', '亚比米勒杀了七十个弟兄'],
  ['归神作拿西尔人', '归神作拿细耳人'], ['弥迦请了一个利未人作祭司', '米迦请了一个利未人作祭司'], ['那时以色列中没有王个人任意而行', '那时以色列中没有王各人任意而行'],
  ['驴塞骨打死一千人', '驴腮骨打死一千人'], ['马诺亚的妻子不生育', '玛挪亚的妻子不生育'], ['山家用赶牛的棍子', '珊迦用赶牛的棍子'], ['亚斯塔录', '亚斯她录'],
];
// 长得像、但本来就是对的：一个字都不能动
const KEEP = [
  '这是实际的问题', '这个事实我们要承认', '这是事实', '他逝世了', '我们几点开始聚会', '下午几点对大家方便', '学机电工程的弟兄', '机电系的学生', '去巴黎旅行', '上个礼拜巴黎下雨了',
  '我们住在巴黎的教会', '这个事件人人都知道', '发生了这个事件', '压抑自己的情绪', '三家教会一起', '以后我们要祷告', '一户人家', '他约谈了几个人', '他们切开了', '先知弥迦说', '弥迦书五章二节',
  '我们要拿西瓜', '参加孙子的婚礼', '世界大事实在太多', '这个世纪以来', '二十四世纪', '四世纪的教会历史', '大力拉他一把', '他的切身经历', '个人任意花钱', '绝子绝孙', '我们试试记一下',
  '史诗般的电影', '实施计划', '这几点很重要', '有几点那个时候没有讲', '我们下午几点听了这个消息', '你们几点打麦子', '那些事实上不对', '奉主耶稣的名祷告，阿们', '每天时时记得', '她有三个孙子', '达利的画', '大力推广',
];

test('选了士师记：典型的认错从第一句起就改对；正常的话一个字都不动', { skip: noBible }, () => {
  for (const spec of ['', '6']) {
    const { p } = setup('士师记', spec);
    for (const [bad, good] of FIX) assert.strictEqual(p.correct(bad).text, good);
    for (const s of KEEP) assert.strictEqual(p.correct(s).text, s);
  }
});

test('没有选经文：正常的话也不动（别的书卷的讲道不受士师记这些词的影响）', { skip: noBible }, () => {
  const { p } = setup();
  for (const s of KEEP) assert.strictEqual(p.correct(s).text, s);
  assert.strictEqual(p.infoText, '');
});

test('选的经文告诉翻译引擎；改成别的、清掉以后跟着变；写错的章节当作只选了书卷', { skip: noBible }, async () => {
  const { p, sent, clock } = setup('士师记', '6:1-16');
  assert.strictEqual(p.today.ref.zh, '士师记 6:1-16');
  p.handleAsr({ sessionId: 's', utteranceId: 1, text: '神呼召机电的时候他很害怕。', final: true });
  await clock.runUntil(3000);
  assert.match(sent[0].text, /基甸/);
  assert.strictEqual(sent[0].context.sermonInfo, '今天的经文：士师记 6:1-16（Jueces 6:1-16）');
  assert.ok(p.focusClauses().includes('耶和华就把他们交在米甸人手里七年'), '这一段的短句当热词');
  p.setSermonInfo('讲员：王牧师');
  assert.strictEqual(p.infoText, '今天的经文：士师记 6:1-16（Jueces 6:1-16）\n讲员：王牧师');
  p.setPassage('士师记', '30');
  assert.strictEqual(p.today.ref, null);
  assert.strictEqual(p.correct('神呼召机电的时候').text, '神呼召基甸的时候', '章节写错了，书卷还是有用');
  p.setPassage();
  assert.strictEqual(p.infoText, '讲员：王牧师');
  assert.deepStrictEqual(p.focusClauses(), []);
});

test('讲员引经文时用自己的说法（"为什么"，和合本是"何至"）：不改成经文的字', { skip: noBible }, () => {
  const { p } = setup('士师记', '6:1-16');
  const r = p.correct('他说主啊耶和华若与我们同在我们为什么遭遇这一切的事呢');
  assert.strictEqual(r.text, '他说主啊耶和华若与我们同在我们为什么遭遇这一切的事呢');
  assert.strictEqual(r.bible.zh, '士师记 6:13');
});

test('圣经里一模一样的话有好几处：算是在念今天选的那一段', { skip: noBible }, () => {
  const ref = (book, spec) => setup(book, spec).p.correct('以色列人又行耶和华眼中看为恶的事').bible.zh;
  assert.strictEqual(ref('士师记', '6:1-16'), '士师记 6:1');
  assert.strictEqual(ref('士师记', '10'), '士师记 10:6');
  assert.strictEqual(ref('士师记', '13'), '士师记 13:1');
});

test('识别热词：选了士师记才加它的专用词；总数不超过 1500；平常用的词不会被挤掉', { skip: noBible }, () => {
  const { glossary } = setup();
  const plain = buildPhraseList({ glossary });
  const judges = buildPhraseList({ glossary, books: ['士师记'] });
  assert.ok(judges.length <= 1500 && plain.length <= 1500);
  for (const w of ['驴腮骨', '赶牛的棍子', '夏罗设']) assert.ok(judges.includes(w) && !plain.includes(w), w);
  for (const w of ['基甸', '参孙', '士师记', '耶和华', '以弗所书', '马利亚']) assert.ok(judges.includes(w) && plain.includes(w), w);
});

/** 起一个真的服务器（模拟翻译，不联网）：控制端选经文 → 状态里有 → 存起来 → 重新启动还在 */
test('服务器：控制端选的经文存起来，重新启动以后还在；状态里告诉控制端找到了哪一段', { skip: noBible, timeout: 60000 }, async () => {
  const data = makeTempDataDir();
  const logs = fs.mkdtempSync(path.join(os.tmpdir(), 'judges-log-'));
  const port = 3700 + Math.floor(Math.random() * 200);
  const env = { ...process.env, PORT: String(port), DATA_DIR: data, LOG_DIR: logs, TRANSLATION_PROVIDER: 'mock', TRANSLATION_FALLBACK: 'none', PUNCTUATION: 'off', AZURE_SPEECH_KEY: '', SPANISH_BIBLE: '' };
  const status = () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/status' }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve(JSON.parse(b))); }).on('error', reject);
  });
  const start = async () => {
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env });
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try { if ((await status()).bible === 'ready') return child; } catch { /* 还没起来 */ }
    }
    throw new Error('服务器没有起来');
  };
  const stop = (child) => new Promise((r) => { child.on('exit', r); child.kill('SIGINT'); setTimeout(() => child.kill('SIGKILL'), 4000).unref(); });
  let child = await start();
  try {
    const st0 = await status();
    assert.strictEqual(st0.passage.book, '');
    assert.strictEqual(st0.spanishBible, 'NVI');
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'register', role: 'capture', sessionId: 'j1' }));
    const send = async (spec, book = '士师记') => { ws.send(JSON.stringify({ type: 'sermon-passage', book, spec })); await new Promise((r) => setTimeout(r, 250)); return (await status()).passage; };
    assert.deepStrictEqual({ ...(await send('99')) }, { book: '士师记', spec: '99', ageDays: 0, found: '' });
    assert.strictEqual((await send('6-7')).found, '士师记 6:1-7:25');
    ws.close();
    await stop(child);
    child = await start();
    assert.strictEqual((await status()).passage.found, '士师记 6:1-7:25');
  } finally {
    await stop(child);
    fs.rmSync(data, { recursive: true, force: true });
    fs.rmSync(logs, { recursive: true, force: true });
  }
});
