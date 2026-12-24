/**
 * 讲章模式：控制端贴上讲员的讲章全文以后——
 *
 *  1. 读经纠错：讲章里引号中的经文/引文（"……"）交给 PassageMatcher：讲员读经、引用时，识别错的字按原文改正，
 *     并按原文的标点断句（和在"今日讲道信息"里贴经文一样，但不用另外贴）
 *  2. 跟稿：根据讲员最近说的话，用拼音比对找到讲章里讲到了哪里（识别错字、讲员多说少说几个字都找得到）
 *  3. 翻译参考：翻译每一段时，把讲章里"现在讲到的这几句"（和预先翻好的西语，见 manuscriptPrep.js）
 *     一起交给翻译引擎：人名、经文、术语更准，读经时用预先翻好的译文
 *  4. 识别热词：讲章里的《书名》和引号里强调的短词，加进 Azure 的热词
 *
 * 讲员不会照着讲章念，常常发挥、举例、跳过：讲章只作参考，翻译的永远是讲员实际说的话。
 */

const crypto = require('crypto');
const { toSyllables } = require('./glossary');

const CJK_RE = /[㐀-鿿]/;
const CJK_G = /[㐀-鿿]/g;
const SENT_END = new Set('。！？；!?;'.split(''));
const CLOSERS = new Set('”’」』）)】》"\''.split(''));
const OPEN_Q = new Set('“「『'.split(''));
const CLOSE_Q = new Set('”」』'.split(''));
// 标题行："一、引言"、"1. 先知以赛亚"、"主题一：……"、"（一）……"
const HEADING_RE = /^\s*(?:[一二三四五六七八九十]+\s*[、.．]|\d{1,2}\s*[.．、](?!\d)|第[一二三四五六七八九十]+[部分章节点段]|主题[一二三四五六七八九十\d]+\s*[：:]|[（(][一二三四五六七八九十\d]+[）)])/;
// 经文出处（"（以赛亚书 1:18）"、"（赛 53章）"）：讲员一般不念出来，跟稿时不算
const REF_PAREN_RE = /[（(][^（）()]{0,30}\d+\s*[章:：][^（）()]{0,30}[）)]/g;

const MAX_SENTENCE = 70; // 太长的句子在逗号处拆开（翻译参考只取讲到的那几句）

// 常见的繁体字（简体里不用）：讲章是繁体字时提醒先转成简体（识别结果是简体，逐字比对会差很多）
const TRADITIONAL = new Set('們這個說為來會時對裡麼樣聖經與從進過還讓認實書國學長開間關後見體當發現無點將給問題愛處應該義總種數東頭兩邊雖並嗎聽讀講話過門話靈禱願請謝誰經歷'.split(''));

// ---------- 数字：讲章里写 18、1948 年，讲员念"十八"、"一九四八年" ----------

const DIGITS = '零一二三四五六七八九';

function intToZh(n) {
  if (n === 0) return '零';
  let out = '';
  let zero = false;
  for (const [u, name] of [[1000, '千'], [100, '百'], [10, '十']]) {
    const d = Math.floor(n / u) % 10;
    if (d) {
      if (zero) out += '零';
      zero = false;
      out += (u === 10 && d === 1 && !out ? '' : DIGITS[d]) + name;
    } else if (out) {
      zero = true;
    }
  }
  const d = n % 10;
  if (d) out += (zero ? '零' : '') + DIGITS[d];
  return out;
}

function spokenNumber(str, next) {
  if (str.length >= 5 || (str.length === 4 && next === '年')) return str.split('').map((c) => DIGITS[c]).join('');
  return intToZh(parseInt(str, 10));
}

/** 跟稿用的文字：去掉出处，数字换成读法，只留汉字 */
function spokenCjk(text) {
  return String(text || '')
    .replace(REF_PAREN_RE, '')
    .replace(/\d+/g, (m, off, s) => spokenNumber(m, s[off + m.length]))
    .replace(/[^㐀-鿿]/g, '');
}

// ---------- 读音编码（整数比较，几千字的讲章每次比对也只要几毫秒） ----------

const INITIAL_RE = /^(zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])/;
const interned = new Map();
function idOf(s) {
  let v = interned.get(s);
  if (!v) {
    v = interned.size + 1;
    interned.set(s, v);
  }
  return v;
}

function encode(text) {
  const n = text.length;
  const syl = n ? toSyllables(text) : [];
  const enc = { n, ch: new Int32Array(n), base: new Int32Array(n), fuzzy: new Int32Array(n), fin: new Int32Array(n) };
  for (let i = 0; i < n; i++) {
    enc.ch[i] = text.charCodeAt(i);
    const s = syl[i];
    if (!s) continue;
    enc.base[i] = idOf(`b${s.base}`);
    enc.fuzzy[i] = idOf(`f${s.fuzzy}`);
    const f = s.base.replace(INITIAL_RE, '');
    if (f) enc.fin[i] = idOf(`r${f}`);
  }
  return enc;
}

/** 和 passage.js 一样的读音打分：同字 3，同音 2，近音 1，只有韵母相同 0，完全不像 -3 */
function pairScore(a, i, b, j) {
  if (a.ch[i] === b.ch[j]) return 3;
  if (!a.base[i] || !b.base[j]) return 0;
  if (a.base[i] === b.base[j]) return 2;
  if (a.fuzzy[i] === b.fuzzy[j]) return 1;
  if (a.fin[i] && a.fin[i] === b.fin[j]) return 0;
  return -3;
}

const GAP = -2; // 讲员常加"呢、啊、这个"，跟稿时多字、少字罚得轻一点

function sentenceKey(text) {
  return crypto.createHash('sha1').update(String(text).replace(/\s+/g, '')).digest('hex').slice(0, 16);
}

// ---------- 讲章 ----------

class Manuscript {
  constructor() {
    this.setText('');
  }

  get active() {
    return this.cjk.length >= 20;
  }

  /** 解析讲章：分段、分句、找出引号里的经文/引文 */
  setText(text) {
    this.text = String(text || '').replace(/\r\n?/g, '\n').replace(/　/g, ' ');
    this.sentences = [];
    this.quotes = [];
    this.pointer = 0;
    this.lastLoc = null;
    this.translations = this.translations || new Map();
    this.solo = this.solo || new Set();
    const quoteSpans = findQuoteSpans(this.text);
    this.quotes = quoteSpans.map(([a, b]) => cleanQuote(this.text.slice(a, b))).filter((q) => (q.match(CJK_G) || []).length >= 8);

    let offset = 0;
    let para = -1;
    let heading = '';
    for (const rawLine of this.text.split('\n')) {
      const lineStart = offset;
      offset += rawLine.length + 1;
      const line = rawLine.trim();
      if (!line || !CJK_RE.test(line)) continue;
      para++;
      const lead = rawLine.length - rawLine.trimStart().length;
      if (line.length <= 40 && HEADING_RE.test(line)) {
        heading = line;
        continue;
      }
      for (const [a, b] of splitSentences(line)) {
        const s = line.slice(a, b).trim();
        if (!CJK_RE.test(s)) continue;
        const last = this.sentences[this.sentences.length - 1];
        // 单独一句的出处"（以赛亚书 1:18）"：并到前一句后面
        if (/^[（(][^（）()]*[）)][。，；]?$/.test(s) && last && last.para === para) {
          last.text += s;
          last.key = sentenceKey(last.text);
          continue;
        }
        // 这一句的字大部分在引号里 → 是经文/引文
        const ga = lineStart + lead + a;
        let inside = 0;
        let all = 0;
        for (let k = ga; k < lineStart + lead + b; k++) {
          if (!CJK_RE.test(this.text[k])) continue;
          all++;
          if (quoteSpans.some(([qa, qb]) => qa <= k && k < qb)) inside++;
        }
        this.sentences.push({
          index: this.sentences.length,
          para,
          heading,
          text: s,
          key: sentenceKey(s),
          quote: all > 0 && inside / all >= 0.6,
        });
      }
    }

    // 跟稿用的整篇文字（只有汉字），每个字属于哪一句
    let cjk = '';
    const owner = [];
    for (const s of this.sentences) {
      const c = spokenCjk(s.text);
      s.start = cjk.length;
      cjk += c;
      s.end = cjk.length;
      for (let k = 0; k < c.length; k++) owner.push(s.index);
    }
    this.cjk = cjk;
    this.owner = Int32Array.from(owner);
    this.enc = encode(cjk);
  }

  /**
   * 预先翻好的西语：{ 句子key: 译文 }（manuscriptPrep.js 生成，存在 data/manuscript-es.json）；
   * solo = 单独翻、核对过的句子（读经时可以直接用，见 exactTranslation）
   */
  setTranslations(map, solo) {
    this.translations = new Map(Object.entries(map || {}).filter(([, v]) => typeof v === 'string' && v.trim()));
    if (solo !== undefined) this.solo = new Set(solo || []);
  }

  translationOf(sentence) {
    return this.translations.get(sentence.key) || '';
  }

  /**
   * 读经时，这一段（纠错以后）正好就是讲章里完整的一句或连着的几句经文：直接用预先翻好的译文，
   * 不用再等翻译引擎（字幕早半秒出来，读经的说法和预先翻好的完全一致）。
   * 只用引号里的经文/引文、而且是单独翻并核对过的译文（几句一起翻的经文译文可能错开一句）。不是的话返回空字符串。
   */
  exactTranslation(text) {
    if (!this.active || !this.translations.size || !this.solo || !this.solo.size) return '';
    const q = spokenCjk(text);
    if (q.length < 4) return '';
    for (const s of this.sentences) {
      if (s.end === s.start || !this.cjk.startsWith(q, s.start)) continue;
      let k = s.index;
      while (this.sentences[k].end < s.start + q.length && k + 1 < this.sentences.length) k++;
      if (this.sentences[k].end !== s.start + q.length) continue;
      const parts = [];
      for (let i = s.index; i <= k; i++) {
        const si = this.sentences[i];
        if (si.end === si.start) continue;
        const es = this.translationOf(si);
        if (!es || !si.quote || !this.solo.has(si.key)) return '';
        parts.push(es);
      }
      if (parts.length) return parts.join(' ');
    }
    return '';
  }

  /** 引号里的经文/引文，一段一行（交给 PassageMatcher 做读经纠错） */
  quoteText() {
    return this.quotes.join('\n');
  }

  /** 识别热词：讲章里的《书名》，引号里强调的短词（"受苦的仆人"、"大先知书"） */
  keyTerms() {
    const out = new Set();
    const add = (s) => {
      const t = String(s || '').replace(/[^㐀-鿿]/g, '');
      if (t.length >= 2 && t.length <= 12) out.add(t);
    };
    for (const m of this.text.matchAll(/《([^》]{1,20})》/g)) add(m[1]);
    for (const m of this.text.matchAll(/“([^”]{1,16})”/g)) {
      if (!/[，。！？；,.!?;]/.test(m[1].replace(/[！？!?]$/, ''))) add(m[1]);
    }
    return [...out];
  }

  stats() {
    const cjk = this.text.match(CJK_G) || [];
    const trad = cjk.filter((c) => TRADITIONAL.has(c)).length;
    return {
      // 繁体字讲章：跟稿、读经纠错都会差很多（控制端提醒先转成简体）
      traditional: cjk.length > 50 && trad / cjk.length > 0.015,
      chars: this.text.replace(/\s/g, '').length,
      sentences: this.sentences.length,
      quotes: this.quotes.length,
      translated: this.sentences.filter((s) => this.translations.has(s.key)).length,
    };
  }

  /**
   * 跟稿：讲员最近说的话（前一两段 + 这一段）在讲章里的位置。
   *   query  最近说的话（识别结果，纠错以后的）
   *   curLen 其中最后"这一段"有几个字（判断讲员此刻是不是正照着讲章讲）
   *   commit true = 真的往下走（这一段已经定稿）；false = 只是看看（提前翻译用，不改变跟稿位置）
   * 返回 { start, end, score, following, jumped }（start/end 是讲章汉字的位置），对不上时返回 null。
   */
  locate(query, { curLen = 0, commit = true, minScore = 24 } = {}) {
    if (!this.active) return null;
    const full = spokenCjk(query);
    const curChars = Math.min(Math.max(0, Math.floor(curLen) || 0), full.length);
    let loc = null;
    // 先只看"这一段"：讲员此刻正照着讲章讲（读经、讲到稿子上的句子）时，位置最准
    if (curChars >= 6) {
      const cur = full.slice(-curChars).slice(-64);
      loc = this._find(cur, { minScore: Math.max(18, Math.round(cur.length * 1.2)), jumpScore: 45 });
      if (loc) loc.following = true;
    }
    // 再看最近几段连起来（这一段太短、或者是讲员自己的话时，靠前面几段定位）
    if (!loc) {
      const q = full.slice(-64);
      if (q.length >= 6) {
        // 只算"结尾落在这一段（或前一段最后几个字）"的对齐：前面几段只是帮着定位，不能把位置拉回到以前讲过的地方
        const minRow = Math.max(1, q.length - Math.max(curChars, 2) - 4);
        loc = this._find(q, { minScore, jumpScore: Math.max(36, minScore + 12), minRow });
        if (loc) loc.following = curChars > 0 && loc.qEnd > q.length - curChars + Math.min(3, Math.floor(curChars / 2));
      }
    }
    if (commit) {
      this.lastLoc = loc;
      if (loc) this.pointer = loc.end;
    }
    return loc;
  }

  /** 在讲章里找 q：优先当前位置附近（往后），离得远的只有对得非常好才算（讲员跳过一段、或者回头再讲） */
  _find(q, { minScore, jumpScore, minRow = 1 }) {
    const qa = encode(q);
    const m = this.cjk.length;
    const best = this._scan(qa, m, minRow);
    const ptr = this.pointer;
    const nearFrom = Math.max(0, ptr - 150);
    const nearTo = Math.min(m, ptr + 1500);
    let all = null;
    let near = null;
    let nearRank = -Infinity;
    for (let j = 1; j <= m; j++) {
      const sc = best.score[j];
      if (sc <= 0) continue;
      if (!all || sc > all.score || (sc === all.score && j > all.j)) all = { score: sc, j };
      if (j >= nearFrom && j <= nearTo) {
        // 同样的话讲章里出现好几次（"得救在乎归回安息"）：优先当前位置往后最近的那一处
        const rank = sc - (j < ptr ? 0.01 * (ptr - j) : 0.001 * (j - ptr));
        if (rank > nearRank) {
          nearRank = rank;
          near = { score: sc, j };
        }
      }
    }
    let pick = null;
    let jumped = false;
    if (near && near.score >= minScore && (!all || near.score >= all.score - 9)) pick = near;
    else if (all && all.score >= jumpScore && (!near || all.score >= near.score + 12)) {
      pick = all;
      jumped = true;
    } else if (near && near.score >= minScore) pick = near;
    if (!pick) return null;
    const j = pick.j;
    return { start: best.j0[j] - 1, end: j, qStart: best.i0[j] - 1, qEnd: best.i1[j], score: pick.score, jumped };
  }

  /** 方便用法：前面几段 + 这一段 */
  locateRecent(previous, current, opts = {}) {
    const prev = (previous || []).filter(Boolean).join('');
    return this.locate(prev + (current || ''), { ...opts, curLen: spokenCjk(current).length });
  }

  /** Smith-Waterman 局部比对：每个结尾位置（讲章第 j 个字）上最好的分数、起点、对应到 query 的哪一段 */
  _scan(qa, m, minRow = 1) {
    const n = qa.n;
    if (!this._buf || this._buf.m < m) {
      const mk = (T) => new T(m + 1);
      this._buf = {
        m,
        prevH: mk(Float32Array), curH: mk(Float32Array),
        prevJ: mk(Int32Array), curJ: mk(Int32Array),
        prevI: mk(Int32Array), curI: mk(Int32Array),
        score: mk(Float32Array), j0: mk(Int32Array), i0: mk(Int32Array), i1: mk(Int32Array),
      };
    }
    const B = this._buf;
    let { prevH, curH, prevJ, curJ, prevI, curI } = B;
    const { score, j0, i0, i1 } = B;
    prevH.fill(0, 0, m + 1);
    score.fill(0, 0, m + 1);
    const b = this.enc;
    for (let i = 1; i <= n; i++) {
      curH[0] = 0;
      for (let j = 1; j <= m; j++) {
        const s = pairScore(qa, i - 1, b, j - 1);
        let h;
        let sj;
        let si;
        const d = prevH[j - 1];
        if (d > 0) {
          h = d + s;
          sj = prevJ[j - 1];
          si = prevI[j - 1];
        } else {
          h = s;
          sj = j;
          si = i;
        }
        const up = prevH[j] + GAP;
        if (prevH[j] > 0 && up > h) {
          h = up;
          sj = prevJ[j];
          si = prevI[j];
        }
        const left = curH[j - 1] + GAP;
        if (curH[j - 1] > 0 && left > h) {
          h = left;
          sj = curJ[j - 1];
          si = curI[j - 1];
        }
        if (h <= 0) {
          curH[j] = 0;
          continue;
        }
        curH[j] = h;
        curJ[j] = sj;
        curI[j] = si;
        if (i >= minRow && h > score[j]) {
          score[j] = h;
          j0[j] = sj;
          i0[j] = si;
          i1[j] = i;
        }
      }
      [prevH, curH] = [curH, prevH];
      [prevJ, curJ] = [curJ, prevJ];
      [prevI, curI] = [curI, prevI];
    }
    return { score, j0, i0, i1 };
  }

  sentenceAt(pos) {
    if (!this.sentences.length) return null;
    if (pos <= 0 || !this.owner.length) return this.sentences[0];
    return this.sentences[this.owner[Math.min(pos, this.owner.length) - 1]];
  }

  /**
   * 交给翻译引擎的讲章参考：讲到的那一句、前一句、后面两句（总共最多 maxChars 个汉字左右），带上预先翻好的西语。
   * loc = locate() 的结果；没有（讲员在发挥）时用最近一次跟上的位置。
   */
  excerpt(loc, { maxChars = 150 } = {}) {
    if (!this.active) return null;
    const pos = loc ? loc.end : this.pointer;
    const cur = this.sentenceAt(pos);
    if (!cur) return null;
    const picked = [];
    let total = 0;
    const count = (s) => (s.text.match(CJK_G) || []).length;
    const prev = this.sentences[cur.index - 1];
    if (prev && prev.para === cur.para && count(prev) + count(cur) <= maxChars) {
      picked.push(prev);
      total += count(prev);
    }
    for (let k = cur.index; k < this.sentences.length; k++) {
      const s = this.sentences[k];
      const c = count(s);
      if (k > cur.index + 1 && total + c > maxChars) break;
      if (k === cur.index + 1 && total + c > maxChars * 1.4) break;
      picked.push(s);
      total += c;
      if (k >= cur.index + 2) break; // 这一句和后面两句就够了（讲员接下来要说的）
    }
    return {
      sentence: cur.index + 1,
      heading: cur.heading || '',
      following: Boolean(loc && loc.following),
      quote: cur.quote,
      // 预先翻好的西语只给到讲到的这一句为止：后面几句的译文会让翻译引擎把还没说的话也翻出来
      lines: picked.map((s) => ({ zh: s.text, es: s.index <= cur.index ? this.translationOf(s) || undefined : undefined, current: s === cur })),
    };
  }

  /** 控制端显示"讲到哪里了" */
  position() {
    if (!this.active) return null;
    const s = this.sentenceAt(this.pointer);
    if (!s) return null;
    return {
      sentence: s.index + 1,
      total: this.sentences.length,
      text: s.text.length > 48 ? `${s.text.slice(0, 46)}…` : s.text,
      heading: s.heading,
      following: Boolean(this.lastLoc && this.lastLoc.following),
    };
  }
}

/** 一行（一段）拆成句子：句号问号叹号分号后面（连同后面的引号括号）；太长的句子再在逗号处拆 */
function splitSentences(line) {
  const out = [];
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    if (!SENT_END.has(line[i]) && !(line[i] === '…' && line[i + 1] === '…')) continue;
    let k = i + 1;
    if (line[i] === '…') k = i + 2;
    while (k < line.length && (CLOSERS.has(line[k]) || SENT_END.has(line[k]))) k++;
    out.push([start, k]);
    start = k;
    i = k - 1;
  }
  if (start < line.length) out.push([start, line.length]);
  const res = [];
  for (const [a, b] of out) splitLong(line, a, b, res);
  return res;
}

function splitLong(line, a, b, res) {
  const n = (line.slice(a, b).match(CJK_G) || []).length;
  if (n <= MAX_SENTENCE) {
    res.push([a, b]);
    return;
  }
  // 在最靠近中间的逗号处拆开
  const mid = (a + b) / 2;
  let cut = -1;
  for (let i = a + 8; i < b - 8; i++) {
    if (/[，、：,:]/.test(line[i]) && (cut < 0 || Math.abs(i - mid) < Math.abs(cut - mid))) cut = i;
  }
  if (cut < 0) {
    res.push([a, b]);
    return;
  }
  splitLong(line, a, cut + 1, res);
  splitLong(line, cut + 1, b, res);
}

/** 引号（“ ”）的范围，可以跨段；没配对好的忽略 */
function findQuoteSpans(text) {
  const spans = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (OPEN_Q.has(c)) {
      if (depth === 0) start = i + 1;
      depth++;
    } else if (CLOSE_Q.has(c) && depth > 0) {
      depth--;
      if (depth === 0) {
        if (i - start <= 4000) spans.push([start, i]);
        start = -1;
      }
    }
  }
  return spans;
}

/** 引文整理成 PassageMatcher 用的一行：去掉出处、英文、括号说明，"……"当作句号 */
function cleanQuote(q) {
  return q
    .replace(REF_PAREN_RE, '')
    .replace(/[（(][^（）()㐀-鿿]*[）)]/g, '')
    .replace(/…+|\.{3,}/g, '。')
    .replace(/[“”‘’「」『』]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = { Manuscript, spokenCjk, intToZh, splitSentences, findQuoteSpans, sentenceKey };
