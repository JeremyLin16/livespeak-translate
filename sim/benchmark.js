#!/usr/bin/env node
/**
 * 测试集：把所有讲道录音的识别记录一起重新跑一遍（断句 → 纠错，和现场完全一样；翻译用模拟的，不花钱），
 * 和人工校对的对照稿逐字比较。每改一处（术语表、纠错表、断句参数、程序），都在所有讲道上一起评估，
 * 只保留整体变好的改动——不会为了一场讲道把别的讲道改坏。
 *
 *   npm run benchmark                                跑 sim/recordings 里所有的讲道（没有的话用示范讲道）
 *   npm run benchmark -- --save sim/output/base.json  把这次的结果存起来
 *   npm run benchmark -- --baseline sim/output/base.json   和存起来的结果比较：每一项是变好还是变坏
 *   --data 另一个文件夹      用另一套术语表 / 纠错表（比较两套的差别）
 *   --terms-data 文件夹      数"术语正确率"时用这一套术语表（比较两个版本时用同一套，分母一样）
 *   --no-manuscript          假装没有讲章（和平常的结果比，看讲章模式帮了多少）
 *   --only eph16            只跑名字里有 eph16 的
 *   --asr 识别记录.jsonl --ref 对照稿.txt --info 讲道信息.txt --manuscript 讲章.txt   临时加一场
 *
 * 每一场看：
 *   - 错字率：识别原文 vs 程序纠错以后（对照稿逐字比较）
 *   - 圣经 / 属灵用语正确率（对照稿里出现的术语表词语，识别出来、纠错以后各写对了多少）；没认对的词列出来（下一步改什么就看这里）
 *   - 程序纠错：改对了几段、改错了几段（改错的列出来）
 *   - 断句：多少段、每段多长、识别出字以后等多久才切（中位 / 九成）
 *   - 认出在念经文的段数、讲章模式跟上讲章的比例
 * 报告：sim/output/benchmark.md
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { segmentRecording, readReference, readAsrRows, argValue } = require('./recording');
const { alignTexts, lev } = require('./align');
const { analyzeLatency, pctl } = require('./latency');

const ROOT = path.join(__dirname, '..');
const REC = path.join(ROOT, 'sim', 'recordings');
const OUT = path.join(ROOT, 'sim', 'output');
// 比较用的写法统一：只留汉字和字母数字；阿拉伯数字换成汉字；读音一样、意思也一样的写法不算错
// （他/她/它/祂、的/地/得、连接/连结、姊妹/姐妹）；"呃""嗯"不算字（4.12 起纠错时会去掉）
const DIG = '零一二三四五六七八九';
function num2zh(s) {
  const n = Number(s);
  if (s.length >= 4 || !Number.isFinite(n) || n >= 10000) return [...s].map((c) => DIG[Number(c)]).join('');
  if (n < 10) return DIG[n];
  let out = '';
  let rest = n;
  let zero = false;
  for (const [v, u] of [[1000, '千'], [100, '百'], [10, '十']]) {
    const d = Math.floor(rest / v);
    rest %= v;
    if (d) {
      if (zero) out += '零';
      zero = false;
      out += (v === 10 && d === 1 && !out ? '' : DIG[d]) + u;
    } else if (out) zero = true;
  }
  if (rest) out += (zero ? '零' : '') + DIG[rest];
  return out;
}
const strip = (s) =>
  String(s || '')
    .replace(/[0-9]+/g, num2zh)
    .replace(/[^\u3400-\u9fffA-Za-z]/g, '')
    .replace(/[她它祂牠]/g, '他')
    .replace(/[地得]/g, '的')
    .replace(/[呃嗯]/g, '')
    .replace(/连接/g, '连结')
    .replace(/姊妹/g, '姐妹')
    .toLowerCase();
const pct = (x) => (x == null || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(1)}%`);
const sec = (ms) => (ms == null || !Number.isFinite(ms) ? '—' : `${(ms / 1000).toFixed(2)}s`);

/**
 * 测试集：sim/recordings 里所有的 *_asr.jsonl（自己的记录，不随程序发布；从 logs/ 里复制过来就行）。
 * 同一个名字开头的文件会一起用上，例如 名字_azure_asr.jsonl 会找：
 *   名字_reference.txt   对照稿：讲员实际说的话，人工校对过（有它才算得出错字率）
 *   名字_info.txt        当天的讲道信息      名字_manuscript.txt   讲章
 * 一场都没有时，用示范讲道（sim/demoSermon.js）。
 */
function findCases() {
  const files = fs.existsSync(REC) ? fs.readdirSync(REC).filter((f) => f.endsWith('_asr.jsonl')).sort() : [];
  const list = files.map((f) => {
    const id = f.replace(/_asr\.jsonl$/, '');
    const names = [];
    for (let n = id; n; n = /[_-]/.test(n) ? n.replace(/[_-][^_-]*$/, '') : '') names.push(n);
    const beside = (suffix) => names.map((n) => path.join(REC, `${n}_${suffix}.txt`)).find((x) => fs.existsSync(x));
    return { id, title: id, asr: path.join(REC, f), ref: beside('reference'), info: beside('info'), manuscript: beside('manuscript') };
  });
  return list.length ? list : [demoCase()];
}

function demoCase() {
  const { LINES, PASSAGE, azureRows } = require('./demoSermon');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-case-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name, text) => { fs.writeFileSync(path.join(dir, name), text); return path.join(dir, name); };
  return {
    id: 'demo', title: '示范讲道（士师记 6 章）', passage: PASSAGE,
    asr: file('demo_asr.jsonl', `${azureRows().map((r) => JSON.stringify(r)).join('\n')}\n`),
    ref: file('demo_reference.txt', `${LINES.map((l) => l.zh).join('\n')}\n`),
  };
}

function resolveCases(args) {
  const extra = argValue(args, '--asr');
  const list = extra
    ? [{ id: path.basename(extra).replace(/_asr\.jsonl$/, ''), title: path.basename(extra), asr: path.resolve(extra), ref: argValue(args, '--ref') && path.resolve(argValue(args, '--ref')), info: argValue(args, '--info') && path.resolve(argValue(args, '--info')), manuscript: argValue(args, '--manuscript') && path.resolve(argValue(args, '--manuscript')) }]
    : findCases();
  const only = argValue(args, '--only');
  // --no-manuscript：假装没有讲章（看讲章模式到底帮了多少）
  const noMs = args.includes('--no-manuscript');
  return list
    .filter((c) => fs.existsSync(c.asr) && (!only || only.split(',').some((o) => c.id.includes(o))))
    .map((c) => (noMs ? { ...c, manuscript: undefined } : c));
}

/** 对照稿里每个术语表词语出现的地方，识别结果（对齐以后同一位置）写成了什么 */
function termCheck(glossary, refText, hypText, al) {
  const refToHyp = new Int32Array(refText.length).fill(-1);
  for (const [, h, r] of al.ops) if (h >= 0 && r >= 0) refToHyp[r] = h;
  const out = [];
  for (const t of glossary.findTerms(refText)) {
    if (t.start < al.refStart || t.end > al.refEnd) continue; // 识别结果没覆盖到的部分
    let lo = Infinity;
    let hi = -1;
    for (let r = t.start; r < t.end; r++) {
      const h = refToHyp[r];
      if (h >= 0) {
        lo = Math.min(lo, h);
        hi = Math.max(hi, h);
      }
    }
    const got = hi >= 0 ? hypText.slice(lo, hi + 1) : '';
    out.push({ term: t.zh, got, ok: got === t.zh, name: t.flags && t.flags.has('name') });
  }
  return out;
}

async function runCase(c, { dataDir, quiet, termGlossary = null }) {
  const t0 = Date.now();
  const { segments, glossary: own } = await segmentRecording({ file: c.asr, infoFile: c.info, manuscriptFile: c.manuscript, passage: c.passage, dataDir, log: quiet });
  // 数"术语写对了没有"用哪一套术语表（默认就是这次用的；比较两个版本时用同一套，分母才一样）
  const glossary = termGlossary || own;
  const rows = readAsrRows(c.asr);
  const r = { id: c.id, title: c.title, segments: segments.length, ms: 0 };
  // 断句：每段多长、等多久
  const lens = segments.map((s) => strip(s.zhRaw).length);
  r.medianChars = pctl(lens, 0.5);
  r.shortSegs = lens.filter((n) => n <= 3).length;
  r.reasons = {};
  for (const s of segments) r.reasons[s.reason] = (r.reasons[s.reason] || 0) + 1;
  // 重放用的是虚拟时钟（从第一条识别结果算起），识别记录的时间也换成从第一条算起
  const a = analyzeLatency({ captions: segments.map((s) => ({ ...s, shownAt: s.committedAt, es: 'x' })), asrRows: rows.map((x) => ({ ...x, t: x.t - rows[0].t })) });
  r.waitP50 = pctl(a.stage.segment, 0.5);
  r.waitP90 = pctl(a.stage.segment, 0.9);
  r.waitMax = a.stage.segment.length ? Math.max(...a.stage.segment) : null;
  // 经文、讲章
  r.bibleSegs = segments.filter((s) => s.bible).length;
  r.corrections = {};
  for (const s of segments) for (const ch of s.corrections || []) r.corrections[ch.kind] = (r.corrections[ch.kind] || 0) + 1;
  if (c.manuscript) r.following = segments.filter((s) => s.manuscript && s.manuscript.following).length / Math.max(1, segments.length);

  // 和对照稿比
  const refText = c.ref && fs.existsSync(c.ref) ? strip(readReference(c.ref)) : '';
  if (refText) {
    const rawParts = segments.map((s) => strip(s.zhRaw));
    const fixParts = segments.map((s) => strip(s.zhFixed || s.zh));
    const raw = rawParts.join('');
    const fixed = fixParts.join('');
    const aRaw = alignTexts(raw, refText);
    const aFix = alignTexts(fixed, refText);
    r.refChars = aRaw.N;
    r.hypOutside = aRaw.hypToRef.reduce((n, x) => n + (x < 0 ? 1 : 0), 0);
    r.cerRaw = aRaw.cer;
    r.cerFixed = aFix.cer;
    // 每一段：纠错以后离讲员原话是近了还是远了
    let off = 0;
    r.fixGood = 0;
    r.fixBad = 0;
    r.fixSame = 0;
    r.badExamples = [];
    for (let i = 0; i < segments.length; i++) {
      const p = rawParts[i];
      const f = fixParts[i];
      const s = segments[i];
      if (p !== f) {
        let lo = Infinity;
        let hi = -1;
        for (let k = off; k < off + p.length; k++) {
          const x = aRaw.hypToRef[k];
          if (x >= 0) {
            lo = Math.min(lo, x);
            hi = Math.max(hi, x);
          }
        }
        if (hi < 0) {
          // 这一段在对照稿范围以外（讲道前后多录的部分），不评
          off += p.length;
          continue;
        }
        const refSeg = refText.slice(Math.max(0, lo - 1), hi + 2);
        const d0 = lev(p, refSeg);
        const d1 = lev(f, refSeg);
        if (d1 < d0) r.fixGood++;
        else if (d1 > d0) {
          r.fixBad++;
          if (r.badExamples.length < 12) r.badExamples.push({ raw: p, fixed: f, ref: refSeg, kinds: [...new Set((s.corrections || []).map((x) => x.kind))].join('+') });
        } else r.fixSame++;
      }
      off += p.length;
    }
    // 术语
    const tRaw = termCheck(glossary, refText, raw, aRaw);
    const tFix = termCheck(glossary, refText, fixed, aFix);
    r.terms = tRaw.length;
    r.termsRaw = tRaw.filter((x) => x.ok).length;
    r.termsFixed = tFix.filter((x) => x.ok).length;
    r.namesTotal = tFix.filter((x) => x.name).length;
    r.namesFixed = tFix.filter((x) => x.name && x.ok).length;
    const miss = new Map();
    for (const x of tFix) {
      if (x.ok) continue;
      const m = miss.get(x.term) || { term: x.term, n: 0, got: new Map() };
      m.n++;
      m.got.set(x.got || '（没识别出来）', (m.got.get(x.got || '（没识别出来）') || 0) + 1);
      miss.set(x.term, m);
    }
    r.missed = [...miss.values()]
      .sort((x, y) => y.n - x.n)
      .slice(0, 25)
      .map((m) => ({ term: m.term, n: m.n, got: [...m.got].sort((p, q) => q[1] - p[1]).map(([g, n]) => (n > 1 ? `${g}×${n}` : g)).join('、') }));
  }
  r.ms = Date.now() - t0;
  return r;
}

function fmtReport(results, { baseline = null, label = '' } = {}) {
  const base = new Map((baseline || []).map((x) => [x.id, x]));
  const L = [];
  L.push('# 测试集结果', '');
  L.push(`${new Date().toLocaleString('zh-CN', { hour12: false })}${label ? `，${label}` : ''}。断句、纠错和现场完全一样（翻译用模拟的）。${baseline ? '括号里是和上一次（baseline）比的变化：↑ 变好、↓ 变坏。' : ''}`, '');
  const delta = (cur, old, betterLower, f) => {
    if (old == null || cur == null) return '';
    const d = cur - old;
    if (Math.abs(d) < 1e-9) return '（=）';
    const good = betterLower ? d < 0 : d > 0;
    return `（${good ? '↑' : '↓'}${f(Math.abs(d))}）`;
  };
  const pp = (x) => `${(x * 100).toFixed(1)}`;
  L.push('| 讲道 | 错字率：识别 → 纠错后 | 术语正确率：识别 → 纠错后 | 纠错改对 / 改错 | 段数 · 每段字数 | 断句等待 中位 / 九成 | 认出经文 | 跟上讲章 |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    const b = base.get(r.id) || {};
    const cer = r.cerRaw != null ? `${pct(r.cerRaw)} → **${pct(r.cerFixed)}**${delta(r.cerFixed, b.cerFixed, true, pp)}` : '—（没有对照稿）';
    const terms = r.terms ? `${pct(r.termsRaw / r.terms)} → **${pct(r.termsFixed / r.terms)}**（${r.termsFixed}/${r.terms}）${delta(r.termsFixed / r.terms, b.terms ? b.termsFixed / b.terms : null, false, pp)}` : '—';
    const fix = r.fixGood != null ? `${r.fixGood} / ${r.fixBad}${b.fixBad != null && b.fixBad !== r.fixBad ? `（改错${r.fixBad < b.fixBad ? '少' : '多'}了 ${Math.abs(r.fixBad - b.fixBad)}）` : ''}` : '—';
    const segs = `${r.segments} · ${r.medianChars}`;
    const wait = `${sec(r.waitP50)} / ${sec(r.waitP90)}${delta(r.waitP90, b.waitP90, true, (x) => `${(x / 1000).toFixed(2)}s`)}`;
    L.push(`| ${r.title} | ${cer} | ${terms} | ${fix} | ${segs} | ${wait} | ${r.bibleSegs} 段 | ${r.following != null ? pct(r.following) : '—'} |`);
  }
  L.push('');
  // 合计（有对照稿的）
  const withRef = results.filter((r) => r.terms);
  if (withRef.length) {
    const T = withRef.reduce((s, r) => s + r.terms, 0);
    const Tr = withRef.reduce((s, r) => s + r.termsRaw, 0);
    const Tf = withRef.reduce((s, r) => s + r.termsFixed, 0);
    const G = withRef.reduce((s, r) => s + r.fixGood, 0);
    const B = withRef.reduce((s, r) => s + r.fixBad, 0);
    L.push(`**合计**（有对照稿的 ${withRef.length} 场）：术语正确率 识别 ${pct(Tr / T)} → 纠错后 **${pct(Tf / T)}**（${T} 处）；程序纠错改对 ${G} 段、改错 ${B} 段。`, '');
  }
  for (const r of results) {
    L.push(`## ${r.title}`, '');
    L.push(`- ${r.segments} 段，每段中位 ${r.medianChars} 字，3 个字以下的碎片 ${r.shortSegs} 段；断句方式：${Object.entries(r.reasons).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join('，')}`);
    L.push(`- 识别出字 → 切成一段：中位 ${sec(r.waitP50)}，九成以内 ${sec(r.waitP90)}，最长 ${sec(r.waitMax)}`);
    L.push(`- 程序纠错：${Object.entries(r.corrections).map(([k, v]) => `${{ table: '纠错表', pinyin: '拼音比对', name: '今天这卷书的人名', passage: '贴的经文', bible: '整本和合本', chapter: '章', book: '书卷名' }[k] || k} ${v} 处`).join('，') || '没有'}；认出在念经文 ${r.bibleSegs} 段${r.following != null ? `；跟上讲章 ${pct(r.following)}` : ''}`);
    if (r.cerRaw != null) {
      if (r.hypOutside > 50) L.push(`- 识别结果里有 ${r.hypOutside} 字在对照稿范围以外（讲道前后多录的部分），不算`);
      L.push(`- 对照稿 ${r.refChars} 字：错字率 识别 ${pct(r.cerRaw)} → 纠错后 ${pct(r.cerFixed)}；术语 ${r.terms} 处，识别写对 ${r.termsRaw}，纠错后写对 ${r.termsFixed}（书卷/人名/地名 ${r.namesFixed}/${r.namesTotal}）`);
      L.push(`- 纠错后离讲员原话更近 ${r.fixGood} 段、更远 ${r.fixBad} 段、一样 ${r.fixSame} 段`);
      if (r.missed && r.missed.length) {
        L.push('', '**纠错以后还是不对的术语**（对照稿里的词 → 识别成了什么）：', '');
        L.push(r.missed.map((m) => `${m.term}（${m.n}）→ ${m.got}`).join('；'));
      }
      if (r.badExamples && r.badExamples.length) {
        L.push('', '**改错的段**（识别原文 → 纠错后 ｜ 讲员原话）：', '');
        for (const x of r.badExamples) L.push(`- ${x.raw} → ${x.fixed} ｜ ${x.ref}（${x.kinds}）`);
      }
    }
    L.push('');
  }
  return `${L.join('\n')}\n`;
}

async function main() {
  const args = process.argv.slice(2);
  const cases = resolveCases(args);
  if (!cases.length) {
    console.log('sim/recordings 里没有找到可以跑的识别记录。');
    process.exit(1);
  }
  const dataDir = argValue(args, '--data') ? path.resolve(argValue(args, '--data')) : path.join(ROOT, 'data');
  const quiet = { log() {}, warn() {} };
  // --terms-data 文件夹：用那一套术语表来数术语正确率（比较新旧两版时，用同一套术语表，分母一样）
  const termsDir = argValue(args, '--terms-data');
  let termGlossary = null;
  if (termsDir) {
    const { Glossary } = require('../lib/glossary');
    termGlossary = Glossary.load({ glossaryPath: path.join(path.resolve(termsDir), 'glossary.tsv'), correctionsPath: path.join(path.resolve(termsDir), 'corrections.txt') });
  }
  const results = [];
  for (const c of cases) {
    process.stdout.write(`${c.title} … `);
    const r = await runCase(c, { dataDir, quiet, termGlossary });
    console.log(`${r.segments} 段${r.cerRaw != null ? `，错字率 ${pct(r.cerRaw)} → ${pct(r.cerFixed)}，术语 ${r.termsRaw}→${r.termsFixed}/${r.terms}，改对 ${r.fixGood} 改错 ${r.fixBad}` : ''}（${(r.ms / 1000).toFixed(1)}s）`);
    results.push(r);
  }
  const baseFile = argValue(args, '--baseline');
  const baseline = baseFile && fs.existsSync(baseFile) ? JSON.parse(fs.readFileSync(baseFile, 'utf8')) : null;
  fs.mkdirSync(OUT, { recursive: true });
  const md = fmtReport(results, { baseline, label: dataDir !== path.join(ROOT, 'data') ? `术语表/纠错表：${dataDir}` : '' });
  fs.writeFileSync(path.join(OUT, 'benchmark.md'), md);
  const save = argValue(args, '--save');
  if (save) fs.writeFileSync(save, JSON.stringify(results, null, 1));
  console.log(`\n报告：${path.relative(process.cwd(), path.join(OUT, 'benchmark.md'))}${save ? `；结果存在 ${save}` : ''}`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = { runCase, alignTexts, findCases, strip };
