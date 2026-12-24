/**
 * 可能听错的词（4.12）：不直接改字，只在翻译这一段时提醒翻译引擎"这个词可能是听错了"，由它按上下文决定。
 *
 * 为什么需要：有一场讲员一直在讲"喜乐""惧怕"，识别引擎把它们写成"写了""句话"（"我还可以写了吗"），
 * 翻译引擎照着字面翻成 ¿todavía puedo escribir?。"写了""差异""山顶"本身都是正常的词，不能写进纠错表直接改；
 * 但把"写了 → 喜乐？"告诉翻译引擎，它一看上下文就知道该选哪个。
 *
 * 提示从四个地方来：
 *   ① 这一场里翻译引擎自己改对过的（"马超 → 马槽"改对过一次，后面再出现"马超"就提醒它）
 *   ② 以前几场改对过的（data/learned-mishearings.txt，服务器启动时从讲道记录里自动整理，见 lib/learn.js）
 *   ③ 人工整理的 data/mishearings.txt
 *   ④ 读音：讲员今天一直在说的词（术语表里的，说过两次以上），和正在讲的那段经文里的词——
 *      这一段里有个词读音和它很像、又不是日常用词（data/common-words.txt）
 */

const path = require('path');
const { toSyllables, wordBoundaries } = require('./glossary');
const { readText } = require('./readText');

const CJK_ONLY = /[^㐀-鿿]/g;
const KEEP_MS = 3 * 3600 * 1000; // 一场讲道的词记三个小时（服务器开着没关、下一场又讲时不要串）
const MAX_HINTS = 4; // 一段最多提醒几个词

// ---------- 读音像不像 ----------

const INITIAL_RE = /^(zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])/;
function table(spec) {
  const m = new Map();
  for (const item of spec.trim().split(/\s+/)) {
    const [a, b, v] = item.split(':');
    m.set(`${a}|${b}`, Number(v));
    m.set(`${b}|${a}`, Number(v));
  }
  return m;
}
// 声母、韵母之间有多像（1 = 一样）。南方口音常混的（zh/z、n/l、an/ang、in/ing）很像；
// 其余的是从 11 月、12 月几场讲道里识别错的词总结的（怕 pa → 话 hua、喜 xi → 写 xie、孩 hai → 盘 pan）
const INITIALS = table(
  'zh:z:.9 ch:c:.9 sh:s:.9 n:l:.9 f:h:.8 z:c:.5 zh:ch:.5 j:q:.5 q:x:.5 j:x:.4 x:sh:.5 x:s:.5 q:ch:.5 j:zh:.5 b:p:.6 d:t:.6 g:k:.6 g:h:.4 k:h:.4 p:h:.4 ' +
    'r:y:.4 r:l:.5 y::.6 w::.6 w:m:.3 m:n:.3 b:m:.3 d:z:.4 t:c:.3 c:s:.4 y:j:.3 f:p:.4',
);
const FINALS = table(
  'an:ang:.9 en:eng:.9 in:ing:.9 ian:iang:.9 uan:uang:.9 i:ie:.6 e:ie:.6 i:in:.6 i:ing:.5 e:en:.5 u:uo:.6 o:uo:.9 ou:uo:.5 ao:ou:.5 a:ua:.7 a:ia:.6 ai:an:.5 ai:ei:.6 ei:i:.5 ' +
    'an:en:.5 ang:eng:.5 en:in:.6 eng:ing:.5 ong:eng:.6 ong:un:.5 ong:ou:.4 u:v:.5 u:ou:.5 a:ang:.5 a:an:.5 ie:ian:.6 iu:iou:1 ui:ei:.7 un:en:.6 ia:ie:.5 e:uo:.6 uo:ou:.5 v:i:.6 ve:ie:.7 van:ian:.7',
);

/** 一个字的读音有多像：0–1（a、b 是 toSyllables 的结果） */
function syllableLikeness(a, b) {
  if (!a || !b) return 0;
  if (a.base === b.base) return a.tone === b.tone ? 1 : 0.95;
  const ia = (INITIAL_RE.exec(a.base) || ['', ''])[1];
  const ib = (INITIAL_RE.exec(b.base) || ['', ''])[1];
  const fa = a.base.slice(ia.length);
  const fb = b.base.slice(ib.length);
  const si = ia === ib ? 1 : INITIALS.get(`${ia}|${ib}`) || 0;
  const sf = fa === fb ? 1 : FINALS.get(`${fa}|${fb}`) || 0;
  return Math.max(0, (si + sf) / 2 - (a.tone === b.tone ? 0 : 0.03));
}

/** 两个一样长的词读音有多像（平均）；字数不一样返回 0 */
function soundLikeness(x, y) {
  if (!x || !y || x.length !== y.length) return 0;
  const a = toSyllables(x);
  const b = toSyllables(y);
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += syllableLikeness(a[i], b[i]);
  return sum / a.length;
}

// ---------- 文件 ----------

/** data/mishearings.txt：每行 "写出来的 ~ 可能是 / 可能是   @ 词 词" → [{ from, to: [], context }] */
function parseMishearings(content, { onBad = null } = {}) {
  const out = [];
  let lineNo = 0;
  for (const raw of String(content || '').split(/\r?\n/)) {
    lineNo++;
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    line = line.replace(/\s+#.*$/, '');
    let context = null;
    const at = line.search(/[@＠]/);
    if (at > 0) {
      const words = line.slice(at + 1).split(/[\s,，、]+/).filter(Boolean);
      context = words.length ? words : null;
      line = line.slice(0, at).trim();
    }
    const m = /^([^~～]+?)\s*[~～]\s*(.+)$/.exec(line);
    if (!m) {
      if (onBad) onBad(lineNo, line);
      continue;
    }
    const to = m[2].split(/[/／、]/).map((x) => x.trim()).filter(Boolean);
    if (to.length) out.push({ from: m[1].trim(), to, context });
  }
  return out;
}

/** data/common-words.txt：日常用词，一行可以写很多个，用空格隔开 */
function parseCommonWords(content) {
  const set = new Set();
  for (const line of String(content || '').split(/\r?\n/)) {
    if (line.trim().startsWith('#')) continue;
    for (const w of line.split(/\s+/)) if (w) set.add(w);
  }
  return set;
}

// ---------- 主体 ----------

// 两头是这些字的多半是两个词各取了一半（"见是""子呢""也付""是第"）：不拿来比读音，除非那个热词同一个位置就是这个字。
// "了""的"不算："写了""习的"正是"喜乐"常见的错法
const FUNCTION_CHARS = new Set('是呢吗吧也就都在我你他她它这那第不没会要很把被给对向和与跟但而所因为之其啊呀嘛哦唉哎着过个们'.split(''));

class Mishearing {
  /**
   * @param {object} o
   * @param {object} o.glossary   术语表（findTerms / entries）
   * @param {object} o.clock      { now() }
   * @param {Array} [o.table]     parseMishearings 的结果
   * @param {Set}   [o.common]    日常用词
   * @param {Array} [o.learned]   以前几场学到的 [{ from, to, count }]
   */
  constructor({ glossary, clock, table: list = [], common = new Set(), learned = [] } = {}) {
    this.glossary = glossary;
    this.clock = clock || { now: () => Date.now() };
    this.said = new Map(); // 术语 → { n, at }：这一场里讲员说过几次
    this.pieces = new Map(); // 不是术语、但和某个热词读音很像的词 → 说过几次
    this.session = new Map(); // "错写" → Map(正确写法 → { n, at })：这一场里翻译引擎改对过的
    this.passage = new Set(); // 正在讲的那段经文里的术语
    this.stats = { hinted: 0, segments: 0 };
    this.setTable(list);
    this.setCommon(common);
    this.setLearned(learned);
  }

  setTable(list) {
    this.table = list || [];
  }

  setCommon(set) {
    this.common = set || new Set();
  }

  setLearned(list) {
    this.learned = (list || []).filter((r) => r && r.from && r.to && !this.common.has(r.from));
  }

  /** 术语表里两到四个字的词和读音（术语表重新读取以后自动重算） */
  _terms() {
    const entries = this.glossary ? this.glossary.entries : [];
    if (this._for === entries) return this._syl;
    this._for = entries;
    this._syl = new Map();
    for (const e of entries || []) {
      const n = e.zh.length;
      if (n < 2 || n > 4 || !/^[㐀-鿿]+$/.test(e.zh) || (e.flags && e.flags.has('nophrase'))) continue;
      const syl = toSyllables(e.zh);
      if (syl.every(Boolean)) this._syl.set(e.zh, syl);
    }
    return this._syl;
  }

  _count(word) {
    const r = this.said.get(word);
    return r && this.clock.now() - r.at <= KEEP_MS ? r.n : 0;
  }

  /** 正在讲的那段经文（认出来的那几节前后）：里面的术语今天多半会反复说 */
  setPassage(text) {
    const t = String(text || '').replace(CJK_ONLY, '');
    const terms = this._terms();
    this.passage = new Set();
    if (!t) return;
    for (const x of this.glossary.findTerms(t)) {
      if (terms.has(x.zh)) this.passage.add(x.zh);
      for (const w of this._inside(x.zh, terms)) this.passage.add(w);
    }
  }

  /** 一段定稿的中文：记下讲员说了哪些术语 */
  note(text) {
    const now = this.clock.now();
    const terms = this._terms();
    const add = (w) => {
      const r = this.said.get(w);
      if (r && now - r.at <= KEEP_MS) {
        r.n++;
        r.at = now;
      } else this.said.set(w, { n: 1, at: now });
    };
    for (const t of this.glossary.findTerms(String(text || ''))) {
      if (terms.has(t.zh)) add(t.zh);
      // 长的术语里面的短术语也说到了："耶稣基督"里有"耶稣"，"卧在马槽里"里有"马槽"
      for (const w of this._inside(t.zh, terms)) add(w);
    }
  }

  /** 一个术语里面包含的别的术语（记住结果：术语表没变就不用再找） */
  _inside(zh, terms) {
    if (this._insideFor !== terms) {
      this._insideFor = terms;
      this._insideMap = new Map();
    }
    let list = this._insideMap.get(zh);
    if (!list) {
      const set = new Set();
      for (let i = 0; i < zh.length; i++) {
        for (let n = 2; n <= 4 && i + n <= zh.length; n++) {
          const w = zh.slice(i, i + n);
          if (w !== zh && terms.has(w)) set.add(w);
        }
      }
      list = [...set];
      this._insideMap.set(zh, list);
    }
    return list;
  }

  /** 翻译引擎把 from 改成了 to（已经由 lib/learn.js 的 wordPairs 挑过：读音像、改出来的是一个词） */
  learn(from, to) {
    if (!from || !to || from === to || this.common.has(from)) return;
    if (!this.session.has(from)) this.session.set(from, new Map());
    const m = this.session.get(from);
    const r = m.get(to) || { n: 0, at: 0 };
    r.n++;
    r.at = this.clock.now();
    m.set(to, r);
    if (this.session.size > 300) this.session.delete(this.session.keys().next().value);
  }

  /** 讲员今天说过这个词（或者正在讲的经文里有） */
  _heard(word) {
    return this._count(word) > 0 || this.passage.has(word);
  }

  /**
   * 这一段里有哪些词可能是听错的：[{ from, to: [可能是…] }]，最多 4 个。
   * around = 前几段和后面正在说的话（data/mishearings.txt 里 "@ 词" 的条件也看这里）；count = 算进统计（提前翻译时不算）
   */
  suggest(text, { around = '', count = true } = {}) {
    const t = String(text || '');
    const found = new Map(); // from → { to: Map(词 → 分数), at }
    const add = (from, to, score, at) => {
      if (!found.has(from)) found.set(from, { to: new Map(), at });
      const m = found.get(from).to;
      m.set(to, Math.max(m.get(to) || 0, score));
    };
    if (t.replace(CJK_ONLY, '').length < 2) return [];
    const exact = this.glossary.findTerms(t);
    const bounds = wordBoundaries(t);
    // 已经是术语的那几个字不算；两个字的词前后都要在词的边界上，三个字以上的开头在边界上就行
    const locate = (w) => {
      for (let i = t.indexOf(w); i >= 0; i = t.indexOf(w, i + 1)) {
        const end = i + w.length;
        if (exact.some((x) => x.start < end && x.end > i)) continue;
        if (bounds.has(i) && (w.length >= 3 || bounds.has(end))) return i;
      }
      return -1;
    };

    // ① 这一场里翻译引擎自己改对过的
    const now = this.clock.now();
    for (const [from, tos] of this.session) {
      if (!t.includes(from)) continue;
      const at = locate(from);
      if (at < 0) continue;
      for (const [to, r] of tos) if (now - r.at <= KEEP_MS && !t.includes(to)) add(from, to, 3 + Math.min(r.n, 5) / 10, at);
    }
    // ② 以前几场改对过的：这个词今天说过（或者改对过很多次）才提
    for (const r of this.learned) {
      if (!t.includes(r.from) || t.includes(r.to) || !(this._heard(r.to) || r.count >= 3)) continue;
      const at = locate(r.from);
      if (at >= 0) add(r.from, r.to, 2 + Math.min(r.count, 5) / 10, at);
    }
    // ③ 人工整理的
    for (const r of this.table) {
      if (!t.includes(r.from)) continue;
      const near = `${t}\n${around}`;
      const ctx = r.context && r.context.some((w) => near.includes(w));
      if (r.context && !ctx) continue;
      const tos = r.to.filter((w) => ctx || this._heard(w));
      if (!tos.length) continue;
      const at = locate(r.from);
      if (at >= 0) for (const w of tos) add(r.from, w, 2.5, at);
    }
    // ④ 读音很像讲员今天一直在说的词
    this._soundAlike(t, exact, bounds, add, count);

    const list = [...found.entries()].map(([from, v]) => {
      const to = [...v.to.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2);
      return { from, to: to.map((x) => x[0]), score: to[0][1], at: v.at };
    });
    // 短的那个是长的一部分时（"乌鸦" 和 "乌鸦人"）只留长的
    const out = list
      .filter((h) => !list.some((o) => o !== h && o.from.length > h.from.length && o.from.includes(h.from)))
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_HINTS)
      .sort((a, b) => a.at - b.at)
      .map(({ from, to }) => ({ from, to }));
    if (count) {
      this.stats.segments++;
      if (out.length) this.stats.hinted++;
    }
    return out;
  }

  _soundAlike(t, exact, bounds, add, count) {
    const terms = this._terms();
    const hot = [];
    for (const [w, r] of this.said) if (r.n >= 2 && this._count(w)) hot.push([w, r.n]);
    for (const w of this.passage) if (this._count(w) < 2) hot.push([w, 1]);
    if (!hot.length) return;
    const syl = toSyllables(t);
    const conditional = /如果|假如|要是|若是|万一|倘若/.test(t); // "如果你登上山的话"里的"……的话"不是"神的话"
    for (let i = 0; i < t.length; i++) {
      if (!syl[i] || !bounds.has(i)) continue;
      let best = null;
      for (const [w, n] of hot) {
        const ws = terms.get(w);
        if (!ws || (conditional && w.endsWith('的话'))) continue;
        const end = i + ws.length;
        if (end > t.length || !bounds.has(end)) continue;
        const piece = t.slice(i, end);
        if (piece === w || terms.has(piece) || this.common.has(piece)) continue;
        if ((FUNCTION_CHARS.has(piece[0]) && piece[0] !== w[0]) || (FUNCTION_CHARS.has(t[end - 1]) && t[end - 1] !== w[w.length - 1])) continue;
        if (exact.some((x) => x.start < end && x.end > i)) continue;
        let sum = 0;
        let min = 1;
        for (let k = 0; k < ws.length && syl[i + k]; k++) {
          const s = syllableLikeness(syl[i + k], ws[k]);
          sum += s;
          min = Math.min(min, s);
        }
        const avg = sum / ws.length;
        // 说过两次以上的词：读音八成以上像才提；说过很多次的（今天的主题）放宽到七成；只在经文里有、还没说过的要更像
        const need = n >= 8 ? 0.69 : n >= 2 ? (ws.length >= 3 ? 0.76 : 0.8) : 0.88;
        if (avg < need || min < 0.3) continue;
        const score = avg + Math.min(n, 20) / 200;
        if (!best || score > best.score) best = { piece, w, score, n };
      }
      if (!best) continue;
      // 这个词今天说了很多次、比它像的那个词还常见：多半就是讲员要说的
      const seen = (this.pieces.get(best.piece) || 0) + 1;
      if (count) this.pieces.set(best.piece, seen);
      if (seen > 8 && seen * 3 > best.n) continue;
      add(best.piece, best.w, best.score, i);
    }
  }
}

/** 人工整理的"可能听错的词"：自己教会的 my-mishearings.txt（有的话）排在前面，然后是 mishearings.txt。看不懂的行记进 problems */
function readMishearingTable(dataDir, problems = []) {
  const mine = 'my-mishearings.txt';
  return [
    ...parseMishearings(readText(path.join(dataDir, mine)), { onBad: (line, text) => problems.push({ file: mine, line, text: text.slice(0, 40) }) }),
    ...parseMishearings(readText(path.join(dataDir, 'mishearings.txt'))),
  ];
}

/** 用 data/ 里的几个文件建好（服务器和重放、对比工具都用它）；哪个文件没有就当是空的 */
function loadMishearing({ dataDir, glossary, clock }) {
  const { readLearnedPairs } = require('./learn'); // learn.js 也用这里的 soundLikeness：放在函数里，免得互相等
  return new Mishearing({
    glossary,
    clock,
    table: readMishearingTable(dataDir),
    common: parseCommonWords(readText(path.join(dataDir, 'common-words.txt'))),
    learned: [...readLearnedPairs(path.join(dataDir, 'learned-mishearings.txt')).values()],
  });
}

module.exports = { Mishearing, loadMishearing, readMishearingTable, parseMishearings, parseCommonWords, soundLikeness, syllableLikeness };
