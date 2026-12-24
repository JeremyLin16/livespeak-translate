const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Glossary } = require('../lib/glossary');
const { PassageMatcher } = require('../lib/passage');

// 用真实讲道的人工校对稿（本来就是对的文字）检查纠错会不会"误改"：
// 以后往 data/corrections.txt、data/glossary.tsv 里加新规则后跑一下 npm test，就知道新规则会不会把正常的话改错
const REC = path.join(__dirname, '..', 'sim', 'recordings');

test('真实讲道的正确文字送进纠错：一个字都不应该被改', () => {
  const refFile = path.join(REC, 'ephesians19_reference.txt');
  if (!fs.existsSync(refFile)) return;
  const lines = fs
    .readFileSync(refFile, 'utf8')
    .split(/\r?\n/)
    .map((l) => /^\d+:\d+\s+(.+)$/.exec(l))
    .filter(Boolean)
    .map((m) => m[1]);
  const info = fs.readFileSync(path.join(REC, 'ephesians19_info.txt'), 'utf8');
  const glossary = Glossary.load({
    glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
    correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
  });
  glossary.setTodayText(info);
  const pm = new PassageMatcher();
  pm.setText(info);
  const wrong = [];
  for (const len of [10, 16, 24]) {
    for (const line of lines) {
      for (let k = 0; k < line.length; k += len) {
        const seg = line.slice(k, k + len);
        const out = pm.correct(glossary.correct(seg).text).text;
        if (out !== seg) wrong.push(`${seg} → ${out}`);
      }
    }
  }
  assert.deepStrictEqual(wrong, [], `误改了 ${wrong.length} 处：\n${wrong.slice(0, 20).join('\n')}`);
});
