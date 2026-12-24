/**
 * 4.13：会众用哪一本西语圣经（SPANISH_BIBLE），和自己教会的词（data/my-*）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spanishBible, glossaryFiles } = require('../lib/spanishBible');
const { Glossary, parseGlossaryTsv } = require('../lib/glossary');
const { loadMishearing } = require('../lib/mishearing');
const { VirtualClock } = require('../lib/clock');
const { buildSystemPrompt, buildUserMessage } = require('../translationProviders/prompt');

const DATA = path.join(__dirname, '..', 'data');
const NVI = spanishBible({});
const RVR = spanishBible({ SPANISH_BIBLE: 'RVR1960' });
const es = (g, zh) => (g.findTerms(zh).find((t) => t.zh === zh) || {}).es;

test('SPANISH_BIBLE：不写就是 NVI；RVR1960 的几种写法都认得；别的译本照它的名字告诉翻译引擎', () => {
  assert.strictEqual(NVI.id, 'NVI');
  for (const v of ['nvi', 'NVI', 'Nueva Versión Internacional']) assert.strictEqual(spanishBible({ SPANISH_BIBLE: v }).id, 'NVI', v);
  for (const v of ['RVR1960', 'rvr60', 'RV60', 'Reina-Valera 1960', 'reina valera']) assert.strictEqual(spanishBible({ SPANISH_BIBLE: v }).id, 'RVR1960', v);
  const ntv = spanishBible({ SPANISH_BIBLE: 'NTV' });
  assert.match(buildSystemPrompt({ bible: ntv }), /NTV/);
  assert.ok(!/Reina-Valera|Nueva Versión Internacional/.test(buildSystemPrompt({ bible: ntv })));
});

test('术语表：NVI 和 RVR1960 各说各的，选项和词数一样；盖过去的每个词在 glossary.tsv 里都有', () => {
  const a = Glossary.load(glossaryFiles(DATA, NVI));
  const b = Glossary.load(glossaryFiles(DATA, RVR));
  assert.strictEqual(a.entries.length, b.entries.length);
  assert.deepStrictEqual([es(a, '耶和华'), es(b, '耶和华')], ['Señor', 'Jehová']);
  assert.deepStrictEqual([es(a, '安息日'), es(b, '安息日')], ['sábado', 'día de reposo']);
  assert.deepStrictEqual([es(a, '万军之耶和华'), es(b, '万军之耶和华')], ['Señor de los Ejércitos', 'Jehová de los ejércitos']);
  assert.strictEqual(es(a, '基甸'), es(b, '基甸'));
  const zh = new Set(a.entries.map((e) => e.zh));
  const over = parseGlossaryTsv(fs.readFileSync(path.join(DATA, 'glossary-rvr1960.tsv'), 'utf8'));
  assert.ok(over.length > 200);
  assert.deepStrictEqual(over.filter((e) => !zh.has(e.zh)).map((e) => e.zh), []);
});

test('经文的短句：表里只写是哪一节，不写经文；提示词让翻译引擎用会众那一本的说法', () => {
  const g = Glossary.load(glossaryFiles(DATA, NVI));
  const verses = g.entries.filter((e) => e.flags.has('verse'));
  assert.ok(verses.length >= 20, `${verses.length} 句`);
  for (const e of verses) assert.match(e.es, /^(?:[1-3] )?[A-ZÁÉÍÓÚ][a-záéíóúñ]+ \d+:\d+(?:-\d+)?(?:[,;] .*)?$/, `${e.zh} → ${e.es}`);
  assert.ok(g.deeplEntries().every(([zh]) => !verses.some((e) => e.zh === zh)), 'DeepL 术语表里不能有章节号');
  const v = verses.find((e) => e.zh === '各人任意而行');
  const hint = { zh: v.zh, es: v.es, verse: true };
  const msg = buildUserMessage({ text: '那时以色列中没有王，各人任意而行', hints: [hint], version: NVI });
  assert.match(msg, /各人任意而行/);
  assert.match(msg, /Jueces 21:25/);
  assert.match(msg, /NVI wording/);
  assert.ok(!/各人任意而行 = /.test(msg), '不能当成"中文=西语"的术语');
  assert.match(buildUserMessage({ text: '各人任意而行', hints: [hint], version: RVR }), /Reina-Valera 1960 wording/);
});

test('自己教会的词（my-terms、my-corrections、my-mishearings）：有就读，同一个词以它为准；没有也照常', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'church-'));
  fs.writeFileSync(path.join(dir, 'glossary.tsv'), '王牧师\tpastor Wang\n团契\tgrupo\n耶和华\tSeñor\n');
  fs.writeFileSync(path.join(dir, 'corrections.txt'), '也和华 => 耶和华\n');
  fs.writeFileSync(path.join(dir, 'mishearings.txt'), '');
  const plain = Glossary.load(glossaryFiles(dir, NVI));
  assert.strictEqual(es(plain, '团契'), 'grupo');
  assert.strictEqual(plain.correct('也和华是我的牧者').text, '耶和华是我的牧者');

  fs.writeFileSync(path.join(dir, 'my-terms.tsv'), '# 说明\n团契\tcomunidad\n晨星\tLucero\tnodeepl\n');
  fs.writeFileSync(path.join(dir, 'my-corrections.txt'), '来到陈星 => 来到晨星\n');
  fs.writeFileSync(path.join(dir, 'my-mishearings.txt'), '陈心 ~ 晨星   @ 团契\n');
  const g = Glossary.load(glossaryFiles(dir, NVI));
  assert.strictEqual(es(g, '团契'), 'comunidad');
  assert.strictEqual(es(g, '晨星'), 'Lucero');
  assert.strictEqual(es(g, '王牧师'), 'pastor Wang');
  assert.strictEqual(g.correct('第一次来到陈星的人有吗').text, '第一次来到晨星的人有吗');
  assert.strictEqual(g.correct('也和华是我的牧者').text, '耶和华是我的牧者');
  const m = loadMishearing({ dataDir: dir, glossary: g, clock: new VirtualClock(0) });
  const s = m.suggest('我们陈心团契');
  assert.ok(JSON.stringify(s).includes('晨星'), JSON.stringify(s));
  fs.rmSync(dir, { recursive: true, force: true });
});
