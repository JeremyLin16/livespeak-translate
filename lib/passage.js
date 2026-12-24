/**
 * 读经对照纠正：控制端"今日讲道信息"里贴上当天的经文（和合本原文）后，
 * 讲员（或同工）读经、引用经文时，识别出来的同音错字会按经文原文自动改正，例如
 *   "不要被人屈服的话欺哄因这些事神的愤怒必淋到那被逆之子"
 *   → "不要被人虚浮的话欺哄因这些事神的忿怒必临到那悖逆之子"
 *
 * 做法：把这一段识别结果和经文做"局部对齐"（读音相同/相近的字也算匹配），只有在
 *   · 对上的经文至少 6 个字
 *   · 至少六成的字完全相同
 *   · 不同的字读音都相同或很接近（不是讲员在说别的话）
 *   · 几乎没有多字、漏字
 * 时才改，改的范围也只限于对上的那一段，而且只改错字：讲员多说、少说的字保持原样。
 * 讲员自己发挥、改写经文时不会被"改回"经文。
 */

const { toSyllables } = require('./glossary');

const CJK_RE = /[㐀-鿿]/;

const INITIAL_RE = /^(zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])/;

/** 读音比较：相同 2 分；近音 1 分；韵母相同（"死/子"、"刚/当"）0 分；完全不像 -3 分 */
function syllableScore(a, b) {
  if (!a || !b) return 0;
  if (a.base === b.base) return 2;
  if (a.fuzzy === b.fuzzy) return 1;
  // 韵母（去掉声母）只算一次，存在读音对象上：讲章模式下经文有几千字，每次比对要比几十万次
  const fa = a.fin === undefined ? (a.fin = a.base.replace(INITIAL_RE, '')) : a.fin;
  const fb = b.fin === undefined ? (b.fin = b.base.replace(INITIAL_RE, '')) : b.fin;
  if (fa && fa === fb) return 0;
  return -3;
}

// 的、地、得：讲员说的时候读音一样，识别结果和和合本（"确实的说"）常常写法不同，当作读音相同
const DE = new Set('的地得'.split(''));

/** 两个字的比对分数：字相同 3 分，其余按读音（见 syllableScore） */
function pairScore(ac, bc, sa, sb) {
  if (ac === bc) return 3;
  if (DE.has(ac) && DE.has(bc)) return 2;
  return syllableScore(sa, sb);
}

const PUNCT_CHARS_RE = /[，。！？、；：,.!?;:]/;
// 读音完全不像的替换里，原来是这些字的（"他只是人，他不是神"的"他"、"放在你口中"的"在"、"新的跟旧的"的"跟"）：
// 多半是讲员自己的说法，不是识别错字
const PLAIN_WORDS = new Set('他她它祂我你们的了在是不并也就都又而和与及或把被给向对从到上下来去说要会能将使让叫跟同什么怎'.split(''));
const PARTICLES = new Set('呢啊吧吗嘛哈呀啦哦喔了的'.split(''));
const TO_FULL = { ',': '，', '.': '。', '!': '！', '?': '？', ';': '；', ':': '：' };

class PassageMatcher {
  constructor() {
    this.passage = '';
    this.syl = [];
    this.punctAfter = [];
    this.cache = new Map();
    // 正在读经：上一段刚对上经文的哪里（读到哪个字）。下一段接着往下读时放宽一点（见 _align）
    this.recent = null; // { end, ttl }
    // 整本圣经用（lib/bible.js）：讲员常常引经文时用自己的说法——读音完全不像的替换里只要有一个是"他、在、不"这类常用字，
    // 就当作讲员的说法，这一段只改读音相同/相近的字
    this.guardUnlike = false;
  }

  /**
   * 从"今日讲道信息"里取出经文：含有至少 8 个汉字的行（去掉标点、节号），连成一整段。
   * 同时记下经文原文里每个字后面的标点（读经时按经文的标点断句）。
   */
  setText(info) {
    const lines = String(info || '')
      .split(/\r?\n/)
      .filter((line) => !/^\s*[^=＝]{1,30}[=＝]/.test(line)) // "中文=Español" 术语行不算经文
      .filter((line) => !/^\s*(题目|主题|标题|讲题|讲员|讲者|讲道人|日期|系列|诗歌)\s*[：:]/.test(line)) // 题目、讲员这些行也不算
      .filter((line) => (line.match(/[\u3400-\u9fff]/g) || []).length >= 8);
    let passage = '';
    const punctAfter = [];
    for (const line of lines) {
      const start = passage.length;
      for (const ch of line) {
        if (CJK_RE.test(ch)) {
          passage += ch;
          punctAfter.push('');
        } else if (PUNCT_CHARS_RE.test(ch) && passage.length > start && !punctAfter[passage.length - 1]) {
          punctAfter[passage.length - 1] = TO_FULL[ch] || ch;
        }
      }
      // 一行经文结束（下一节开始）：原文没有标点时当作逗号
      if (passage.length > start && !punctAfter[passage.length - 1]) punctAfter[passage.length - 1] = '，';
    }
    this.passage = passage;
    this.punctAfter = punctAfter;
    this.syl = this.passage ? toSyllables(this.passage) : [];
    this.recent = null;
    this.cache.clear();
  }

  /** 直接给一段经文（整本圣经里的一段，见 lib/bible.js）：文字、每个字后面的标点、读音（省略时现算） */
  setPassage(passage, punctAfter = [], syl = null) {
    this.passage = String(passage || '');
    this.punctAfter = Array.from({ length: this.passage.length }, (_, i) => punctAfter[i] || '');
    this.syl = syl && syl.length === this.passage.length ? syl : this.passage ? toSyllables(this.passage) : [];
    this.recent = null;
    this.cache.clear();
  }

  get active() {
    return this.passage.length >= 8;
  }

  /** 这段文字是不是在念这里的经文（对得上就算，不管要不要改字） */
  matches(text) {
    return Boolean(this._alignCached(text));
  }

  /** 经文按原文标点拆成的短句（给语音识别当热词用） */
  clauses() {
    const out = [];
    let cur = '';
    for (let i = 0; i < this.passage.length; i++) {
      cur += this.passage[i];
      if (this.punctAfter[i]) {
        out.push(cur);
        cur = '';
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  /**
   * 这段识别文字里和经文对得上的部分，按经文原文的标点给出断句位置：
   * { marks: Map<位置, 标点>, start, end }（位置 i 表示第 i 个字之后）；对不上时返回 null。
   * 断句器用它在读经时按"经文的逗号句号"切，而不是按标点模型猜的位置切。
   */
  marks(text) {
    const al = this._alignCached(text);
    if (!al) return null;
    const m = new Map();
    for (const [x, y] of al.path) {
      if (x < 0 || y < 0) continue;
      const p = this.punctAfter[y];
      if (p) m.set(al.idx[x] + 1, p);
    }
    return { marks: m, start: al.startPos, end: al.endPos };
  }

  /**
   * 读经时，识别结果里和经文对得上的那一串字（中间没有多字、少字，每个字都是原文或读音相同/相近）：
   * { start, end }（在 text 里的位置）。这些字以后就算识别引擎再改，也会按经文改正，所以断句器不用再等它们"稳定"。
   */
  confirmedRun(text) {
    const al = this._alignCached(text);
    if (!al) return null;
    const { path, idx, a } = al;
    const b = this.passage;
    let best = null;
    let cur = null;
    for (const [x, y] of path) {
      const good = x >= 0 && y >= 0 && pairScore(a[x], b[y], al.sa[x], this.syl[y]) >= 1;
      if (good) {
        if (!cur) cur = { from: x, to: x };
        else cur.to = x;
        if (!best || cur.to - cur.from > best.to - best.from) best = { ...cur };
      } else {
        cur = null;
      }
    }
    if (!best || best.to - best.from < 3) return null;
    return { start: idx[best.from], end: idx[best.to] + 1 };
  }

  _alignCached(text) {
    if (!this.active || !text) return null;
    if (this.cache.has(text)) return this.cache.get(text);
    const al = this._align(text);
    this.cache.set(text, al);
    if (this.cache.size > 64) this.cache.delete(this.cache.keys().next().value);
    return al;
  }

  /**
   * following = 这一段后面讲员已经接着说出来的字（还没切下来的部分）。4.8：段切得短了，读经时识别错的字
   * 常常正好落在一段的最后一个字（"必被刀剑吞没 | 这是耶和华亲口说的"）：只看这一段时，最后一个字读音不像就不敢改；
   * 后面的字正好接着经文往下念时，说明它在经文中间，照样改（只改这一段里的字，后面的字等它自己那一段再改）
   * @returns {{ text: string, changes: Array<{from,to,kind}> }}
   */
  correct(text, { following = '' } = {}) {
    if (!this.active || !text) return { text, changes: [] };
    let al = this._align(text);
    const nText = [...text].filter((ch) => CJK_RE.test(ch)).length;
    const tail = String(following || '').replace(/[^㐀-鿿]/g, '');
    if (tail.length >= 2 && nText >= 4) {
      const wide = this._align(text + tail);
      // 连着后面的字一起对上了经文，而且这一段的最后一个字在对上的范围里：用它（只取这一段的部分）
      if (wide && wide.path.some(([x]) => x === nText - 1) && wide.path.some(([x]) => x >= nText)) {
        const path = wide.path.filter(([x]) => x < nText);
        const pairs = path.filter(([x, y]) => x >= 0 && y >= 0);
        const subs = pairs.filter(([x, y]) => wide.a[x] !== this.passage[y]).length;
        if (pairs.length && subs >= (al ? al.subs : 0)) {
          const xs = path.filter(([x]) => x >= 0).map(([x]) => x);
          al = {
            ...wide,
            path,
            idx: wide.idx.filter((i) => i < text.length),
            subs,
            startPos: wide.idx[xs[0]],
            endPos: wide.idx[xs[xs.length - 1]] + 1,
          };
        }
      }
    }
    if (!al || al.subs === 0) return { text, changes: [] };
    const { path, idx, a, sa, startPos, endPos } = al;
    const b = this.passage;
    const unlike = (x, y) => x >= 0 && y >= 0 && pairScore(a[x], b[y], sa[x], this.syl[y]) < 0;
    const keepUnlike = this.guardUnlike && path.some(([x, y]) => unlike(x, y) && PLAIN_WORDS.has(a[x]));
    // 按对齐结果重写这一段：只把对上的错字换成经文原文。
    // 讲员多说的字保留、少说的字也不补——那是讲员自己的说法（"因为他们在暗中所行的"不改成经文的"因为他们暗中所行的"）
    let out = '';
    for (const [x, y] of path) {
      if (x < 0) continue;
      out += y >= 0 && !(keepUnlike && unlike(x, y)) ? b[y] : a[x];
      // 原文里这个字后面如果紧跟着标点，保留下来
      let k = idx[x] + 1;
      while (k < endPos && !CJK_RE.test(text[k])) {
        out += text[k];
        k++;
      }
    }
    const from = text.slice(startPos, endPos);
    const corrected = text.slice(0, startPos) + out + text.slice(endPos);
    if (corrected === text) return { text, changes: [] };
    return { text: corrected, changes: [{ from, to: out, kind: 'passage' }] };
  }

  /**
   * 一段定稿以后告诉这里（流水线每切下一段调用一次）：这段对上了经文 → 记住读到了哪里，
   * 下一段如果正好接着往下读，对齐的要求放宽一点（读经时识别错字多，"砍伐相柏术又用做术"这样一半是错字的也能改对）；
   * 连着几段都没对上 → 不再放宽。
   */
  observe(text) {
    if (!this.active || !text) return;
    const al = this._align(text);
    const before = this.recent;
    if (al) this.recent = { end: al.lastY + 1, ttl: 3 };
    else if (this.recent && --this.recent.ttl <= 0) this.recent = null;
    if (before !== this.recent) this.cache.clear();
  }

  /** 把这段文字和经文做局部对齐；对不上（不像是在读经）时返回 null */
  _align(text) {
    const global = this._alignIn(text, 0, this.passage.length, false);
    if (!this.recent) return global;
    // 正在读经：也在"刚才读到的地方往后一点"找，要求放宽。两个都找到时取对得更好的那个（一样好时取接着读的这一处）
    const from = Math.max(0, this.recent.end - 12);
    const to = Math.min(this.passage.length, this.recent.end + 90);
    const near = this._alignIn(text, from, to, true);
    if (!near) return global;
    if (global && global.score > near.score) return global;
    return near;
  }

  _alignIn(text, from, to, continuing) {
    // 只拿汉字出来对齐，记住每个汉字在原文里的位置
    const idx = [];
    for (let i = 0; i < text.length; i++) if (CJK_RE.test(text[i])) idx.push(i);
    const a = idx.map((i) => text[i]).join('');
    if (a.length < 6) return null;
    const sa = toSyllables(a);
    const b = this.passage.slice(from, to);
    const sb = this.syl.slice(from, to);
    const n = a.length;
    const m = b.length;

    // Smith-Waterman 局部对齐
    const GAP = -3;
    const H = Array.from({ length: n + 1 }, () => new Float32Array(m + 1));
    let best = 0;
    let bi = 0;
    let bj = 0;
    for (let i = 1; i <= n; i++) {
      for (let j = 1; j <= m; j++) {
        const s = pairScore(a[i - 1], b[j - 1], sa[i - 1], sb[j - 1]);
        const v = Math.max(0, H[i - 1][j - 1] + s, H[i - 1][j] + GAP, H[i][j - 1] + GAP);
        H[i][j] = v;
        // 分数相同时取更靠后的结尾：句末那个读音只有韵母相同的字（"之死"→"之子"）也包括进来
        if (v > best || (v === best && v > 0 && i > bi)) {
          best = v;
          bi = i;
          bj = j;
        }
      }
    }
    if (best < (continuing ? 10 : 18)) return null;

    // 回溯得到对齐路径
    const path = [];
    let i = bi;
    let j = bj;
    while (i > 0 && j > 0 && H[i][j] > 0) {
      const s = pairScore(a[i - 1], b[j - 1], sa[i - 1], sb[j - 1]);
      if (H[i][j] === H[i - 1][j - 1] + s) {
        path.push([i - 1, j - 1]);
        i--;
        j--;
      } else if (H[i][j] === H[i - 1][j] + GAP) {
        path.push([i - 1, -1]);
        i--;
      } else {
        path.push([-1, j - 1]);
        j--;
      }
    }
    path.reverse();
    // 结尾那个"只有韵母相同"的字：只有它正好是这段话的最后一个字时才算进来（"之死"→"之子"）；
    // 后面还有讲员自己的话时不算（"诚实从暗昧"的"从"不能改成经文里接下去的"总"）
    // 两头的语气词（"他说呢|你们举手祷告"的"呢"）、读音完全不像的字，不算对上（不能把"呢"改成经文里前一个字"了"）
    const weakEdge = (x, y) =>
      x >= 0 && y >= 0 && a[x] !== b[y] && (pairScore(a[x], b[y], sa[x], sb[y]) < 0 || (PARTICLES.has(a[x]) && pairScore(a[x], b[y], sa[x], sb[y]) < 2));
    while (path.length) {
      const [x, y] = path[path.length - 1];
      const edgeSub = x >= 0 && y >= 0 && a[x] !== b[y] && pairScore(a[x], b[y], sa[x], sb[y]) <= 0;
      if (!(edgeSub && x !== n - 1) && !(x < 0 || y < 0) && !weakEdge(x, y)) break;
      path.pop();
    }
    while (path.length && (path[0][0] < 0 || path[0][1] < 0 || weakEdge(path[0][0], path[0][1]))) path.shift();
    this._trimClauseEdges(path, a, b, from);
    if (!path.length) return null;
    const pairs = path.filter(([x, y]) => x >= 0 && y >= 0);
    const gaps = path.length - pairs.length;
    const same = pairs.filter(([x, y]) => a[x] === b[y]).length;
    const subs = pairs.filter(([x, y]) => a[x] !== b[y]);
    const passageLen = path.filter(([, y]) => y >= 0).length;
    const segLen = path.filter(([x]) => x >= 0).length;
    // 读音完全不像的替换（比如"写明"对"显明"）只允许很少几个，而且整体要非常接近
    const unlike = subs.filter(([x, y]) => pairScore(a[x], b[y], sa[x], sb[y]) < 0).length;
    const identity = same / pairs.length;
    const strict =
      passageLen >= 6 &&
      identity >= 0.6 &&
      (unlike === 0 || (unlike <= Math.floor(pairs.length / 8) && identity >= 0.75)) &&
      gaps <= Math.max(1, Math.floor(passageLen * 0.15)) &&
      (segLen >= 0.6 * n || segLen >= 8);
    // 接着上一段往下读（对上的经文正好从上一段读到的地方开始）：一半左右的字对、其余读音相近就算
    const firstY = path.find(([, y]) => y >= 0)[1];
    const relaxed =
      continuing &&
      firstY + from >= this.recent.end - 6 &&
      firstY + from <= this.recent.end + 12 &&
      passageLen >= 4 &&
      identity >= 0.45 &&
      unlike <= Math.max(1, Math.floor(pairs.length / 4)) &&
      gaps <= Math.max(2, Math.floor(passageLen * 0.25)) &&
      (segLen >= 0.5 * n || segLen >= 5);
    if (!(continuing ? strict || relaxed : strict)) return null;
    // 对齐路径里的经文位置换算回整段经文里的位置
    const absPath = from ? path.map(([x, y]) => [x, y >= 0 ? y + from : y]) : path;
    const startPos = idx[absPath.find(([x]) => x >= 0)[0]];
    const endPos = idx[[...absPath].reverse().find(([x]) => x >= 0)[0]] + 1;
    const lastY = [...absPath].reverse().find(([, y]) => y >= 0)[1];
    return { path: absPath, idx, a, sa, startPos, endPos, subs: subs.length, lastY, score: best };
  }

  /**
   * 对上的部分两头如果只有一两个字、和其余部分隔着经文原文的标点，而且只是经文里那一句的一部分
   * （上一句的结尾 / 下一句的开头，不是完整的一句），这一两个字又和经文不一样：
   * 证据太弱，多半是讲员自己的话碰巧读音像，不算对上。
   * （"这才叫|学了他的真理"的"叫"不能改成经文上一句"领了他的教"结尾的"教"，也不在"叫"后面加逗号；
   *  完整的短句照样改："新启|发光"→"兴起，发光"；正好接着上一段往下念的也照样改）
   * path 里的经文位置是相对 from 的；直接改 path。
   */
  _trimClauseEdges(path, a, b, from) {
    const isSub = ([x, y]) => x >= 0 && y >= 0 && a[x] !== b[y];
    const isGap = ([x, y]) => x < 0 || y < 0;
    // 经文第 pos 个字后面是不是一句话结束（顿号"、"不算：列举的几个词常常一起念）
    const endsClause = (pos) => {
      if (pos < 0 || pos >= this.passage.length - 1) return true;
      const p = this.punctAfter[pos];
      return Boolean(p) && p !== '、';
    };
    for (let guard = 0; guard < 4; guard++) {
      let changed = false;
      // 开头：数到经文第一个短句结束（后面有标点的字）为止
      let cnt = 0;
      let sub = false;
      let firstY = -1;
      for (let k = 0; k < path.length - 1; k++) {
        const [, y] = path[k];
        if (y < 0) continue;
        if (firstY < 0) firstY = y;
        cnt++;
        if (isSub(path[k])) sub = true;
        if (cnt > 2) break;
        if (endsClause(y + from)) {
          // 正好接着上一段念到的地方往下念（上一段在"看见他的时|"切开，这一段从"候，也无美貌"开始）：照样改
          const continues = this.recent && Math.abs(firstY + from - this.recent.end) <= 1;
          if (sub && !endsClause(firstY + from - 1) && !continues) {
            path.splice(0, k + 1);
            while (path.length && isGap(path[0])) path.shift();
            changed = true;
          }
          break;
        }
      }
      // 结尾：往回数到上一个短句结束的地方为止
      cnt = 0;
      sub = false;
      let lastY = -1;
      for (let k = path.length - 1; k > 0; k--) {
        const [, y] = path[k];
        if (y < 0) continue;
        if (lastY < 0) lastY = y;
        if (cnt > 0 && endsClause(y + from)) {
          if (sub && !endsClause(lastY + from)) {
            path.length = k + 1;
            while (path.length && isGap(path[path.length - 1])) path.pop();
            changed = true;
          }
          break;
        }
        cnt++;
        if (isSub(path[k])) sub = true;
        if (cnt > 2) break;
      }
      if (!changed) break;
    }
  }
}

module.exports = { PassageMatcher, pairScore };
