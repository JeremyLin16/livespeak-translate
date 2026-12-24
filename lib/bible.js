/**
 * 整本和合本圣经（data/bible-cuv.txt）：讲员读经、引用经文时，不管是不是讲章 / 讲道信息里贴的那几节，
 * 都能认出来是哪一节，然后
 *   ① 按经文原文改正识别错字（"必被刀剑吞没" → 和合本"必被刀剑吞灭"；只改读音相同/相近的字，讲员自己的说法不动）
 *   ② 告诉翻译引擎"这里在念以赛亚书 1:20"，西语用会众那本圣经（NVI / RVR1960）那一节的说法
 *
 * 做法：
 *  - 启动时把 93 万字的经文换成拼音（第一次约 3 秒，之后用缓存文件），按"三个字的读音"建索引
 *  - 一段识别结果 → 用它的三字读音在索引里投票，找出最像的几处 → 在那几处附近做逐字对齐（和读经对照纠正同一套规则，
 *    要求更严：至少对上 8 个字）
 *  - 认出来以后，接下去几段先在这一节后面的几节里找（讲员通常接着往下念），又快又准
 */

const fs = require('fs');
const path = require('path');
const { toSyllables } = require('./glossary');
const { PassageMatcher, pairScore } = require('./passage');

const CJK_RE = /[㐀-鿿]/;
const PUNCT_RE = /[，。！？、；：,.!?;:]/;
const TO_FULL = { ',': '，', '.': '。', '!': '！', '?': '？', ';': '；', ':': '：' };
const CACHE_VERSION = 1;
const POS_BITS = 2 ** 21; // 经文总字数 < 2^21（约 93 万字）
const MAX_OCCURRENCES = 2500; // 太常见的三字读音（"耶和华""的时候"）投票没有意义，跳过

class BibleIndex {
  /**
   * @param {object} o
   * @param {string} [o.file]       data/bible-cuv.txt
   * @param {string} [o.cacheFile]  拼音缓存（没有就重新算，算完写进去）
   * @param {object} [o.log]
   */
  constructor({ file, cacheFile, log = console } = {}) {
    this.file = file || path.join(__dirname, '..', 'data', 'bible-cuv.txt');
    this.cacheFile = cacheFile === undefined ? null : cacheFile;
    this.log = log;
    this.ready = false;
    this.loading = null;
    this.books = new Map(); // 编号 → { zh, es }
    this.text = '';
    this.punct = null; // Uint8Array：每个字后面的标点（0 = 没有）
    this.verseStart = null; // Int32Array：每一节在 text 里的起点
    this.verseRef = null; // Int32Array：书卷*1e6 + 章*1000 + 节
    this.sylCode = null; // Uint16Array：每个字的读音（含声调）在 sylTable 里的编号
    this.fuzzyCode = null; // Uint16Array：近音归并后的读音编号（建索引、投票用）
    this.sylTable = [];
    this.fuzzyIds = new Map();
    this.sorted = null; // Float64Array：三字读音 key * 2^21 + 位置，排好序
  }

  /** 同步加载（测试、模拟工具用）。返回 this；文件不存在时 ready 仍是 false */
  loadSync() {
    if (this.ready) return this;
    const raw = this._readFile();
    if (!raw) return this;
    this._parse(raw);
    if (!this._loadCache()) {
      this._computeSyllables(0, this.verseStart.length);
      this._saveCache();
    }
    this._buildIndex();
    this.ready = true;
    return this;
  }

  /** 后台加载（服务器用）：分批计算，不会让服务器卡住好几秒 */
  load() {
    if (this.ready) return Promise.resolve(this);
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const raw = this._readFile();
      if (!raw) return this;
      const started = Date.now();
      this._parse(raw);
      if (!this._loadCache()) {
        const n = this.verseStart.length;
        for (let v = 0; v < n; v += 1500) {
          this._computeSyllables(v, Math.min(n, v + 1500));
          await new Promise((r) => setImmediate(r));
        }
        this._saveCache();
      }
      this._buildIndex();
      this.ready = true;
      this.log.log(`[圣经] 和合本已载入：${this.verseStart.length} 节，${this.text.length} 字（${((Date.now() - started) / 1000).toFixed(1)} 秒）`);
      return this;
    })().catch((e) => {
      this.log.warn(`[圣经] 载入失败（读经纠错只用讲道信息、讲章里的经文）：${e.message}`);
      return this;
    });
    return this.loading;
  }

  _readFile() {
    try {
      return fs.readFileSync(this.file, 'utf8');
    } catch {
      return '';
    }
  }

  _parse(raw) {
    const starts = [];
    const refs = [];
    const chars = [];
    const punct = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith('#')) {
        const m = /^#book\t(\d+)\t([^\t]+)\t([^\t]+)/.exec(line);
        if (m) this.books.set(Number(m[1]), { zh: m[2], es: m[3] });
        continue;
      }
      const parts = line.split('\t');
      if (parts.length < 4) continue;
      const b = Number(parts[0]);
      const c = Number(parts[1]);
      const v = Number(parts[2]);
      // 诗篇的标题"（大卫的诗。）"讲员几乎不念，不放进去
      const verse = parts[3].replace(/（[^）]*）/g, '');
      starts.push(chars.length);
      refs.push(b * 1e6 + c * 1000 + v);
      for (const ch of verse) {
        if (CJK_RE.test(ch)) {
          chars.push(ch);
          punct.push(0);
        } else if (PUNCT_RE.test(ch) && chars.length && !punct[chars.length - 1]) {
          punct[chars.length - 1] = encodePunct(TO_FULL[ch] || ch);
        }
      }
      // 一节结束：原文没有标点时当作逗号（读经时节与节之间也是一个停顿）
      if (chars.length && !punct[chars.length - 1]) punct[chars.length - 1] = encodePunct('，');
    }
    this.text = chars.join('');
    this.punct = Uint8Array.from(punct);
    this.verseStart = Int32Array.from(starts);
    this.verseRef = Int32Array.from(refs);
  }

  _computeSyllables(fromVerse, toVerse) {
    if (!this.sylCode) {
      this.sylCode = new Uint16Array(this.text.length);
      this.fuzzyCode = new Uint16Array(this.text.length);
    }
    const ids = this._sylIds || (this._sylIds = new Map(this.sylTable.map((s, i) => [`${s.base}${s.tone}`, i])));
    for (let v = fromVerse; v < toVerse; v++) {
      const a = this.verseStart[v];
      const b = v + 1 < this.verseStart.length ? this.verseStart[v + 1] : this.text.length;
      const syl = toSyllables(this.text.slice(a, b));
      for (let i = 0; i < syl.length; i++) {
        const s = syl[i];
        if (!s) continue;
        const key = `${s.base}${s.tone}`;
        let id = ids.get(key);
        if (id === undefined) {
          id = this.sylTable.length;
          this.sylTable.push({ base: s.base, tone: s.tone, fuzzy: s.fuzzy });
          ids.set(key, id);
        }
        this.sylCode[a + i] = id + 1; // 0 = 没有读音
        this.fuzzyCode[a + i] = this._fuzzyId(s.fuzzy);
      }
    }
  }

  _fuzzyId(f) {
    let id = this.fuzzyIds.get(f);
    if (id === undefined) {
      id = this.fuzzyIds.size + 1;
      this.fuzzyIds.set(f, id);
    }
    return id;
  }

  _loadCache() {
    if (!this.cacheFile) return false;
    try {
      const st = fs.statSync(this.file);
      const meta = JSON.parse(fs.readFileSync(`${this.cacheFile}.json`, 'utf8'));
      if (meta.version !== CACHE_VERSION || meta.size !== st.size || meta.mtime !== Math.round(st.mtimeMs) || meta.chars !== this.text.length) return false;
      const buf = fs.readFileSync(this.cacheFile);
      if (buf.length !== this.text.length * 2) return false;
      this.sylTable = meta.table;
      this.sylCode = new Uint16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
      this.fuzzyCode = new Uint16Array(this.text.length);
      for (let i = 0; i < this.sylCode.length; i++) {
        const c = this.sylCode[i];
        if (c) this.fuzzyCode[i] = this._fuzzyId(this.sylTable[c - 1].fuzzy);
      }
      return true;
    } catch {
      return false;
    }
  }

  _saveCache() {
    if (!this.cacheFile) return;
    try {
      const st = fs.statSync(this.file);
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      fs.writeFileSync(this.cacheFile, Buffer.from(this.sylCode.buffer, this.sylCode.byteOffset, this.sylCode.byteLength));
      fs.writeFileSync(`${this.cacheFile}.json`, JSON.stringify({ version: CACHE_VERSION, size: st.size, mtime: Math.round(st.mtimeMs), chars: this.text.length, table: this.sylTable }));
    } catch (e) {
      this.log.warn(`[圣经] 拼音缓存写不进去（不影响使用，下次启动会再算一次）：${e.message}`);
    }
  }

  _buildIndex() {
    const f = this.fuzzyCode;
    const F = this.fuzzyIds.size + 2;
    this.F = F;
    const n = Math.max(0, f.length - 2);
    const arr = new Float64Array(n);
    let k = 0;
    for (let i = 0; i < n; i++) {
      if (!f[i] || !f[i + 1] || !f[i + 2]) continue;
      arr[k++] = ((f[i] * F + f[i + 1]) * F + f[i + 2]) * POS_BITS + i;
    }
    this.sorted = arr.slice(0, k).sort();
  }

  /** 三字读音 key 在索引里的范围 [lo, hi) */
  _range(key) {
    const lo = lowerBound(this.sorted, key * POS_BITS);
    const hi = lowerBound(this.sorted, (key + 1) * POS_BITS);
    return [lo, hi];
  }

  /** 经文里 [from, to) 这一段：给读经对照纠正用（文字、每个字后面的标点、读音） */
  slice(from, to) {
    const a = Math.max(0, from);
    const b = Math.min(this.text.length, to);
    const punctAfter = [];
    const syl = [];
    for (let i = a; i < b; i++) {
      punctAfter.push(this.punct[i] ? decodePunct(this.punct[i]) : '');
      const c = this.sylCode[i];
      syl.push(c ? this.sylTable[c - 1] : null);
    }
    return { from: a, to: b, text: this.text.slice(a, b), punctAfter, syl };
  }

  /** 一整卷书的经文（不带标点）：书卷名（"约书亚记"）→ 文字；没有这卷书、还没载入好时是 '' */
  bookText(zh) {
    if (!this.ready) return '';
    if (!zh) return this.text; // 不写书卷名 = 整本
    if (!this._bookRanges) {
      const ids = new Map([...this.books].map(([id, b]) => [b.zh, id]));
      const first = new Map();
      const last = new Map();
      for (let v = 0; v < this.verseRef.length; v++) {
        const b = Math.floor(this.verseRef[v] / 1e6);
        if (!first.has(b)) first.set(b, v);
        last.set(b, v);
      }
      this._bookRanges = new Map();
      for (const [name, id] of ids) {
        if (!first.has(id)) continue;
        const [a] = this.verseRange(first.get(id));
        const [, b] = this.verseRange(last.get(id));
        this._bookRanges.set(name, [a, b]);
      }
    }
    const r = this._bookRanges.get(zh);
    return r ? this.text.slice(r[0], r[1]) : '';
  }

  /**
   * "士师记" + "6:1-16" → 这几节的范围 [v1, v2]（控制端选的"今天讲的经文"，4.13）。章节写法见 parseVerseSpec；
   * 没写章节 = 整卷书；书卷不认识、章节超出范围时返回 null
   */
  findPassage(zh, spec = '') {
    if (!this.verseRef || !zh) return null;
    const id = [...this.books].find(([, b]) => b.zh === zh);
    if (!id) return null;
    const want = String(spec || '').trim() ? parseVerseSpec(spec) : { c1: 1, v1: 1, c2: 999, v2: 999 };
    if (!want) return null;
    const lo = id[0] * 1e6 + want.c1 * 1000 + want.v1;
    const hi = id[0] * 1e6 + want.c2 * 1000 + want.v2;
    const a = lowerBound(this.verseRef, lo);
    const b = lowerBound(this.verseRef, hi + 1) - 1;
    return b >= a && this.verseRef[a] <= hi ? [a, b] : null;
  }

  /** 第 v 节（编号从 0 开始）的起止位置 */
  verseRange(v) {
    const a = this.verseStart[v];
    const b = v + 1 < this.verseStart.length ? this.verseStart[v + 1] : this.text.length;
    return [a, b];
  }

  /** 位置 pos 在第几节（编号从 0 开始） */
  verseAt(pos) {
    let lo = 0;
    let hi = this.verseStart.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.verseStart[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** [from, to) 这一段经文是哪几节：{ zh: '以赛亚书 1:16-17', es: 'Isaías 1:16-17', text: 这几节的经文（带标点） } */
  describe(from, to) {
    const v1 = this.verseAt(from);
    const v2 = this.verseAt(Math.max(from, to - 1));
    const r1 = splitRef(this.verseRef[v1]);
    const r2 = splitRef(this.verseRef[v2]);
    const book = this.books.get(r1.b) || { zh: `第${r1.b}卷`, es: `Libro ${r1.b}` };
    let range = `${r1.c}:${r1.v}`;
    if (v2 !== v1) range += r2.c === r1.c ? `-${r2.v}` : `-${r2.c}:${r2.v}`;
    let text = '';
    for (let v = v1; v <= v2; v++) {
      const [a, b] = this.verseRange(v);
      for (let i = a; i < b; i++) text += this.text[i] + (this.punct[i] ? decodePunct(this.punct[i]) : '');
    }
    return { zh: `${book.zh} ${range}`, es: `${book.es} ${range}`, text, verses: [v1, v2] };
  }

  /**
   * 这段识别文字最像经文的哪几处：返回候选位置（经文里的大致起点），票数从高到低，最多 limit 个。
   * 每个候选还带着它在第几节，方便判断两个候选是不是其实是同一处。
   */
  candidates(text, { limit = 3, prefer = null } = {}) {
    if (!this.ready) return [];
    const cjk = Array.from(text).filter((ch) => CJK_RE.test(ch)).join('');
    if (cjk.length < 6) return [];
    const syl = toSyllables(cjk);
    const codes = syl.map((s) => (s ? this.fuzzyIds.get(s.fuzzy) || 0 : 0));
    const votes = new Map(); // 对角线（经文位置 - 识别文字里的位置）按 4 个字一格归并 → 票数
    const rare = new Map(); // 同一格里"不常见"的三字读音（整本圣经里出现不到 300 次）投了几票
    let usable = 0;
    for (let i = 0; i + 2 < codes.length; i++) {
      if (!codes[i] || !codes[i + 1] || !codes[i + 2]) continue;
      const key = (codes[i] * this.F + codes[i + 1]) * this.F + codes[i + 2];
      const [lo, hi] = this._range(key);
      if (hi <= lo) continue;
      usable++;
      if (hi - lo > MAX_OCCURRENCES) continue;
      const seen = new Set();
      const isRare = hi - lo <= 300;
      for (let k = lo; k < hi; k++) {
        const pos = this.sorted[k] % POS_BITS;
        const cell = Math.floor((pos - i) / 4);
        if (seen.has(cell)) continue;
        seen.add(cell);
        votes.set(cell, (votes.get(cell) || 0) + 1);
        if (isRare) rare.set(cell, (rare.get(cell) || 0) + 1);
      }
    }
    if (!usable) return [];
    // 相邻两格合起来算（讲员多说、少说一两个字时对角线会偏一点）
    const scored = [];
    for (const [cell, n] of votes) {
      const total = n + (votes.get(cell + 1) || 0) * 0.5 + (votes.get(cell - 1) || 0) * 0.5;
      const specific = (rare.get(cell) || 0) + (rare.get(cell + 1) || 0) + (rare.get(cell - 1) || 0);
      // 只靠"耶和华说的""我们的神"这类到处都有的说法对上的不算（讲员自己说话时也常这么说）
      if (specific < 2) continue;
      // 好几处经文一模一样时（"行耶和华眼中看为恶的事"在圣经里有几十处）：先看今天选的那一段（4.13）
      scored.push({ cell, votes: n, score: total + (prefer ? prefer(Math.max(0, cell * 4)) : 0) });
    }
    scored.sort((a, b) => b.score - a.score);
    const minVotes = Math.max(3, Math.ceil((cjk.length - 2) * 0.3));
    const out = [];
    for (const c of scored) {
      if (c.votes < minVotes) break;
      if (out.some((o) => Math.abs(o.cell - c.cell) <= 3)) continue;
      out.push({ start: Math.max(0, c.cell * 4), votes: c.votes });
      if (out.length >= limit) break;
    }
    return out;
  }
}

/**
 * 读经对照（整本圣经版）：手上有一个"现在大概在念哪里"的窗口（认出来的那一节前后），
 * 用 PassageMatcher 在窗口里对齐、纠错、给断句标点；窗口里对不上了，再到整本圣经里找。
 */
class BibleMatcher {
  constructor(index) {
    this.index = index;
    this.matcher = new PassageMatcher();
    this.matcher.guardUnlike = true;
    this.window = null; // { from, to, misses }
    this.lastFind = new Map(); // 文字 → 找到的窗口（同一段文字不重复到整本圣经里找）
    this.prefer = null; // (位置) => 加几票：今天选的经文优先（见 setPreferred）
  }

  /** 今天选的经文 verses = [v1, v2]（没写章节时是整卷书）：别处有一模一样的话时，算是在念这里的。null = 没有选 */
  setPreferred(verses) {
    this.lastFind.clear();
    if (!verses) {
      this.prefer = null;
      return;
    }
    const from = this.index.verseRange(verses[0])[0];
    const to = this.index.verseRange(verses[1])[1];
    this.prefer = (pos) => (pos >= from - 4 && pos < to ? 1.5 : 0);
  }

  get ready() {
    return Boolean(this.index && this.index.ready);
  }

  /** 现在有没有正在念的窗口（断句、"字稳定"判断才用它，不会每个中间结果都去整本圣经里找） */
  get active() {
    return Boolean(this.window && this.matcher.active);
  }

  _setWindow(from, to) {
    const s = this.index.slice(from, to);
    this.matcher.setPassage(s.text, s.punctAfter, s.syl);
    this.window = { from: s.from, to: s.to, misses: 0 };
  }

  /**
   * 这段文字是不是在念经文：先在当前窗口里对齐；对不上再到整本圣经里找（要求更严）。
   * 找到时窗口换到那一节前后。返回 PassageMatcher 的对齐结果（或 null）。
   */
  _locate(text) {
    if (!this.ready || !text) return null;
    if (this.active) {
      const al = this.matcher._alignCached(text);
      if (al) return al;
    }
    if (this.lastFind.has(text)) {
      const w = this.lastFind.get(text);
      if (!w) return null;
      if (!this.window || this.window.from !== w.from) this._setWindow(w.from, w.to);
      return this.matcher._alignCached(text);
    }
    const found = this._find(text);
    this.lastFind.set(text, found ? { from: found.from, to: found.to } : null);
    if (this.lastFind.size > 64) this.lastFind.delete(this.lastFind.keys().next().value);
    if (!found) return null;
    this._setWindow(found.from, found.to);
    return this.matcher._alignCached(text);
  }

  /** 整本圣经里找：候选位置附近逐字对齐，要至少对上 8 个字、六成以上完全相同 */
  _find(text) {
    const cands = this.index.candidates(text, { limit: 3, prefer: this.prefer });
    let best = null;
    const probe = new PassageMatcher();
    for (const c of cands) {
      const n = text.length;
      const from = Math.max(0, c.start - 12);
      const to = Math.min(this.index.text.length, c.start + n + 24);
      const s = this.index.slice(from, to);
      probe.setPassage(s.text, s.punctAfter, s.syl);
      const al = probe._align(text);
      if (!al) continue;
      const st = alignStats(al, s.text, s.syl);
      if (st.passageLen < 8 || st.same < 6 || st.identity < 0.6 || st.content < 3) continue;
      // 有读音完全不像的字（"你为什么没有帮我"对"你为什么没有与我同去呢"）：讲员自己在说话、碰巧和经文很像。短的不算
      if (st.unlike > 0 && st.passageLen < 10) continue;
      if (!best || al.score > best.score) best = { score: al.score, abs: from + al.lastY + 1, first: from + st.firstY };
    }
    if (!best) return null;
    // 窗口：认出来的那一节的前一节 → 后面大约 8 节（讲员通常接着往下念）
    const v1 = this.index.verseAt(best.first);
    const [a] = this.index.verseRange(Math.max(0, v1 - 1));
    const vEnd = Math.min(this.index.verseStart.length - 1, v1 + 8);
    const [, b] = this.index.verseRange(vEnd);
    return { from: a, to: Math.min(b, a + 1500) };
  }

  /** 纠错：{ text, changes, ref }；ref = 念的是哪几节（给翻译引擎） */
  correct(text) {
    const al = this._locate(text);
    if (!al) return { text, changes: [], ref: null };
    const r = this.matcher.correct(text);
    const ref = this._describe(al);
    return { text: r.text, changes: r.changes.map((c) => ({ ...c, kind: 'bible', ref: ref ? ref.zh : undefined })), ref };
  }

  /** 这段文字念的是哪几节（不改字） */
  refFor(text) {
    const al = this._locate(text);
    return al ? this._describe(al) : null;
  }

  _describe(al) {
    const ys = al.path.filter(([, y]) => y >= 0).map(([, y]) => y);
    if (!ys.length || !this.window) return null;
    return this.index.describe(this.window.from + Math.min(...ys), this.window.from + Math.max(...ys) + 1);
  }

  marks(text) {
    return this.active ? this.matcher.marks(text) : null;
  }

  confirmedRun(text) {
    return this.active ? this.matcher.confirmedRun(text) : null;
  }

  /** 每切下一段调用一次：对上了 → 记住念到哪里；连着几段都没对上 → 收起窗口 */
  observe(text) {
    if (!this.active) return;
    const al = this.matcher._alignCached(text);
    this.matcher.observe(text);
    if (al) this.window.misses = 0;
    else if (++this.window.misses >= 4) {
      this.window = null;
      this.matcher.setPassage('', [], []);
    }
  }
}

// 讲员自己说话时也满口都是的字（"就是耶和华说的，所以…"）：认经文时，除了这些字以外至少还要对上 3 个字
const COMMON = new Set('的了是在我你他她它们这那就也都和与说所以因为但而且神主耶和华上帝一个不有人要会能来去到对着把被给从向为之其乃又将必呢吗吧啊'.split(''));

/**
 * 章节的写法 → { c1, v1, c2, v2 }；看不懂返回 null。
 *   6（整章）  6-8（几章）  6:1-16  6:1-7:25  6:11  第六章1到16节  六章十一节
 */
function parseVerseSpec(spec) {
  const DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const han = (t) => {
    let total = 0;
    let cur = 0;
    for (const ch of t) {
      if (ch === '百') { total += (cur || 1) * 100; cur = 0; } else if (ch === '十') { total += (cur || 1) * 10; cur = 0; } else cur = DIGIT[ch];
    }
    return total + cur;
  };
  const t = String(spec || '')
    .replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0))
    .replace(/[零〇一二两三四五六七八九十百]+/g, (m) => String(han(m)))
    .replace(/[：.]/g, ':')
    .replace(/[–—－~～到至]/g, '-')
    .replace(/[第\s节]/g, '')
    .replace(/[章篇]/g, ':')
    .replace(/:(?=-|$)/g, '');
  const m = /^(\d{1,3})(?::(\d{1,3}))?(?:-(\d{1,3})(?::(\d{1,3}))?)?$/.exec(t);
  if (!m) return null;
  const [c1, v1, x, y] = [m[1], m[2], m[3], m[4]].map((n) => (n === undefined ? null : Number(n)));
  let r;
  if (x === null) r = { c1, v1: v1 === null ? 1 : v1, c2: c1, v2: v1 === null ? 999 : v1 }; //        6 / 6:11
  else if (y !== null) r = { c1, v1: v1 === null ? 1 : v1, c2: x, v2: y }; //                              6:1-7:25
  else if (v1 !== null) r = { c1, v1, c2: c1, v2: x }; //                                                  6:1-16
  else r = { c1, v1: 1, c2: x, v2: 999 }; //                                                               6-8
  return r.c1 >= 1 && r.v1 >= 1 && r.c2 * 1000 + r.v2 >= r.c1 * 1000 + r.v1 ? r : null;
}

function alignStats(al, passage, syl = []) {
  const pairs = al.path.filter(([x, y]) => x >= 0 && y >= 0);
  const unlike = pairs.filter(([x, y]) => al.a[x] !== passage[y] && pairScore(al.a[x], passage[y], al.sa[x], syl[y]) < 0).length;
  const sameChars = pairs.filter(([x, y]) => al.a[x] === passage[y]).map(([x]) => al.a[x]);
  const ys = al.path.filter(([, y]) => y >= 0).map(([, y]) => y);
  return {
    pairs: pairs.length,
    same: sameChars.length,
    content: sameChars.filter((ch) => !COMMON.has(ch)).length,
    identity: pairs.length ? sameChars.length / pairs.length : 0,
    passageLen: ys.length,
    firstY: ys.length ? Math.min(...ys) : 0,
    unlike,
  };
}

function lowerBound(arr, v) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function splitRef(r) {
  return { b: Math.floor(r / 1e6), c: Math.floor((r % 1e6) / 1000), v: r % 1000 };
}

const PUNCT_CODES = ['', '，', '。', '！', '？', '、', '；', '：'];
function encodePunct(p) {
  const i = PUNCT_CODES.indexOf(p);
  return i > 0 ? i : 1;
}
function decodePunct(c) {
  return PUNCT_CODES[c] || '';
}

// 同一个进程里只载入一次（模拟工具一次跑好几遍流水线时共用）
const shared = new Map();
/**
 * 拿到整本圣经的索引。sync = true 时当场载入（模拟、测试）；否则后台载入，载入好之前 ready 是 false（服务器）。
 * dataDir = data 文件夹；拼音缓存放在 data/.cache/ 里
 */
function loadBible({ dataDir, sync = false, log = console } = {}) {
  const dir = dataDir || path.join(__dirname, '..', 'data');
  const file = path.join(dir, 'bible-cuv.txt');
  if (!fs.existsSync(file)) return null;
  let idx = shared.get(file);
  if (!idx) {
    idx = new BibleIndex({ file, cacheFile: path.join(dir, '.cache', 'bible-syllables.bin'), log });
    shared.set(file, idx);
  }
  if (sync) idx.loadSync();
  else idx.load();
  return idx;
}

module.exports = { parseVerseSpec, BibleIndex, BibleMatcher, loadBible };
