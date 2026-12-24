const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Learner, createWordCheck, diffBlocks, wordPairs, readLearned, mergeLearned, learnFromLogs, learnedPhrases, readLearnedPairs, usablePairs } = require('../lib/learn');
const { BibleIndex } = require('../lib/bible');
const { buildPhraseList } = require('../lib/azureSpeech');
const { tidyCaption, dedupeCaption } = require('../lib/textUtils');

const MINI = `#book\t23\t以赛亚书\tIsaías
23\t1\t27\t锡安必因公平得蒙救赎；其中归正的人必因公义得蒙救赎。回转的人，回转归向耶和华。
23\t9\t1\t但那受过痛苦的必不再见幽暗。从前神使西布伦地和拿弗他利地被藐视，末后却使这沿海的路，约旦河外，外邦人的加利利地，得着荣耀。
23\t9\t7\t他的政权与平安必加增无穷。他必在大卫的宝座上治理他的国，以公平公义使国坚定稳固，从今直到永远。大卫的子孙，大卫的家，大卫的后裔。
23\t60\t3\t万国要来就你的光；列王要来就你发现的光辉。外邦的财物也必归你。外邦人必建造你的城墙。回转吧，回转吧。
`;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'learn-'));
  fs.writeFileSync(path.join(dir, 'bible-cuv.txt'), MINI);
  const bible = new BibleIndex({ file: path.join(dir, 'bible-cuv.txt'), log: { log() {}, warn() {} } }).loadSync();
  const glossary = { entries: [{ zh: '大卫', es: 'David' }], corrections: [] };
  return { dir, bible, glossary };
}

test('逐字差异：连续的不同合成一块', () => {
  assert.deepStrictEqual(diffBlocks('一个人真实的一个伪转', '一个人真实的一个回转').map((b) => [b.from, b.to]), [['伪', '回']]);
  assert.deepStrictEqual(diffBlocks('他说啊人们来敬拜各位', '他说啊人们来敬拜').map((b) => [b.from, b.to]), [['各位', '']]);
});

test('学习：翻译引擎改对的字（带上旁边的字凑成词），只学圣经/术语表里靠得住的；语气词、他/祂不学', () => {
  const { bible, glossary } = setup();
  const L = new Learner({ bible, glossary });
  L.add('神说他在意的是一个人真实的一个伪转', '神说他在意的是一个人真实的一个回转', 'ex1');
  L.add('是靠近外方的地方', '是靠近外邦的地方', 'ex2');
  L.add('他是大魏的后裔哈', '他是大卫的后裔哈', 'ex3');
  L.add('我们一起来听听他讲的话', '我们一起来听听祂讲的话');
  L.add('知道说其实啊我们的罪啊是鲜红', '知道说其实我们的罪是鲜红的');
  L.add('我们需要被洁净才能白如羊毛', '我们需要被洗净才能白如羊毛'); // "洗净"不在这本小圣经里：不学
  const { phrases, rules } = L.result();
  assert.deepStrictEqual(phrases.map((p) => p.word).sort(), ['外邦', '回转', '大卫'].sort());
  assert.deepStrictEqual(rules.map((r) => `${r.from}=>${r.to}`).sort(), ['伪转=>回转', '外方=>外邦', '大魏=>大卫'].sort());
});

test('学到的热词：合并进 data/learned-phrases.txt（次数累加），热词列表里会带上', () => {
  const { dir } = setup();
  const file = path.join(dir, 'learned-phrases.txt');
  assert.strictEqual(mergeLearned(file, [{ word: '回转', count: 2 }, { word: '外邦', count: 1 }], '2026-10-20'), 2);
  assert.strictEqual(mergeLearned(file, [{ word: '回转', count: 1 }], '2026-10-27'), 0);
  const m = readLearned(file);
  assert.deepStrictEqual(m.get('回转'), { count: 3, date: '2026-10-27' });
  assert.deepStrictEqual(learnedPhrases(file), ['回转', '外邦']);
  const list = buildPhraseList({ glossary: null, learned: learnedPhrases(file) });
  assert.ok(list.includes('回转') && list.includes('外邦'));
});

test('服务器启动时自动学还没学过的讲道记录，学过的不再重复学', () => {
  const { dir, bible, glossary } = setup();
  const logDir = path.join(dir, 'logs');
  fs.mkdirSync(logDir);
  const recs = [];
  for (let i = 0; i < 30; i++) recs.push({ id: i, zhRaw: '神说他在意的是一个人真实的一个伪转', zhFixed: '神说他在意的是一个人真实的一个伪转', zh: '神说他在意的是一个人真实的一个回转', es: 'x' });
  fs.writeFileSync(path.join(logDir, '2026-10-20_10-00-00_segments.jsonl'), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const r1 = learnFromLogs({ logDir, dataDir: dir, bible, glossary, log: { log() {} } });
  assert.strictEqual(r1.added, 1);
  assert.strictEqual(readLearned(path.join(dir, 'learned-phrases.txt')).get('回转').count, 30);
  assert.strictEqual(learnFromLogs({ logDir, dataDir: dir, bible, glossary, log: { log() {} } }), null);
});

test('译文整理：占位符去掉；讲章预译里讲员没念的经文出处去掉', () => {
  assert.strictEqual(tidyCaption('y os daréis cuenta de que, ¡guau!, ___'), 'y os daréis cuenta de que, ¡guau!,');
  assert.strictEqual(tidyCaption('vendrán a ser como blanca lana» (Isaías 1:18).', { dropReference: true }), 'vendrán a ser como blanca lana».');
  assert.strictEqual(tidyCaption('Leamos Isaías 1:18 (Isaías 1:18).', { dropReference: true }), 'Leamos Isaías 1:18.');
  assert.strictEqual(tidyCaption('vendrán a ser como blanca lana» (Isaías 1:18).'), 'vendrán a ser como blanca lana» (Isaías 1:18).');
});

test('和上一条字幕重复：整条重复的不上大屏，开头重复的几个词去掉，短句和单个词的重复保留', () => {
  assert.strictEqual(dedupeCaption('el versículo 2: «Consolad, consolad a mi pueblo, dice vuestro Dios»', 'Consolad, consolad a mi pueblo.').skip, true);
  assert.deepStrictEqual(
    (({ text, skip }) => ({ text, skip }))(dedupeCaption('te dirán:', 'te dirán: «Esto habla de Jesús».')),
    { text: '«Esto habla de Jesús».', skip: false },
  );
  assert.strictEqual(dedupeCaption('escuchadme,', 'escuchadme, hermanos, antes de 1948.').text, 'escuchadme, hermanos, antes de 1948.');
  assert.strictEqual(dedupeCaption('Amén.', 'Amén.').skip, false);
  assert.strictEqual(dedupeCaption('', 'Hola a todos.').text, 'Hola a todos.');
  // 开头多了一个"y / que / pero"：照样看得出重复（实测：模型把经文下一句提前翻进上一条）
  assert.strictEqual(
    dedupeCaption('los cuales, habiendo perdido toda sensibilidad, se entregaron a la lascivia para cometer', 'y se entregaron a la lascivia para cometer toda clase de impureza.').text,
    'toda clase de impureza.',
  );
  assert.strictEqual(dedupeCaption('despojaos del viejo hombre, que está viciado conforme a los deseos engañosos.', 'y que está viciado conforme a los deseos engañosos.').skip, true);
  assert.strictEqual(dedupeCaption('y vamos a orar', 'y vamos a cantar juntos ahora').text, 'y vamos a cantar juntos ahora');
});

test('自动学习：这次启动正在写的记录先不学；没上大屏的（翻译失败、重复）不学', () => {
  const { dir, bible, glossary } = setup();
  const logDir = path.join(dir, 'logs');
  fs.mkdirSync(logDir);
  const rec = { zhRaw: '神说他在意的是一个人真实的一个伪转', zhFixed: '神说他在意的是一个人真实的一个伪转', zh: '神说他在意的是一个人真实的一个回转', es: 'x' };
  const lines = (n, extra = {}) => `${Array.from({ length: n }, (_, i) => JSON.stringify({ id: i, ...rec, ...extra })).join('\n')}\n`;
  fs.writeFileSync(path.join(logDir, '2026-10-21_10-00-00_segments.jsonl'), lines(30, { status: 'failed', es: undefined }));
  fs.writeFileSync(path.join(logDir, '2026-10-22_10-00-00_segments.jsonl'), lines(30));
  const r = learnFromLogs({ logDir, dataDir: dir, bible, glossary, skip: ['2026-10-22_10-00-00_segments.jsonl'], log: { log() {} } });
  assert.deepStrictEqual(r.phrases, [], '翻译失败的记录不学');
  // 录音测试工具（sim/azure-asr.js）的记录：上了大屏的段是 status: 'ready'，要学
  const L = new Learner({ bible, glossary });
  L.addRecord({ ...rec, status: 'ready' });
  L.addRecord({ ...rec, status: 'duplicate' });
  assert.deepStrictEqual(L.result().phrases.map((p) => [p.word, p.count]), [['回转', 1]]);
  // 正在写的那份：下次启动再学
  const r2 = learnFromLogs({ logDir, dataDir: dir, bible, glossary, log: { log() {} } });
  assert.deepStrictEqual(r2.files, ['2026-10-22_10-00-00_segments.jsonl']);
  assert.strictEqual(r2.added, 1);
});

test('4.12 只学完整的词：半个词（"耶稣说"学成"稣说"、"神的殿就"学成"殿就"）不学；读音完全不同的（按意思猜的）不学', () => {
  const { bible, glossary } = setup();
  const check = createWordCheck({ bible, glossary });
  assert.ok(check.isTerm('大卫') && check.isWord('外邦') && check.isWord('回转'));
  assert.ok(!check.isWord('从前神') && !check.isWord('的人') && !check.isWord('在大') && !check.isWord('卫'), '虚词开头 / 结尾、一个字的不算');
  assert.deepStrictEqual(wordPairs('他是大魏的后裔', '他是大卫的后裔', check).map((r) => `${r.from}→${r.to}`), ['大魏→大卫']);
  assert.deepStrictEqual(wordPairs('那我们一起来', '那么我们一起来吧', check), [], '只是加了几个字');
  assert.deepStrictEqual(wordPairs('他是大卫的后裔', '他是大卫的后裔', check), []);
  const L = new Learner({ bible, glossary });
  L.add('遗憾的后裔', '大卫的后裔'); // 读音不像：是翻译引擎按上下文猜的
  assert.deepStrictEqual(L.result().rules, []);
});

test('4.12 学到的"可能听错的词"写进 learned-mishearings.txt；日常用词不算；以前按"字"学的热词备份后重新学', () => {
  const { dir, bible, glossary } = setup();
  const logDir = path.join(dir, 'logs');
  fs.mkdirSync(logDir);
  fs.writeFileSync(path.join(dir, 'learned-phrases.txt'), '# 旧的\n军都\t3\t2026-11-15\n回转\t2\t2026-11-15\n');
  const rec = (a, b) => ({ zhRaw: a, zhFixed: a, zh: b, es: 'x', provider: 'gemini' });
  const recs = [];
  for (let i = 0; i < 12; i++) recs.push(rec('神说他在意的是一个人真实的一个伪转', '神说他在意的是一个人真实的一个回转'), rec('是靠近外方的地方', '是靠近外邦的地方'));
  fs.writeFileSync(path.join(logDir, '2026-12-20_14-13-50_segments.jsonl'), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const messages = [];
  const r = learnFromLogs({ logDir, dataDir: dir, bible, glossary, common: new Set(['外方']), log: { log: (m) => messages.push(m) } });
  assert.strictEqual(r.addedPairs, 1);
  const pairs = [...readLearnedPairs(path.join(dir, 'learned-mishearings.txt')).values()];
  assert.deepStrictEqual(pairs.map((p) => [p.from, p.to, p.count]), [['伪转', '回转', 12]]);
  // 学到的热词：旧的那份（里面有"军都"这种半个词）换掉了，留了备份
  assert.deepStrictEqual(learnedPhrases(path.join(dir, 'learned-phrases.txt')).sort(), ['回转', '外邦'].sort());
  assert.match(fs.readFileSync(path.join(dir, '.cache', 'learned-phrases-4.11.txt'), 'utf8'), /军都/);
  assert.match(messages.join(), /1 个"可能听错的词"/);
  // 没有新记录：什么都不做，也不再换一次
  assert.strictEqual(learnFromLogs({ logDir, dataDir: dir, bible, glossary, log: { log() {} } }), null);
  assert.deepStrictEqual(usablePairs([{ from: '伪转', to: '回转', sim: 0.9 }, { from: '伪', to: '回', sim: 0.9 }, { from: '遗憾', to: '救主', sim: 0.1 }]).length, 1);
});
