const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { decodeText } = require('../lib/readText');
const { loadEnv } = require('../lib/loadEnv');
const { Glossary, parseGlossaryTsv } = require('../lib/glossary');
const { readMishearingTable } = require('../lib/mishearing');

const TEXT = '王牧师\tpastor Wang\r\n青田\tQingtian';
const utf16 = (s, be) => {
  const b = Buffer.from(`\ufeff${s}`, 'utf16le');
  return be ? b.swap16() : b;
};
// "王牧师\tpastor" 的 GBK 编码
const GBK = Buffer.concat([Buffer.from([0xcd, 0xf5, 0xc4, 0xc1, 0xca, 0xa6]), Buffer.from('\tpastor Wang')]);

test('4.14 词表用记事本、Excel 存成别的编码也读得出来（UTF-8 带 BOM、UTF-16、GBK）', () => {
  assert.strictEqual(decodeText(Buffer.from(TEXT)), TEXT);
  assert.strictEqual(decodeText(Buffer.from(`\ufeff${TEXT}`)), TEXT);
  assert.strictEqual(decodeText(utf16(TEXT)), TEXT);
  assert.strictEqual(decodeText(utf16(TEXT, true)), TEXT);
  assert.strictEqual(decodeText(GBK), '王牧师\tpastor Wang');
});

test('4.14 自己加的词没有用 Tab 隔开也认；真的看不懂的行会说是哪一行（以前悄悄不起作用）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-terms-'));
  const f = (name, text) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, text);
    return p;
  };
  const files = {
    glossaryPath: f('glossary.tsv', '耶稣\tJesús\n只有中文\n'),
    myTermsPath: f('my-terms.tsv', '# 说明\n王牧师\tpastor Wang\n青田 Qingtian\n团契=la comunidad joven\n小组 => grupo pequeño\nQingtian 青田\n林长老\n'),
    correctionsPath: f('corrections.txt', ''),
    myCorrectionsPath: f('my-corrections.txt', '往牧师 => 王牧师\n林掌老 林长老\nre:(王 => x\n'),
  };
  const g = Glossary.load(files);
  const es = Object.fromEntries(g.entries.map((e) => [e.zh, e.es]));
  assert.deepStrictEqual(es, { 耶稣: 'Jesús', 王牧师: 'pastor Wang', 青田: 'Qingtian', 团契: 'la comunidad joven', 小组: 'grupo pequeño' });
  assert.deepStrictEqual(g.problems.map((p) => `${p.file}:${p.line}`), ['my-terms.tsv:6', 'my-terms.tsv:7', 'my-corrections.txt:2', 'my-corrections.txt:3']);
  // 程序自带的词表照旧：只认 Tab
  assert.deepStrictEqual(parseGlossaryTsv('青田 Qingtian').length, 0);
  // 改好以后重新读取：不再报
  fs.writeFileSync(files.myTermsPath, '林长老\tel anciano Lin\n');
  fs.writeFileSync(files.myCorrectionsPath, '');
  g.reload(files);
  assert.deepStrictEqual(g.problems, []);
  f('my-mishearings.txt', '写了 ~ 喜乐\n写了 喜乐\n');
  const problems = [];
  assert.strictEqual(readMishearingTable(dir, problems).length, 1);
  assert.deepStrictEqual(problems.map((p) => p.line), [2]);
});

test('4.14 .env：存成 .env.txt 或者 UTF-16 也认；已经设置的环境变量优先', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-env-'));
  const log = { log() {} };
  assert.strictEqual(loadEnv(dir, { env: {}, log }), null);
  fs.writeFileSync(path.join(dir, '.env.txt'), utf16('GEMINI_API_KEY=abc\r\nPORT=3000'));
  const env = { PORT: '4000' };
  assert.strictEqual(path.basename(loadEnv(dir, { env, log })), '.env.txt');
  assert.deepStrictEqual(env, { PORT: '4000', GEMINI_API_KEY: 'abc' });
  fs.writeFileSync(path.join(dir, '.env'), 'GEMINI_API_KEY=real');
  const env2 = {};
  loadEnv(dir, { env: env2, log });
  assert.strictEqual(env2.GEMINI_API_KEY, 'real');
});
