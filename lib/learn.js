/**
 * 从讲道记录里"学"识别错字：翻译引擎（Gemini / Claude）每段都会顺便把识别错的中文改对再翻译
 * （"神说他在意的是一个人真实的一个伪转" → "…回转"）。讲道后把这些改动整理出来：
 *   ① 改对以后的词（回转、外邦、大卫…）加进 Azure 热词（data/learned-phrases.txt），下次识别就更容易认对
 *   ② "写出来的 → 改成的"读音很像的，记进 data/learned-mishearings.txt（4.12）：以后再出现时提醒翻译引擎（见 lib/mishearing.js）
 *   ③ 可能值得加进纠错表的"错写 => 正确写法"，列出来请人看一眼再决定要不要加（不会自动加）
 *
 * 只学"靠得住"的：改对以后的词是术语表里的词，或者在和合本里出现过好几次，而原来的错写在圣经里一次都没有。
 * 语气词、他/祂、数字写法这类改动不学。
 */

const fs = require('fs');
const path = require('path');
const { wordBoundaries } = require('./glossary');
const { soundLikeness } = require('./mishearing');

const CJK_RE = /[㐀-鿿]/;
const STRIP_RE = /[^㐀-鿿]/g;
const STYLE_ONLY = /^[他她它祂牠]$/; // 人称代词写法（他→祂）不算识别错字
const FILLERS = new Set('呢啊吧吗嘛哈呀啦哦喔了的呃嗯唉欸'.split(''));

/** 两段文字的逐字差异：[{ from, to, i, j }]（连续的不同合成一块） */
function diffBlocks(a, b) {
  const n = a.length;
  const m = b.length;
  const D = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = 0; i <= n; i++) D[i][0] = i;
  for (let j = 0; j <= m; j++) D[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      D[i][j] = Math.min(D[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), D[i - 1][j] + 1, D[i][j - 1] + 1);
    }
  }
  const ops = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1] && D[i][j] === D[i - 1][j - 1]) {
      ops.push(['=', i - 1, j - 1]);
      i--;
      j--;
    } else if (i > 0 && j > 0 && D[i][j] === D[i - 1][j - 1] + 1) {
      ops.push(['~', i - 1, j - 1]);
      i--;
      j--;
    } else if (i > 0 && D[i][j] === D[i - 1][j] + 1) {
      ops.push(['-', i - 1, j]);
      i--;
    } else {
      ops.push(['+', i, j - 1]);
      j--;
    }
  }
  ops.reverse();
  const blocks = [];
  let cur = null;
  for (const [op, x, y] of ops) {
    if (op === '=') {
      if (cur) blocks.push(cur);
      cur = null;
      continue;
    }
    if (!cur) cur = { i: op === '+' ? x : x, j: op === '-' ? y : y, from: '', to: '' };
    if (op === '~' || op === '-') cur.from += a[x];
    if (op === '~' || op === '+') cur.to += b[y];
  }
  if (cur) blocks.push(cur);
  return blocks;
}

// 虚词、代词：两头有这些字的多半不是一个词，是两个词各取了一半（"军都""督在""殿就""当你"）
const LEAD_TAIL = new Set('的了是在我你他她它们这那就也都和与说不有要会着过吗呢吧啊个上下里中向对把被给从到叫让使来去很还又再才却所因但而且为以之其'.split(''));

/**
 * 一个词靠不靠得住（4.12）。以前只看"在和合本里出现过三次以上"，学到过"军都""督在""稣说""使向"这种半个词，
 * 还当成热词交给了识别引擎。现在要求是完整的词，下面有一条就行：
 *   · 术语表、纠错表里有
 *   · 分词词典里是一个词，圣经里也出现过
 *   · 圣经里出现过三次以上、两头都不是虚词，而且前后跟的字不固定（"稣说"前面总是"耶"，就不是一个词）
 */
function createWordCheck({ bible = null, glossary = null } = {}) {
  const terms = new Set();
  if (glossary) {
    for (const e of glossary.entries || []) terms.add(String(e.zh || '').replace(STRIP_RE, ''));
    for (const c of glossary.corrections || []) terms.add(String(c[1] || '').replace(STRIP_RE, ''));
  }
  const text = bible && bible.ready ? bible.text : '';
  const cache = new Map();
  const inBible = (w) => {
    if (cache.has(w)) return cache.get(w);
    const left = new Map();
    const right = new Map();
    let n = 0;
    for (let k = text.indexOf(w); k >= 0 && n < 500; k = text.indexOf(w, k + 1)) {
      n++;
      const l = text[k - 1] || '';
      const r = text[k + w.length] || '';
      left.set(l, (left.get(l) || 0) + 1);
      right.set(r, (right.get(r) || 0) + 1);
    }
    const top = (m) => (n ? Math.max(...m.values()) / n : 1);
    const v = { n, fixed: Math.max(top(left), top(right)) };
    cache.set(w, v);
    return v;
  };
  const isTerm = (w) => terms.has(w);
  const isWord = (w) => {
    if (!w || w.length < 2) return false;
    if (terms.has(w)) return true;
    if (LEAD_TAIL.has(w[0]) || LEAD_TAIL.has(w[w.length - 1])) return false;
    if (!text) return wordBoundaries(w).size === 2;
    const b = inBible(w);
    if (wordBoundaries(w).size === 2) return b.n >= 1;
    return b.n >= 3 && b.fixed <= (b.n < 8 ? 0.75 : 0.6);
  };
  return { isTerm, isWord, bibleCount: (w) => (w ? inBible(w).n : 0) };
}

/**
 * 4.12：翻译引擎把一段中文改成了另一段，改的是哪几个词：[{ from: '马超', to: '马槽', sim }]。
 * 逐字比较以后，把不一样的那几个字往两边扩到完整的词（见 createWordCheck）；凑不成词的不算。sim = 读音有多像。
 */
function wordPairs(before, after, { isTerm = () => false, isWord = isTerm } = {}) {
  const a = String(before || '').replace(STRIP_RE, '');
  const b = String(after || '').replace(STRIP_RE, '');
  if (!a || !b || a === b || a.length > 80 || b.length > 80) return [];
  const out = [];
  for (const blk of diffBlocks(a, b)) {
    if (!blk.from || !blk.to || blk.from.length > 4 || blk.to.length > 4) continue; // 只是删掉 / 加上几个字（语气词、重复）不学
    const i1 = blk.i + blk.from.length;
    const j1 = blk.j + blk.to.length;
    // 带上两边的字凑成一个词：先找术语（"马[超→槽]" → 马槽），再找别的词；带的字越少越好
    let best = null;
    for (const ok of [isTerm, isWord]) {
      for (let extra = 0; extra <= 4 && !best; extra++) {
        for (let L = 0; L <= extra && !best; L++) {
          const R = extra - L;
          if (L > 3 || R > 3 || blk.to.length + extra < 2) continue;
          if (blk.i - L < 0 || blk.j - L < 0 || i1 + R > a.length || j1 + R > b.length) continue;
          if (a.slice(blk.i - L, blk.i) !== b.slice(blk.j - L, blk.j) || a.slice(i1, i1 + R) !== b.slice(j1, j1 + R)) continue;
          if (ok(b.slice(blk.j - L, j1 + R))) best = [L, R];
        }
      }
      if (best) break;
    }
    if (!best) continue;
    const from = a.slice(blk.i - best[0], i1 + best[1]);
    const to = b.slice(blk.j - best[0], j1 + best[1]);
    if (from === to || to.length > 5 || Math.abs(from.length - to.length) > 1 || isTerm(from)) continue;
    out.push({ from, to, sim: soundLikeness(from, to), term: isTerm(to) });
  }
  return out;
}

class Learner {
  /**
   * @param {object} o
   * @param {object} [o.bible]     BibleIndex（已载入）：判断一个词在圣经里出现几次
   * @param {object} [o.glossary]  Glossary：术语表里的词一定算
   */
  constructor({ bible = null, glossary = null } = {}) {
    this.check = createWordCheck({ bible, glossary });
    this.phrases = new Map(); // 学到的热词 → { count, examples }
    this.rules = new Map(); // "错写=>正确" → { from, to, sim, count, examples }
  }

  /**
   * 一条记录：before = 程序自己纠错以后、交给翻译引擎的中文；after = 翻译引擎改过的中文
   */
  add(before, after, example = '') {
    for (const { from, to, sim, term } of wordPairs(before, after, this.check)) {
      if ([...from].every((ch) => FILLERS.has(ch)) || (STYLE_ONLY.test(from) && STYLE_ONLY.test(to))) continue;
      // 读音要像（听错了才学）："遗憾→救主""儒学→教会"这种读音完全不同的，是翻译引擎按意思猜的，不学
      if (from.length === to.length ? sim < (term ? 0.55 : 0.65) : !term) continue;
      // 错写本身在圣经里很常见的（"声音""以前"），不是识别错字，多半是翻译引擎换了个说法
      if (!term && this.check.bibleCount(from) > 0) continue;
      const p = this.phrases.get(to) || { count: 0, examples: [] };
      p.count++;
      if (example && p.examples.length < 3) p.examples.push(example);
      this.phrases.set(to, p);
      const key = `${from}=>${to}`;
      const r = this.rules.get(key) || { from, to, sim, count: 0, examples: [] };
      r.count++;
      if (example && r.examples.length < 3) r.examples.push(example);
      this.rules.set(key, r);
    }
  }

  /** 讲道记录（*_segments.jsonl 的每一行，或者测试工具的 *_captions.jsonl） */
  addRecord(rec) {
    // 没上大屏的（翻译失败、和上一条重复、只有语气词）不学；录音测试工具的记录里，上了大屏的段是 status: 'ready'
    if (!rec || !rec.zh || (rec.status && rec.status !== 'ready')) return;
    // 4.9：翻译引擎听了声音的那几段（中西文混合），zh 是它听到的原话（中文夹着西语），不是"改正过的中文"：不拿来学
    if (rec.clip || rec.audioOnly) return;
    // 4.5 版起记录里有 zhFixed（程序纠错后、翻译引擎改之前）；以前的记录只能拿识别原文比较
    const before = rec.zhFixed || rec.zhPunct || rec.zhRaw;
    if (!before || !CJK_RE.test(before)) return;
    this.add(before, rec.zh, String(rec.zh).slice(0, 40));
  }

  result() {
    const phrases = [...this.phrases].map(([word, v]) => ({ word, ...v })).sort((x, y) => y.count - x.count);
    const rules = [...this.rules.values()].sort((x, y) => y.count - x.count);
    return { phrases, rules };
  }
}

// ---------- data/learned-phrases.txt：学到的热词 ----------

/** 读学到的热词：每行 "词<TAB>次数<TAB>最后一次的日期"，# 开头是说明 */
function readLearned(file) {
  const out = new Map();
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [word, count, date] = line.split('\t');
    const w = String(word || '').trim();
    if (w && CJK_RE.test(w)) out.set(w, { count: Number(count) || 1, date: date || '' });
  }
  return out;
}

/**
 * 学到的热词。accept = 只要靠得住的词（见 createWordCheck）：4.12 以前是按"字"学的，
 * 文件里可能有"军都""督在""不叫我"这种半个词，交给识别引擎当热词反而添乱
 */
function learnedPhrases(file, accept = null) {
  const all = [...readLearned(file).keys()];
  return accept ? all.filter((w) => accept(w)) : all;
}

// ---------- data/learned-mishearings.txt：学到的"可能听错的词"（4.12） ----------

/** 每行 "写出来的<TAB>改成的<TAB>次数<TAB>最后一次的日期" */
function readLearnedPairs(file) {
  const out = new Map();
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [from, to, count, date] = line.split('\t').map((x) => String(x || '').trim());
    if (from && to && from !== to) out.set(`${from}\t${to}`, { from, to, count: Number(count) || 1, date: date || '' });
  }
  return out;
}

/** 能当"可能听错"来提醒的：两边字数一样（两个字以上）、读音像、写出来的不是日常用词 */
function usablePairs(rules, common = null) {
  return (rules || []).filter((r) => r.from.length >= 2 && r.from.length === r.to.length && r.sim >= 0.55 && !(common && common.has(r.from)));
}

function mergeLearnedPairs(file, pairs, date = new Date().toISOString().slice(0, 10)) {
  const all = readLearnedPairs(file);
  let added = 0;
  for (const p of pairs) {
    const key = `${p.from}\t${p.to}`;
    const old = all.get(key);
    if (!old) added++;
    all.set(key, { from: p.from, to: p.to, count: (old ? old.count : 0) + p.count, date });
  }
  const lines = [
    '# 从讲道记录里学到的"可能听错的词"（4.12）：以前讲道时翻译引擎把左边的改成了右边的。以后再出现左边的词，就提醒翻译引擎可能是右边的。',
    '# 服务器每次启动时自动整理（也可以运行 npm run learn）；觉得哪一条不对，删掉那一行就行。',
    '# 每行：识别写出来的<TAB>改成的<TAB>一共改过几次<TAB>最后一次的日期',
    ...[...all.values()].sort((x, y) => y.count - x.count).map((v) => `${v.from}\t${v.to}\t${v.count}\t${v.date}`),
  ];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return added;
}

/** 把这次学到的词合并进文件（次数累加）。返回新增了几个词 */
function mergeLearned(file, phrases, date = new Date().toISOString().slice(0, 10)) {
  const all = readLearned(file);
  let added = 0;
  for (const p of phrases) {
    const old = all.get(p.word);
    if (!old) added++;
    all.set(p.word, { count: (old ? old.count : 0) + p.count, date });
  }
  const lines = [
    '# 从讲道记录里学到的热词（翻译引擎把识别错的字改对以后的词）。识别时自动加进 Azure 热词，下次更容易认对。',
    '# 由 npm run learn（服务器每次启动时也会自动做一次）整理；觉得哪个词不对，删掉那一行就行。',
    '# 每行：词<TAB>一共改对过几次<TAB>最后一次的日期',
    ...[...all].sort((x, y) => y[1].count - x[1].count).map(([w, v]) => `${w}\t${v.count}\t${v.date}`),
  ];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return added;
}

/**
 * 服务器启动时：把还没学过的讲道记录（logs/*_segments.jsonl）学一遍，学到的热词写进 data/learned-phrases.txt。
 * 已经学过的记录记在 data/.cache/learned-logs.json 里，不会重复算。
 */
function learnFromLogs({ logDir, dataDir, bible, glossary, common = null, skip = [], log = console } = {}) {
  // 4.12 起按"词"来学，也学"可能听错的词"：换了一个文件名，第一次启动时把以前的讲道记录都重新学一遍
  const doneFile = path.join(dataDir, '.cache', 'learned-logs-2.json');
  let done = [];
  let first = false;
  try {
    done = JSON.parse(fs.readFileSync(doneFile, 'utf8'));
    if (!Array.isArray(done)) done = [];
  } catch {
    done = [];
    first = true;
  }
  let files = [];
  try {
    // skip：这次启动正在写的记录（讲完下次启动再学）
    files = fs.readdirSync(logDir).filter((f) => f.endsWith('_segments.jsonl') && !done.includes(f) && !skip.includes(f));
  } catch {
    return null;
  }
  // 正在写的（这次启动刚建的）不算；太小的（只是开了一下服务器）也跳过
  files = files.filter((f) => {
    try {
      return fs.statSync(path.join(logDir, f)).size > 2000;
    } catch {
      return false;
    }
  });
  if (!files.length) return null;
  const learner = new Learner({ bible, glossary });
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(logDir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        learner.addRecord(JSON.parse(line));
      } catch {
        /* 半行（服务器被直接关掉时） */
      }
    }
  }
  const { phrases, rules } = learner.result();
  const learnedFile = path.join(dataDir, 'learned-phrases.txt');
  // 第一次用新的方法学：以前按"字"学的那一份（里面有半个词）备份以后重新来过
  if (first && fs.existsSync(learnedFile)) {
    try {
      fs.mkdirSync(path.join(dataDir, '.cache'), { recursive: true });
      fs.renameSync(learnedFile, path.join(dataDir, '.cache', 'learned-phrases-4.11.txt'));
    } catch {
      /* 改不了名就接着用（读的时候会跳过半个词） */
    }
  }
  const added = phrases.length ? mergeLearned(learnedFile, phrases) : 0;
  const pairs = usablePairs(rules, common);
  const addedPairs = pairs.length ? mergeLearnedPairs(path.join(dataDir, 'learned-mishearings.txt'), pairs) : 0;
  try {
    fs.mkdirSync(path.dirname(doneFile), { recursive: true });
    fs.writeFileSync(doneFile, JSON.stringify([...done, ...files]));
  } catch {
    /* 下次再学一遍也没关系 */
  }
  if (added || addedPairs) log.log(`[学习] 从 ${files.length} 场讲道记录里学到 ${added} 个新热词、${addedPairs} 个"可能听错的词"（data/learned-phrases.txt、learned-mishearings.txt）`);
  return { files, phrases, rules, added, addedPairs };
}

module.exports = { Learner, createWordCheck, diffBlocks, wordPairs, readLearned, learnedPhrases, mergeLearned, readLearnedPairs, mergeLearnedPairs, usablePairs, learnFromLogs };
