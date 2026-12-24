/**
 * 断句器：决定"什么时候、在哪里"把识别出来的中文切成一段送去翻译。
 *
 * 旧做法的问题：每识别出几个字就翻译一次，句子说完再整句重翻 → 大屏上的字一直在变；
 * 而半句话缺少上下文，翻译也不准。
 *
 * 新做法：
 *  1. 只处理"稳定"的文字：识别引擎经常回头改最后几个字，一个字要连续 stableMs 没被改过才算数
 *  2. 浏览器判定一句话结束（final）→ 把这句剩下的部分整段提交
 *  3. 讲员不停顿、一直不出 final 时：在"好的断点"提前切一段出去——
 *     标点、所以/但是/弟兄姊妹…这类词前面、吗/呢/对不对/说…这类词后面。
 *     未提交的文字越长、等得越久，对断点的要求就越低（很好的断点很早就切；
 *     一般的断点要攒到二十多字；实在没有断点，三十多字时在词语边界上切）。
 *     绝不从词语、圣经人名/书卷名、章节号中间切开。
 *  4. 每一段只提交一次、只翻译一次，大屏上的字不会再被改写
 *
 * 时间通过 clock 注入（真实时钟或模拟测试用的虚拟时钟），所以同一套逻辑可以被快速模拟。
 *
 * 4.9：
 *  - 讲员夹着说西班牙语时，只懂中文的识别引擎会写出一串拉丁字母。以前一个字母算一个字，一句西语被切成三四个词一段；
 *    现在"长度"按说话的时间算（一个字母 0.3 个字，见 textUtils.unitPrefix），而且不会从一个词中间切开。
 *    没有拉丁字母的文字，长度就是字数，断句和以前完全一样。
 *  - 识别结果带着"这些字对应的声音到第几毫秒"时（Azure），记下每个字大约是什么时候说的；
 *    切出来的每一段都带着它对应的那段声音的起止时间（audio），流水线可以把那段声音一起交给翻译引擎听。
 */

const {
  normalizeAsrText,
  commonPrefixLength,
  alignCommittedEndIgnoringPunct,
  isFillerOnly,
  levenshtein,
  unitPrefix,
  unitLength,
} = require('./textUtils');
const { wordBoundaries } = require('./glossary');
const { endChance } = require('./endings');

const DEFAULTS = {
  absMinChars: 5, // 提前切分时，一段最少几个字（只有非常好的断点才会切这么短）
  minChars: 8, // 比这短的段需要更好的断点
  targetChars: 20, // 理想的一段长度（大约两行西班牙语字幕）
  hardMaxChars: 30, // 未提交的稳定文字达到这么多字，无论如何都切一段（在能找到的最好位置）
  stableMs: 800, // 一个字连续这么久没被识别引擎改动，才算"稳定"
  maxWaitMs: 5000, // 最早的未提交文字已经等了这么久 → 放宽断点要求
  silenceFlushMs: 3000, // 这么久没收到识别更新、又没等到 final → 当成这句话已经说完
  carryMaxChars: 5, // 一句话结束时只剩几个字、又不是完整短句 → 先留着拼到下一句开头
  carryHoldMs: 1500, // 留着的尾巴：下一句一直没开始，最多等这么久就单独提交
  tailGuard: 2, // 提前切分时，断点后面至少还要有这么多个稳定字
  rampStart: 85, // 断点门槛：8 个字时的门槛
  rampPerChar: 4.5, // 未提交文字每多一个字，门槛降低多少
  waitBonus: 25, // 等太久（maxWaitMs）后门槛再降低多少
  markStrong: 100, // 标点模型预测的句号/问号/叹号，算多好的断点
  markWeak: 65, // 标点模型预测的逗号，算多好的断点
  markRightContext: 3, // 标点模型预测的标点，后面至少已经有这么多个字才可信（后文还没说出来时模型容易乱加标点）
  previewMinChars: 5, // 预判（提前翻译）的一段至少几个字
  previewRightContext: 1, // 预判（提前翻译）时，标点模型的标点后面有几个字就先开始翻译（预判错了只是多翻一次）
  // 讲员停顿（识别结果这么久没变）：把还没提交的整段先拿去翻译——等一下识别引擎多半就会给出这句话的定稿，
  // 定稿和这段一样（约八成）时译文已经在路上了。0 = 不这样做
  pausePreviewMs: 0,
  // 4.8：识别结果每更新一次，只要现在的结尾像是一个意群说完了（不是"的/在/把/所以…"这种明显没说完的字），
  // 就把到这里为止的整段马上拿去翻译——不等后面的字来确认。九成的字幕最后正好切在某一次识别结果的结尾，
  // 这样译文比以前早约 0.3 秒开始翻；猜错了只是多翻一次（Gemini 请求多约七成）。只有 Azure 的断句参数打开（见 config.js）
  eagerPreview: false,
  // 4.12：结尾的字很少是一段的结尾时（"我、以、有、们"…），"马上翻"就先不翻，省 Gemini 请求（见 endings.js）。
  // 数字是机会（%），小于它的不翻；0 = 每次都翻（4.11 及以前）
  eagerMinChance: 0,
};

// ---------- 断点打分 ----------

const STRONG_PUNCT = /[。！？!?；;…]/;
const WEAK_PUNCT = /[，,、：:]/;

// 在这些词"后面"切（句尾语气、反问、会众回应、引语前的"说"、时间从句）
const AFTER_MARKERS = [
  ['哈利路亚', 75], ['对不对', 80], ['是不是', 40], ['好不好', 60], ['感谢主', 60], ['感谢神', 60],
  ['的时候', 35], ['就是说', 35], ['阿们', 85], ['阿门', 85], ['对吧', 72], ['是吧', 68], ['好吗', 72],
  ['对吗', 72], ['以后', 28], ['之后', 28], ['起来', 28], ['下来', 25], ['来了', 30], ['去了', 30],
  ['吗', 70], ['呢', 70], ['吧', 60], ['说', 40], ['啊', 35], ['呀', 35], ['啦', 35], ['了', 20],
].sort((a, b) => b[0].length - a[0].length);

// 在这些词"前面"切（转折/因果/列举/称呼/引出经文/新句子的主语）
const BEFORE_MARKERS = [
  ['圣经告诉我们', 66], ['也就是说', 62], ['换句话说', 66], ['弟兄姊妹', 72], ['弟兄姐妹', 72],
  ['我们来看', 66], ['我们一起', 60], ['所以说', 72], ['比如说', 60], ['亲爱的', 60], ['朋友们', 55],
  ['让我们', 62], ['请大家', 62], ['你想想', 50], ['你知道', 50], ['我觉得', 45], ['我相信', 45],
  ['圣经说', 62], ['圣经里', 45], ['耶稣说', 62], ['保罗说', 62], ['经上说', 62], ['经文说', 60],
  ['有一天', 55], ['有一次', 55], ['有一个', 45], ['一个人', 30], ['这就是', 45], ['我们要', 35],
  ['总而言之', 65], ['另一方面', 60], ['一方面', 50], ['而是', 62], ['乃是', 60], ['就像', 50], ['好像', 45],
  ['正如', 55], ['如同', 50], ['甚至', 40], ['否则', 55], ['除非', 55], ['只要', 50], ['只有', 40],
  ['无论', 55], ['不管', 55], ['为了', 45], ['至于', 50], ['其实', 45], ['当然', 45], ['可见', 55],
  ['总之', 60], ['结果', 40], ['同时', 45],
  ['所以', 70], ['因为', 62], ['但是', 72], ['可是', 70], ['然而', 70], ['不过', 64], ['而且', 60],
  ['并且', 58], ['然后', 50], ['接着', 55], ['于是', 60], ['因此', 66], ['那么', 58], ['如果', 60],
  ['假如', 60], ['虽然', 60], ['即使', 58], ['尽管', 58], ['比如', 55], ['例如', 60], ['首先', 66],
  ['其次', 66], ['再者', 60], ['最后', 64], ['另外', 60], ['同样', 52], ['第一', 55], ['第二', 58],
  ['第三', 58], ['各位', 60], ['大家', 35], ['你看', 50], ['我想', 38], ['神说', 55], ['今天', 38],
  ['现在', 38], ['当时', 45], ['后来', 52], ['这是', 32], ['我们', 25], ['你们', 30], ['他们', 30],
  ['我', 14], ['你', 14], ['他', 14], ['她', 14], ['这', 12], ['那', 12],
].sort((a, b) => b[0].length - a[0].length);

// 断点"后面"如果紧跟这些字，说明它们属于前一个词/前一句（"神的爱"不能切成"神|的爱"）
const NO_CUT_BEFORE = new Set('的地得了着过们吗呢吧啊呀啦么说，。、！？；：,.!?;:）)”’》'.split(''));
// 断点"前面"如果是这些字，说明话还没说完（"神的|恩典"、"要|去"、"在|耶路撒冷"、"请|你"都不能切）
const NO_CUT_AFTER = new Set('的地得在把被给从向对为和与跟是就也都很最更不没要会能所这那一第请让叫使令像当（(“‘《'.split(''));
// 断点"前面"如果是这些词，后面一定还跟着名词（"那些|带小组"、"一个|比喻"都不能切）
const NO_CUT_AFTER_WORDS = ['每一个', '所有的', '一切的', '那些', '这些', '那个', '这个', '一个', '一些', '每个', '一种', '这种', '那种', '一位', '这位', '那位'];
// 4.12："没有"后面紧跟着这些，是一句话的中间（"资格没有｜那么困难"切开意思就反了；"神没有｜让我们停留在……"）
const NOT_THEN = /^(那么|这么|让|把|被|给|人(?!说)|办法|任何|想到|看到|因为|说(?!说)|想|去|来|真正|一个|什么(?!都))/;
// "是神 ｜ 他自己造的""是上帝 ｜ 一直应许给……的""你就是上帝 ｜ 他在寻找的那一个"：后面那半句是修饰的，切开就成了"这个世界是神"
const IS_GOD_END = /(?:是|就是|都是|不是)(?:我们的|你的|我的)?(?:神|上帝|天父|耶稣|主)[呢啊哈]?$/;
const GOD_CLAUSE = /^(?:(?:他|祂)(?:自己|亲自|亲手|所(?!以)|在(?![这那]))|自己|亲自|亲手|一直(?:都|在)?|曾经|所(?!以)|早就|给|赐|为(?!什么)|用|造|创造|预备|应许|安排|拣选|差(?!不多)|要(?=[^，。]{0,8}的))/;
// "年轻人们，神 ｜ 其实早就知道"：神是后面那句的主语，要切就切在"神"前面
const LONE_SUBJECT = /(?:们|啊|呢|吗|吧|哦|哈|了|，|。|？|！)(?:神|上帝|耶稣|主)$/;
// "旷野 ｜ 里面他们没有……""惧怕 ｜ 里面他立刻……"：方位词跟着前面的名词（前面是"了、吗、的"时，"里面有很多怨恨"是新的一句，不算）
const PLACE_START = /^(?:里面|里头|里边|当中|之中)(?![有的都])/;
const NOUN_END = /[^了吗呢吧啊呀哈哦的，。？！]$/;
const ADVERB_START = /^(?:其实|早就|一直|已经|也|都|就(?!是)|却|还|不(?!过)|没|会|愿意|亲自|真的)/;

// 断点"前面"是人称代词：多半是后一句的主语（"就是你|可以…"），轻微扣分
const PRONOUN_END = ['我们', '你们', '他们', '她们', '大家', '我', '你', '他', '她'];

/**
 * marks：标点模型（如果装了）在未提交文字里预测出的标点位置 Map<位置, 标点>。
 * 识别结果本身没有标点时，用它来判断哪里是一句话/一个意群的结尾。
 */
function markerScore(s, c, marks, markWeights = MARK_WEIGHTS) {
  const prev = s[c - 1];
  if (STRONG_PUNCT.test(prev)) return 100;
  if (WEAK_PUNCT.test(prev)) return 65;
  let score = 0;
  const m = marks && marks.get(c);
  if (m) score = STRONG_PUNCT.test(m) ? markWeights.strong : markWeights.weak;
  const left = s.slice(Math.max(0, c - 4), c);
  for (const [m, w] of AFTER_MARKERS) {
    if (left.endsWith(m)) { score = Math.max(score, w); break; }
  }
  for (const [m, w] of BEFORE_MARKERS) {
    if (s.startsWith(m, c)) { score = Math.max(score, w); break; }
  }
  return score;
}

/**
 * 断点质量：断点本身的好坏（标点/转折词/句尾语气词…），减去"不宜在这里切"的扣分；
 * 切出来的段太短也扣分（很明确的句尾，比如"但是结果呢"，扣得少）。
 */
const MARK_WEIGHTS = { strong: 100, weak: 65 };

function cutQuality(s, c, minChars, marks, markWeights, len = c) {
  const marker = markerScore(s, c, marks, markWeights);
  let q = marker;
  if (c < s.length) {
    if (NO_CUT_BEFORE.has(s[c])) q -= 80;
    if (NO_CUT_AFTER.has(s[c - 1])) q -= 45;
    const left = s.slice(Math.max(0, c - 3), c);
    if (NO_CUT_AFTER_WORDS.some((w) => left.endsWith(w))) q -= 45;
    else if (marker < 65 && PRONOUN_END.some((w) => left.endsWith(w))) q -= 15;
    const before = s.slice(Math.max(0, c - 8), c);
    const after = s.slice(c, c + 12);
    if (before.endsWith('没有') && !before.endsWith('有没有') && NOT_THEN.test(after)) q -= 60;
    else if (GOD_CLAUSE.test(after) && IS_GOD_END.test(before)) q -= 70;
    else if (ADVERB_START.test(after) && LONE_SUBJECT.test(before)) q -= 55;
    else if (PLACE_START.test(after) && NOUN_END.test(before)) q -= 45;
  }
  // len = 切出来的这一段有多长（夹着外文时不等于字符数，见 unitPrefix）
  if (len < minChars) q -= (minChars - len) * (marker >= 70 ? 2 : 6);
  return q;
}

const LATIN_CH_RE = /[A-Za-z\u00C0-\u024F'’-]/;
const LATIN_MARK_RE = /[A-Za-z\u00C0-\u024F'’ -]/; // 外文的字母、词之间的空格

/**
 * 在 s（从未提交部分开头算起的文字，后面可以带着还不稳定的"预读"文字）里找切点：
 * 断点质量要达到 threshold；达标的切点里，挑质量高、长度接近 target 的那个。返回 0 表示先不切。
 */
function chooseCut(s, { minLen, maxLen, target, minChars = 8, threshold, protectedSpans = [], marks = null, markWeights, units = null, minPos = 1, maxPos = Infinity, openEnd = false }) {
  const bounds = wordBoundaries(s);
  let best = 0;
  let bestRank = -Infinity;
  // units = unitPrefix(s)：夹着外文时，minLen / maxLen / target 比的是"长度"（units[c]），minPos / maxPos 比的是位置
  const U = units;
  const hi = Math.min(U ? s.length : maxLen, s.length, maxPos);
  for (let c = Math.max(1, minPos, U ? 1 : minLen); c <= hi; c++) {
    const len = U ? U[c] : c;
    if (U) {
      if (len > maxLen) break;
      if (len < minLen) continue;
      // 不从一个外文词中间切开；文字正好停在外文词后面时也不切：这个词可能还没写完（"puert" → "puerto"）
      if (LATIN_CH_RE.test(s[c - 1]) && (c === s.length ? openEnd : LATIN_CH_RE.test(s[c]))) continue;
    }
    if (!bounds.has(c) && !(marks && marks.has(c))) continue;
    if (protectedSpans.some(([a, b]) => a < c && c < b)) continue;
    const q = cutQuality(s, c, minChars, marks, markWeights, len);
    if (q < threshold) continue;
    const rank = q - Math.abs(len - target) * 0.8;
    if (rank > bestRank) {
      bestRank = rank;
      best = c;
    }
  }
  return best;
}

/** 留着拼到下一句开头的尾巴：以外文词结尾的话后面带一个空格（"Israel" + "diya" 不能接成 "Israeldiya"） */
function carryText(core) {
  return unitPrefix(core) && LATIN_CH_RE.test(core[core.length - 1]) ? `${core} ` : core;
}

/** 夹着外文时：长度不超过 maxLen、位置不超过 maxPos 的最后一个位置（不在外文词中间） */
function lastPosWithin(s, U, maxLen, maxPos) {
  let c = Math.min(s.length, maxPos);
  while (c > 0 && U[c] > maxLen) c--;
  // 不停在外文词中间；文字的最后一个外文词可能还没写完，也退到它前面
  while (c > 0 && LATIN_CH_RE.test(s[c - 1]) && (c === s.length || LATIN_CH_RE.test(s[c]))) c--;
  return c;
}

/**
 * 断点门槛：未提交的稳定文字越多、等得越久，门槛越低。
 *   8 个字时只有句号问号、"阿们"这类非常明确的断点才切；12 个字左右"所以/但是"前面、逗号后面就可以切；
 *   20 多个字时一般的断点（"说"后面、"我们/他们"前面）也可以；到 hardMaxChars 时只要是词语边界就切。
 */
function cutThreshold(pendingLen, ageMs, cfg) {
  if (pendingLen >= cfg.hardMaxChars) return -Infinity;
  let t = cfg.rampStart - cfg.rampPerChar * Math.max(0, pendingLen - 8);
  if (ageMs >= cfg.maxWaitMs) t -= cfg.waitBonus;
  return t;
}

const COMPLETE_SHORT_RE = /^(阿们|阿门|哈利路亚|感谢主|感谢神|赞美主|对不对|是不是|好不好|对吧|是吧|好吗|对吗)[。！？!?]*$/;

// 以这些连接词结尾：后面一定还有话（"……所以"、"……但是"），不会切在这里
const OPENER_END = ['所以说', '也就是说', '就是说', '换句话说', '所以', '因为', '但是', '可是', '然后', '而且', '并且', '如果', '那么', '虽然', '即使', '于是', '因此', '然而', '不过', '还有', '或者', '只是', '就是', '甚至', '包括', '比如', '例如'];

/** 一段文字的结尾像不像一个意群说完了（只看结尾的字词，不看后文） */
function plausibleEnd(core) {
  const last = core[core.length - 1];
  if (NO_CUT_AFTER.has(last)) return false;
  if (NO_CUT_AFTER_WORDS.some((w) => core.endsWith(w))) return false;
  if (OPENER_END.some((w) => core.endsWith(w))) return false;
  return true;
}
function isCompleteShort(s) {
  return COMPLETE_SHORT_RE.test(s) || /[。！？!?吗呢吧]$/.test(s);
}

// ---------- 断句器 ----------

const bareText = (x) => String(x || '').replace(/[^\p{L}\p{N}]/gu, '');

/**
 * a 像不像 b 的开头（0 完全不像 … 1 一样；b 后面多出来的不算）。
 * 差几个字、或者重复的话认得更干净了（"他说他说那个那个" → "他说"）都算像
 */
function startLikeness(a, b) {
  if (!a) return 1;
  const m = Math.min(b.length, a.length * 2 + 12);
  let dist = Array.from({ length: m + 1 }, (_, j) => j); // 改几个字能变成 b 的头 j 个字
  let hits = new Array(m + 1).fill(0); // 有几个字按顺序出现在 b 的头 j 个字里
  for (let i = 1; i <= a.length; i++) {
    const d = [i];
    const h = [0];
    for (let j = 1; j <= m; j++) {
      const same = a[i - 1] === b[j - 1];
      d[j] = Math.min(dist[j] + 1, d[j - 1] + 1, dist[j - 1] + (same ? 0 : 1));
      h[j] = same ? hits[j - 1] + 1 : Math.max(hits[j], h[j - 1]);
    }
    dist = d;
    hits = h;
  }
  return Math.max(1 - Math.min(...dist) / a.length, hits[m] / a.length);
}

class Segmenter {
  /**
   * @param {object} opts
   * @param {object} opts.clock      { now() }
   * @param {object} [opts.config]   覆盖 DEFAULTS
   * @param {function} opts.onCommit (segment) => void
   * @param {function} [opts.protectedSpans] (text) => [[start,end],...] 术语/章节号等不可切开的范围
   * @param {function} [opts.onEvent] 调试/统计用
   */
  constructor({ clock, config = {}, onCommit, protectedSpans, onEvent, punctuate, onPreview, onPeek, confirmed, isNoise }) {
    this.clock = clock;
    this.cfg = { ...DEFAULTS, ...config };
    this.onCommit = onCommit;
    this.protectedSpansFn = protectedSpans || (() => []);
    this.onEvent = onEvent || (() => {});
    // 可选：标点模型。传入 (text) => Map<位置, 标点>，用来在没有标点的识别结果里找句子/意群的结尾
    this.punctuateFn = punctuate || null;
    // 可选：读经时和经文对得上的那一串字 (text) => { start, end }：这些字不用等"稳定"（见 PassageMatcher.confirmedRun）
    this.confirmedFn = confirmed || null;
    // 可选：预判下一段会切在哪里（提前翻译用，见 _preview）
    this.onPreview = onPreview || null;
    this.onPeek = onPeek || (() => {}); // 可选：看起来还没说完、先不提前翻译的那一段文字（见 _eagerPreview）
    // 可选：整句话是不是识别引擎从杂音里猜出来的碎片（"turn off"，见 Pipeline._isNoise）→ 整句丢掉，不拼到下一句前面
    this.isNoise = isNoise || (() => false);
    this.previewFor = null;
    this.lastPreview = null;
    this.previewTexts = []; // 上次提交以后预判过（已经在提前翻译）的几段
    this.pausePreviews = new Set(); // 其中哪些是"讲员停顿时的整句"（见 _pausePreview）
    this.markWeights = { strong: this.cfg.markStrong, weak: this.cfg.markWeak };
    this.utt = null;
    this.lastDone = null; // 最近一句已经处理完的话（断线重连后控制端可能接着发同一句，需要能接上）
    this.carry = null; // { text, since, firstAt, pieces }
    this.recent = new Map(); // 最近几句话 key → utt：算"这一段对应哪段声音"用（见 _audioFor）
    this.finishedKeys = [];
    this.stats = { commits: 0, revisionsAfterCommit: 0, droppedFillers: 0, silenceFlushes: 0, eagerSkipped: 0, droppedNoise: 0 };
  }

  /** 换一组断句参数（换了识别引擎时用）：在默认值上叠加 profile，再叠加 .env 里明确设置的 overrides */
  configure(profile = {}, overrides = {}) {
    this.cfg = { ...DEFAULTS, ...profile, ...overrides };
    this.markWeights = { strong: this.cfg.markStrong, weak: this.cfg.markWeak };
  }

  /** 收到控制端发来的一条识别结果 */
  handleAsr({ sessionId = 's', utteranceId = 0, text, final = false, audioStartMs, audioEndMs, stream }) {
    const now = this.clock.now();
    const key = `${sessionId}:${utteranceId}`;
    const norm = normalizeAsrText(text);
    if (this.finishedKeys.includes(key)) {
      // 已经处理完的一句又收到更新：如果是最近那一句（停顿太久先提交了、或者断线重连后接着说），
      // 就把它"重新打开"，只处理新增的部分；更早的句子（重发的旧 final）直接忽略
      if (!this.lastDone || this.lastDone.key !== key || (this.utt && this.utt !== this.lastDone && !this.utt.done)) return;
      this.finishedKeys = this.finishedKeys.filter((k) => k !== key);
      this.utt = this.lastDone;
      this.utt.done = false;
      this.lastDone = null;
    }

    if (!this.utt || this.utt.key !== key) {
      if (this.utt && !this.utt.done) this._finalize('superseded');
      this.utt = {
        key, text: '', changedAt: [], committedLen: 0, committedText: '',
        lastUpdateAt: now, lastChangeAt: now, startedAt: now, done: false,
        audioAt: null, audioStart: null, stream: null, // 每个字大约说到第几毫秒（识别结果带着声音位置时才有）
      };
      this.recent.set(key, this.utt);
      if (this.recent.size > 6) this.recent.delete(this.recent.keys().next().value);
    }
    this._updateText(norm, now, Number.isFinite(audioEndMs) ? { startMs: audioStartMs, endMs: audioEndMs, stream } : null, final);
    if (final) this._finalize('final');
    else this.evaluate();
  }

  /** 定时调用（服务器每 150ms 一次）：处理"稳定了"、"停顿太久"、"尾巴等太久"这几种要靠时间推动的情况 */
  tick() {
    this.evaluate();
  }

  /** 立即把手上所有没提交的文字提交（停止识别、控制端断开时调用） */
  flush(reason = 'flush') {
    if (this.utt && !this.utt.done) this._finalize(reason);
    if (this.carry) this._commitCarry(reason);
  }

  /** 现在还有多少字没提交（控制端显示用） */
  pendingText() {
    const u = this.utt;
    const tail = u && !u.done ? u.text.slice(u.committedLen) : '';
    return (this.carry ? this.carry.text : '') + tail;
  }

  _updateText(newText, now, audio = null, final = false) {
    const u = this.utt;
    if (audio) {
      if (audio.stream !== undefined && audio.stream !== null) u.stream = audio.stream;
      if (Number.isFinite(audio.startMs)) u.audioStart = u.audioStart === null ? audio.startMs : Math.min(u.audioStart, audio.startMs);
    }
    const lcp = commonPrefixLength(u.text, newText);
    if (lcp === u.text.length && lcp === newText.length) {
      u.lastUpdateAt = now;
      return;
    }
    if (audio || u.audioAt) u.audioAt = alignAudioTimes(u.text, u.audioAt, newText, audio ? audio.endMs : null, u.audioStart);
    const changedAt = u.changedAt.slice(0, lcp);
    for (let i = lcp; i < newText.length; i++) changedAt[i] = now;
    if (u.cutShort || (u.committedLen > 0 && lcp < u.committedLen)) {
      this._realign(newText, final);
    }
    u.text = newText;
    u.changedAt = changedAt;
    u.lastUpdateAt = now;
    u.lastChangeAt = now;
  }

  /**
   * 识别引擎改了已经提交过的字：大屏上的字不再动，只是把"已提交到哪里"重新对齐，避免重复或漏掉。
   *
   * 4.14：识别结果还会忽然缩短、再从头长回来。说到一半和 Azure 的连接断了一下就会这样：SDK 自己重新连上，
   * 把还没定稿的声音从头再发一遍，Azure 很快地从头再认一遍。长回来以前（cutShort）一直按提交过的全部文字来对，
   * 不然前面那一段会再出来一遍；长过了，才以新的写法为准（一句很长的话回头改很多次，位置也不会越差越远）
   */
  _realign(newText, final) {
    const u = this.utt;
    const a = bareText(newText);
    const b = bareText(u.committedText);
    const e = Math.min(alignCommittedEndIgnoringPunct(u.committedText, newText, u.cutShort ? 60 : 8), newText.length);
    this.stats.revisionsAfterCommit++;
    this.onEvent({ type: 'revision-after-commit', key: u.key, before: u.text, after: newText, committedLen: u.committedLen, aligned: e });
    u.committedLen = e;
    // 新的文字还没有长过提交过的那一段（第二遍认出来的可能多几个字，所以在等的时候放宽一点）
    const inside = !bareText(newText.slice(e)) && a.length < b.length + (u.cutShort ? 8 : 0);
    if (inside && a.length < 10 && !final) {
      u.cutShort = u.cutShort || 'look'; // 太短，还看不出来是不是同一句话：先不当作新的（这么短本来也不会切）
      return;
    }
    const like = u.cutShort === 'sure' || !(inside || u.cutShort) ? 1 : startLikeness(bareText(newText.slice(0, e)), b);
    if (inside && like >= 0.7) {
      u.cutShort = 'sure';
      return;
    }
    if (inside && like > 0.34 && u.cutShort === 'look' && a.length < 14 && !final) return; // 像又不太像：再等几个字
    // 完全是另外一句话（先猜成英语，后来改回中文）：一个字都还没有出过
    if (like <= 0.34) u.committedLen = 0;
    u.cutShort = false;
    u.committedText = newText.slice(0, u.committedLen);
  }

  _stableLength(now) {
    const u = this.utt;
    const limit = now - this.cfg.stableMs;
    let k = u.committedLen;
    while (k < u.text.length && u.changedAt[k] <= limit) k++;
    return k;
  }

  evaluate() {
    const now = this.clock.now();
    const cfg = this.cfg;
    const u = this.utt;

    if (u && !u.done && u.text.length > u.committedLen && now - u.lastUpdateAt >= cfg.silenceFlushMs) {
      this.stats.silenceFlushes++;
      this._finalize('silence');
      return;
    }

    const uttHasPending = u && !u.done && u.text.length > u.committedLen;
    if (this.carry && !uttHasPending && now - this.carry.since >= cfg.carryHoldMs) {
      this._commitCarry('carry-timeout');
      return;
    }
    if (!uttHasPending) return;

    const carryText = this.carry ? this.carry.text : '';
    // s = 未提交部分（稳定的 + 后面还不稳定的；后者只用来判断断点，不会被切进去）
    const s = carryText + u.text.slice(u.committedLen);
    const firstAt = this.carry ? this.carry.firstAt : u.changedAt[u.committedLen];
    const age = now - firstAt;
    if (this.onPreview) {
      if (cfg.eagerPreview) this._eagerPreview(s);
      this._preview(s, carryText, age);
      if (cfg.pausePreviewMs > 0 && now - u.lastChangeAt >= cfg.pausePreviewMs) this._pausePreview(s);
    }

    let stableLen = this._stableLength(now);
    if (this.confirmedFn && stableLen < u.text.length) {
      // 读经：和经文对上的字马上算稳定（前面的字已经稳定、接得上的话）
      const run = this.confirmedFn(s);
      if (run && carryText.length + (stableLen - u.committedLen) >= run.start) {
        stableLen = Math.max(stableLen, Math.min(u.text.length, u.committedLen + run.end - carryText.length));
      }
    }
    // 夹着外文（拉丁字母）时"长度"不等于字符数：U[i] = 前 i 个字符的长度；纯中文时 U = null，长度就是位置
    const U = unitPrefix(s);
    const stablePos = carryText.length + (stableLen - u.committedLen);
    const maxPos = stablePos - cfg.tailGuard;
    const pendingLen = U ? U[stablePos] : stablePos;
    const maxLen = Math.min(U ? U[Math.max(0, maxPos)] : maxPos, cfg.hardMaxChars + 6);
    if (maxLen < cfg.absMinChars || (U ? maxPos : maxLen) <= carryText.length) return;
    const threshold = cutThreshold(pendingLen, age, cfg);

    const spans = this.protectedSpansFn(s);
    const marks = this._marks(s, cfg.markRightContext);
    let cut = chooseCut(s, {
      minLen: U ? cfg.absMinChars : Math.max(cfg.absMinChars, carryText.length + 1),
      minPos: carryText.length + 1,
      maxLen,
      maxPos,
      target: cfg.targetChars,
      minChars: cfg.minChars,
      threshold,
      protectedSpans: spans,
      marks,
      markWeights: this.markWeights,
      units: U,
      openEnd: true,
    });
    if (!cut && threshold === -Infinity) {
      // 实在找不到可以切的词边界（极少见）：就在稳定文字末尾切，但不切开术语
      cut = U ? lastPosWithin(s, U, maxLen, maxPos) : maxLen;
      for (const [a, b] of spans) if (a < cut && cut < b) cut = a;
      if (cut <= carryText.length) return;
    }
    if (!cut) return;
    const reason = threshold === -Infinity ? 'hard' : age >= cfg.maxWaitMs ? 'wait' : 'soft';
    this._commitPrefix(cut, reason, s, marks);
  }

  /**
   * "预判"：假设现在所有的字都已经稳定，会在哪里切？（字真正稳定下来还要再等 stableMs）
   * 把预判的这一段先交给 onPreview——流水线可以提前开始翻译它；等到真正切下来的正好是这一段，
   * 译文可能已经回来了，字幕就能早一点出来。预判错了也没关系：那次翻译不用就是了。
   */
  _preview(s, carryText, age) {
    if (s === this.previewFor) return;
    this.previewFor = s;
    const cfg = this.cfg;
    const U = unitPrefix(s);
    const maxPos = s.length - cfg.tailGuard;
    const maxLen = Math.min(U ? U[Math.max(0, maxPos)] : maxPos, cfg.hardMaxChars + 6);
    if (maxLen < Math.max(cfg.absMinChars, cfg.previewMinChars) || (U ? maxPos : maxLen) <= carryText.length) return;
    const threshold = cutThreshold(U ? U[s.length] : s.length, age + cfg.stableMs, cfg) - (cfg.previewBonus || 0);
    const marks = this._marks(s, Math.min(cfg.markRightContext, cfg.previewRightContext ?? cfg.markRightContext));
    const cut = chooseCut(s, {
      minLen: U ? Math.max(cfg.absMinChars, cfg.previewMinChars) : Math.max(cfg.absMinChars, cfg.previewMinChars, carryText.length + 1),
      minPos: carryText.length + 1,
      maxLen,
      maxPos,
      target: cfg.targetChars,
      minChars: cfg.minChars,
      threshold,
      protectedSpans: this.protectedSpansFn(s),
      marks,
      markWeights: this.markWeights,
      units: U,
      openEnd: true,
    });
    if (!cut) return;
    const text = s.slice(0, cut);
    if (text === this.lastPreview) return;
    this.lastPreview = text;
    if (!this.previewTexts.includes(text)) {
      this.previewTexts.push(text);
      if (this.previewTexts.length > 8) this.previewTexts.shift();
    }
    this.onPreview({ text, textPunct: withMarks(text, marks, 0), lookahead: s.slice(cut), audio: this._audioForPending(cut) });
  }

  /**
   * 讲员停顿了：还没提交的整段（定稿来的时候会整段提交的那些字）先交给 onPreview 提前翻译。
   * 太短（会先留着拼到下一句）、或者明显没说完（"神的|"、"在|"）的不翻。
   */
  _pausePreview(s) {
    const cfg = this.cfg;
    if (s === this.pausePreviewFor) return;
    this.pausePreviewFor = s;
    const core = s.replace(WEAK_END_RE, '');
    const coreLen = unitLength(core);
    if (coreLen < Math.max(cfg.previewMinChars, cfg.carryMaxChars + 1)) return;
    const last = core[core.length - 1];
    if (NO_CUT_AFTER.has(last) || NO_CUT_AFTER_WORDS.some((w) => core.endsWith(w))) return;
    if (coreLen > cfg.targetChars + 10) return; // 定稿来了也会再拆成几段，整段翻译用不上
    if (this.previewTexts.includes(s)) return;
    this.previewTexts.push(s);
    if (this.previewTexts.length > 8) this.previewTexts.shift();
    this.pausePreviews.add(s);
    // 定稿来的时候识别引擎会在句末加句号（Azure），交给翻译的文字也照样加上，译文才和等定稿再翻的一样
    let textPunct = withMarks(s, this._marks(s, 0), 0);
    if (!/[，。！？、；：,.!?;:…]$/.test(textPunct)) textPunct += '。';
    this.onPreview({ text: s, textPunct, lookahead: '', pause: true, audio: this._audioForPending(s.length) });
  }

  /**
   * 4.8 "马上翻"：识别结果刚更新，到现在为止的整段（还没提交的部分）看起来可能是一个意群——先拿去翻译。
   * 不进 previewTexts（定稿来的时候不会按它拆开），只有真的在这里切下来、或者定稿正好就是这一段时才用上。
   */
  _eagerPreview(s) {
    const cfg = this.cfg;
    if (s === this.eagerPreviewFor) return;
    this.eagerPreviewFor = s;
    const core = s.replace(WEAK_END_RE, '');
    const coreLen = unitLength(core);
    if (coreLen < Math.max(cfg.previewMinChars, cfg.carryMaxChars + 1)) return;
    if (coreLen > cfg.targetChars + 10) return; // 这么长的一段一定会再拆开
    if (!plausibleEnd(core)) return;
    if (unitPrefix(core) && LATIN_CH_RE.test(core[core.length - 1])) return; // 结尾的外文词可能还没写完（等停顿 0.3 秒再翻，见 _pausePreview）
    // 结尾正好在术语、章节号中间（"以弗所"后面多半还有"书"）：不翻
    if (this.protectedSpansFn(core).some(([a, b]) => a < core.length && core.length < b)) return;
    if (this.previewTexts.includes(s) || s === this.lastPreview) return;
    if (cfg.eagerMinChance > 0 && (cfg.endChance || endChance)(core) < cfg.eagerMinChance) {
      this.stats.eagerSkipped++;
      // 不翻，但让流水线看一眼：它用这段文字认经文（念到半句时认出来是哪一节，后面短短的几个字才对得上）
      this.onPeek(s);
      return;
    }
    // 结尾的标点交给标点模型（它觉得这里一句话说完了就是句号，没说完就是逗号或者不加）
    this.onPreview({ text: s, textPunct: withMarks(s, this._marks(s, 0), 0), lookahead: '', eager: true, audio: this._audioForPending(s.length) });
  }

  /** 标点模型预测的标点位置；离文字末尾太近（后文还没说出来）的不可靠，丢掉 */
  _marks(text, minRightContext) {
    if (!this.punctuateFn || text.length < this.cfg.absMinChars + 2) return null;
    let all;
    try {
      all = this.punctuateFn(text);
    } catch {
      return null;
    }
    if (!all || !all.size) return null;
    // 术语、章节号中间不加标点（模型有时会把"行事为人"断成"行事，为人"）
    const spans = this.protectedSpansFn(text);
    const marks = new Map();
    const latin = unitPrefix(text) !== null;
    const certain = all.certain || null; // 经文原文的标点（读经时）：后面有一个字就够了
    for (const [pos, m] of all) {
      if (pos <= 0 || pos > text.length - (certain && certain.has(pos) ? Math.min(1, minRightContext) : minRightContext)) continue;
      if (spans.some(([a, b]) => a < pos && pos < b)) continue;
      // 一串外文（讲员说的西语，被识别引擎写成字母）的中间不加标点：标点模型只懂中文，
      // 会把 "el mes" 断成 "e，l 。mes"，翻译引擎就更猜不出原话了。中文和外文之间的标点（"敬拜他，OK，然后"）照常
      if (latin && LATIN_MARK_RE.test(text[pos - 1]) && LATIN_MARK_RE.test(text[pos] || '')) continue;
      marks.set(pos, m);
    }
    return marks;
  }

  _commitPrefix(cut, reason, s, marks) {
    const u = this.utt;
    const carry = this.carry;
    const carryLen = carry ? carry.text.length : 0;
    const fromUtt = Math.max(0, cut - carryLen);
    const start = u.committedLen;
    const end = start + fromUtt;
    const pieces = [...(carry ? carry.pieces : []), { key: u.key, start, end }];
    u.committedText = u.text.slice(0, end);
    u.committedLen = end;
    u.cutShort = false;
    this.carry = null;
    this._emit(s.slice(0, cut), reason, pieces, s.slice(cut), withMarks(s.slice(0, cut), marks, 0));
  }

  _finalize(reason) {
    const u = this.utt;
    const now = this.clock.now();
    const carry = this.carry;
    const tail = u.text.slice(u.committedLen);
    const untouched = u.committedLen === 0; // 这句话还没有切走过任何一段
    const pieces = [...(carry ? carry.pieces : [])];
    if (tail) pieces.push({ key: u.key, start: u.committedLen, end: u.text.length });
    const remainder = (carry ? carry.text : '') + tail;
    const tailFirstAt = u.changedAt[u.committedLen] ?? now;
    u.committedText += tail;
    u.committedLen = u.text.length;
    u.done = true;
    this.lastDone = u;
    this.finishedKeys.push(u.key);
    if (this.finishedKeys.length > 200) this.finishedKeys.shift();
    this.carry = null;
    if (!remainder) return;
    if (tail && untouched && this.isNoise(tail)) {
      this.carry = carry; // 上一句留着的尾巴照旧等下一句
      this.stats.droppedNoise++;
      this.onEvent({ type: 'noise-dropped', text: tail });
      return;
    }
    if (isFillerOnly(remainder)) {
      this.stats.droppedFillers++;
      this.onEvent({ type: 'filler-dropped', text: remainder });
      return;
    }
    // 定稿来得比"字稳定"早：剩下这段的开头如果正是刚才预判过（已经在提前翻译）的那一段，先把它切出去——
    // 它的译文多半已经好了，马上就能上大屏；后面的部分照常处理
    const pre = reason === 'final' ? this._previewPrefix(remainder) : 0;
    if (pre) {
      const marks = this._marks(remainder, 0);
      const head = remainder.slice(0, pre);
      this._emit(head, 'final', mapPieces(pieces, 0, pre), remainder.slice(pre), withMarks(head, marks, 0));
      const rest = remainder.slice(pre);
      const restPieces = mapPieces(pieces, pre, remainder.length);
      const restCore = rest.replace(WEAK_END_RE, '');
      if (restCore && unitLength(restCore) <= this.cfg.carryMaxChars && !isCompleteShort(restCore)) {
        this.carry = { text: carryText(restCore), since: now, firstAt: now, pieces: restPieces };
        return;
      }
      this._emitWithSplit(rest, reason, restPieces);
      return;
    }
    // Azure 的每个定稿后面都有"。"：只看句号逗号前面的字，"她把。"这种半句话仍然留着拼到下一句（问号叹号算完整）
    const core = remainder.replace(WEAK_END_RE, '');
    if (core && unitLength(core) <= this.cfg.carryMaxChars && !isCompleteShort(core) && reason === 'final') {
      this.carry = { text: carryText(core), since: now, firstAt: carry ? carry.firstAt : tailFirstAt, pieces };
      return;
    }
    this._emitWithSplit(remainder, reason, pieces);
  }

  /**
   * 定稿剩下的文字 remainder 的开头是不是某一段预判过的文字（不管标点）：是的话返回切点（含后面的标点），否则 0。
   * 后面剩下的太短（不到 4 个字）时不切，整段一起提交。
   */
  _previewPrefix(remainder) {
    if (!this.previewTexts.length) return 0;
    let best = 0;
    let marks;
    for (const p of this.previewTexts) {
      const core = p.replace(PUNCT_ALL_RE, '');
      if (unitLength(core) < this.cfg.absMinChars) continue;
      let i = 0;
      let k = 0;
      while (i < remainder.length && k < core.length) {
        const ch = remainder[i];
        if (PUNCT_CHAR_RE.test(ch)) { i++; continue; }
        if (ch !== core[k]) break;
        i++;
        k++;
      }
      if (k < core.length) continue;
      while (i < remainder.length && PUNCT_CHAR_RE.test(remainder[i])) i++;
      const restCore = remainder.slice(i).replace(PUNCT_ALL_RE, '');
      if (unitLength(restCore) < 4) continue;
      if (this.pausePreviews.has(p)) {
        // 讲员停顿时的整句，讲员后来又接着说下去了：停顿的地方不一定是好断点（"用连结重新充电 | 来教我们"）。
        // 现在整句都有了，只有定稿在这里有标点、或者标点模型 / 转折词看得出这里是断点，才在这里切
        if (marks === undefined) marks = this._marks(remainder, 0);
        if (cutQuality(remainder, i, this.cfg.minChars, marks, this.markWeights) < 60) continue;
      }
      if (i > best) best = i;
    }
    return best;
  }

  _commitCarry(reason) {
    const carry = this.carry;
    this.carry = null;
    if (!carry || !carry.text) return;
    this._emit(carry.text, reason, carry.pieces, '');
  }

  /** 一次性拿到一长段（比如讲员一口气说完才出 final）：按断点拆成几段，免得一条字幕太长 */
  _emitWithSplit(text, reason, pieces) {
    const cfg = this.cfg;
    const allMarks = this._marks(text, 0); // 整句已经说完，所有标点都可信
    let rest = text;
    let offset = 0;
    const splitAt = [];
    for (;;) {
      const U = unitPrefix(rest);
      const total = U ? U[rest.length] : rest.length;
      if (total <= cfg.targetChars + 10) break;
      const cut = chooseCut(rest, {
        minLen: cfg.minChars,
        maxLen: Math.min(cfg.hardMaxChars, total - cfg.minChars),
        target: cfg.targetChars + 2,
        minChars: cfg.minChars,
        threshold: -Infinity,
        protectedSpans: this.protectedSpansFn(rest),
        marks: shiftMarks(allMarks, offset),
        markWeights: this.markWeights,
        units: U,
      });
      if (!cut) break;
      splitAt.push(offset + cut);
      offset += cut;
      rest = rest.slice(cut);
    }
    const bounds = [0, ...splitAt, text.length];
    for (let i = 0; i < bounds.length - 1; i++) {
      const part = text.slice(bounds[i], bounds[i + 1]);
      const r = bounds.length > 2 ? `${reason}-split` : reason;
      this._emit(part, r, mapPieces(pieces, bounds[i], bounds[i + 1]), text.slice(bounds[i + 1]), withMarks(part, allMarks, bounds[i]));
    }
  }

  _emit(text, reason, pieces, lookahead, textPunct) {
    // 带标点的定稿（Azure）接在已经提前切走的部分后面时，剩下的开头可能是"，"：去掉
    text = String(text || '').replace(LEADING_PUNCT_RE, '').replace(/\s+$/, '');
    textPunct = textPunct ? String(textPunct).replace(LEADING_PUNCT_RE, '').replace(/\s+$/, '') : textPunct;
    if (!text) return;
    if (isFillerOnly(text)) {
      this.stats.droppedFillers++;
      this.onEvent({ type: 'filler-dropped', text });
      return;
    }
    this.stats.commits++;
    this.previewTexts = [];
    this.pausePreviews.clear();
    this.lastPreview = null;
    this.onCommit({ text, textPunct: textPunct || text, reason, pieces, lookahead: lookahead || '', at: this.clock.now(), audio: this._audioFor(pieces) });
  }

  /**
   * 这一段（由 pieces 指出它来自哪几句话的哪些字）对应的声音：{ stream, startMs, endMs }。
   * 识别结果没有带声音位置（Chrome 识别、旧的记录）时返回 null。
   */
  _audioFor(pieces) {
    let stream = null;
    let start = Infinity;
    let end = -Infinity;
    for (const p of pieces || []) {
      const rec = this.recent.get(p.key);
      const times = rec && rec.audioAt;
      if (!times || !times.length || p.end <= p.start) continue;
      const t1 = times[Math.min(p.end, times.length) - 1];
      const t0 = p.start > 0 ? times[Math.min(p.start, times.length) - 1] : rec.audioStart ?? times[0];
      if (!Number.isFinite(t0) || !Number.isFinite(t1)) continue;
      if (start !== Infinity && rec.stream !== stream) {
        // 前半段和后半段不是同一路声音（中间重新连接过识别引擎）：只算后面那一路
        start = Infinity;
        end = -Infinity;
      }
      stream = rec.stream;
      start = Math.min(start, t0);
      end = Math.max(end, t1);
    }
    if (start === Infinity || end < start) return null;
    return { stream, startMs: Math.round(start), endMs: Math.round(end) };
  }

  /** 还没提交的文字（留着的尾巴 + 这句话没提交的部分）的前 cut 个字对应的声音（提前翻译用） */
  _audioForPending(cut) {
    const u = this.utt;
    if (!u || !u.audioAt) return null;
    const carry = this.carry;
    const carryLen = carry ? carry.text.length : 0;
    return this._audioFor([...(carry ? carry.pieces : []), { key: u.key, start: u.committedLen, end: u.committedLen + Math.max(0, cut - carryLen) }]);
  }
}

/**
 * 识别结果更新以后，每个字大约说到第几毫秒：
 * 和上一次结果相同的字沿用原来的时间（定稿里新加的标点算在前一个字上，只改了一个字的也沿用）；
 * 新出现的字，在"前一个字的时间"和"这次结果的结尾 endMs"之间按位置平均。
 */
function alignAudioTimes(oldText, oldTimes, newText, endMs, startMs) {
  const times = new Array(newText.length);
  let i = 0;
  let j = 0;
  if (oldTimes && oldTimes.length) {
    while (j < newText.length) {
      const c = newText[j];
      if (i < oldText.length && oldText[i] === c) times[j++] = oldTimes[i++];
      else if (PUNCT_CHAR_RE.test(c)) {
        times[j] = j > 0 ? times[j - 1] : oldTimes[Math.min(i, oldTimes.length - 1)];
        j++;
      } else if (i < oldText.length && PUNCT_CHAR_RE.test(oldText[i])) i++;
      else if (i + 1 < oldText.length && j + 1 < newText.length && oldText[i + 1] === newText[j + 1]) times[j++] = oldTimes[i++];
      else break;
    }
  }
  if (j < newText.length) {
    const from = j > 0 ? times[j - 1] : Number.isFinite(startMs) ? startMs : null;
    let to = Number.isFinite(endMs) ? endMs : oldTimes && oldTimes.length ? oldTimes[oldTimes.length - 1] : null;
    if (to !== null && from !== null && to < from) to = from;
    const n = newText.length - j;
    for (let k = 0; k < n; k++) {
      times[j + k] = to === null ? from : from === null ? to : from + ((to - from) * (k + 1)) / n;
    }
  }
  return times;
}

const HAS_PUNCT = /[，。！？、；：,.!?;:…]/;
const PUNCT_ALL_RE = /[\s，。！？、；：,.!?;:…“”"'‘’]/g;
const PUNCT_CHAR_RE = /[\s，。！？、；：,.!?;:…“”"'‘’]/;
const LEADING_PUNCT_RE = /^[\s，。！？、；：,.!?;:…]+/;
const WEAK_END_RE = /[\s，。、；：,.;:…]+$/;

/** 把标点模型预测的标点插回文字里（text 在原文中从 offset 开始），给翻译引擎用：有标点的中文翻得更准 */
function withMarks(text, marks, offset) {
  if (!marks || !marks.size) return text;
  let out = '';
  for (let i = 0; i < text.length; i++) {
    out += text[i];
    const m = marks.get(offset + i + 1);
    if (m && !HAS_PUNCT.test(text[i]) && !(i + 1 < text.length && HAS_PUNCT.test(text[i + 1]))) out += m;
  }
  return out;
}

function shiftMarks(marks, offset) {
  if (!marks) return null;
  const out = new Map();
  for (const [pos, m] of marks) if (pos > offset) out.set(pos - offset, m);
  return out;
}

/** 把"整段文字里 [from,to) 这一部分"换算回它来自哪几句识别结果的哪些位置（模拟测试算延迟用） */
function mapPieces(pieces, from, to) {
  const out = [];
  let pos = 0;
  for (const p of pieces) {
    const len = p.end - p.start;
    const a = Math.max(from, pos);
    const b = Math.min(to, pos + len);
    if (a < b) out.push({ key: p.key, start: p.start + (a - pos), end: p.start + (b - pos) });
    pos += len;
  }
  return out;
}

module.exports = { Segmenter, chooseCut, cutQuality, markerScore, cutThreshold, DEFAULTS, isCompleteShort, withMarks, alignAudioTimes };
