#!/usr/bin/env node
/**
 * 讲道后"学习"识别错字：翻译引擎每段都会顺便把识别错的中文改对再翻译，这里把这些改动整理出来。
 *
 *   npm run learn                         学 logs/ 里所有的讲道记录（服务器每次启动时也会自动学还没学过的）
 *   node sim/learn.js logs/xxx_segments.jsonl sim/recordings/xxx_captions.jsonl
 *
 * 结果：
 *   ① 改对以后的词（回转、外邦、大卫…）合并进 data/learned-phrases.txt —— 识别时自动加进 Azure 热词
 *   ② "写出来的 → 改成的"（读音很像的）合并进 data/learned-mishearings.txt —— 以后再出现时提醒翻译引擎可能是听错了（4.12）
 *   ③ 可以考虑加进 data/corrections.txt 的"错写 => 正确写法"（列出来请人看一眼，不会自动加）
 *      结果同时存成 logs/learn_report.md
 */
const fs = require('fs');
const path = require('path');
const { Learner, mergeLearned, mergeLearnedPairs, usablePairs } = require('../lib/learn');
const { parseCommonWords } = require('../lib/mishearing');
const { loadBible } = require('../lib/bible');
const { Glossary } = require('../lib/glossary');
const { glossaryFiles } = require('../lib/spanishBible');

const ROOT = path.join(__dirname, '..');

function main() {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const dry = process.argv.includes('--dry');
  let files = args;
  if (!files.length) {
    const dir = path.join(ROOT, 'logs');
    files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('_segments.jsonl')).map((f) => path.join(dir, f)) : [];
  }
  if (!files.length) {
    console.log('logs/ 里还没有讲道记录。讲完一场以后再运行 npm run learn。');
    return;
  }
  console.log('载入和合本…');
  const bible = loadBible({ dataDir: path.join(ROOT, 'data'), sync: true, log: { log() {}, warn: console.warn } });
  const glossary = Glossary.load(glossaryFiles(path.join(ROOT, 'data')));
  const learner = new Learner({ bible, glossary });
  let n = 0;
  for (const f of files) {
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        learner.addRecord(JSON.parse(line));
        n++;
      } catch {
        /* 半行 */
      }
    }
  }
  const { phrases, rules } = learner.result();
  let common = new Set();
  try {
    common = parseCommonWords(fs.readFileSync(path.join(ROOT, 'data', 'common-words.txt'), 'utf8'));
  } catch {
    /* 没有这个文件也能学 */
  }
  const pairs = usablePairs(rules, common);
  const known = new Set(glossary.corrections.map((c) => `${c[0]}=>${c[1]}`));
  const fresh = rules.filter((r) => !known.has(`${r.from}=>${r.to}`));
  const L = ['# 识别错字学习', '', `看了 ${files.length} 个记录、${n} 段字幕。`, ''];
  L.push(`## 学到的热词（${phrases.length} 个，已经加进 data/learned-phrases.txt，下次识别时自动用）`, '');
  L.push(phrases.length ? phrases.map((p) => `${p.word}（${p.count} 次）`).join('、') : '（没有）', '');
  L.push(`## 可能听错的词（${pairs.length} 对，已经加进 data/learned-mishearings.txt，以后再出现左边的词时提醒翻译引擎）`, '');
  L.push(pairs.length ? pairs.map((r) => `${r.from}→${r.to}`).join('、') : '（没有）', '');
  L.push('## 可以考虑加进 data/corrections.txt 的纠错（请看一眼，对的话把下面这几行复制进去：会直接改，不只是提醒）', '');
  if (!fresh.length) L.push('（没有）');
  else {
    L.push('```');
    for (const r of fresh) L.push(`${r.from} => ${r.to}`);
    L.push('```', '');
    for (const r of fresh) L.push(`- ${r.from} → ${r.to}（${r.count} 次）例：${r.examples.join(' / ')}`);
  }
  L.push('', '注意：两种写法都是正常词语的（比如"店里/殿里"），不要直接加，要在行尾加上下文条件，比如 `店里面 => 殿里面 @ 献祭 圣殿 祭司`；拿不准的写进 data/mishearings.txt（只提醒，不直接改）。');
  const report = L.join('\n');
  console.log(`\n${report}`);
  if (!dry && phrases.length) {
    const added = mergeLearned(path.join(ROOT, 'data', 'learned-phrases.txt'), phrases);
    console.log(`\ndata/learned-phrases.txt：新增 ${added} 个词`);
  }
  if (!dry && pairs.length) {
    const added = mergeLearnedPairs(path.join(ROOT, 'data', 'learned-mishearings.txt'), pairs);
    console.log(`data/learned-mishearings.txt：新增 ${added} 对`);
  }
  try {
    fs.mkdirSync(path.join(ROOT, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'logs', 'learn_report.md'), `${report}\n`);
    console.log('报告：logs/learn_report.md');
  } catch {
    /* 只是报告 */
  }
}

main();
