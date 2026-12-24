/**
 * 文本小工具：规范化识别结果、最长公共前缀、编辑距离、对齐、口头禅判断。
 * 全部是纯函数，服务器和模拟测试共用。
 */

const CJK = '\\u3400-\\u9fff\\uf900-\\ufaff';
const CJK_PUNCT = '\\u3000-\\u303f\\uff00-\\uffef';
const CJK_RE = new RegExp(`[${CJK}]`);
const SPACE_NEAR_CJK_RE = new RegExp(`(?<=[${CJK}${CJK_PUNCT}])\\s+|\\s+(?=[${CJK}${CJK_PUNCT}])`, 'g');

function isCJK(ch) {
  return CJK_RE.test(ch);
}

/**
 * Chrome 的中文识别结果有时在词和词之间夹空格，也可能带全角/半角标点。
 * 这里：去掉中文前后的空格（英文单词之间保留一个空格），去掉极少见的"扩展区"字符
 * （它们在 JS 里占两个位置，会打乱逐字对齐），首尾去空白。
 */
function normalizeAsrText(s) {
  return String(s || '')
    .replace(/[\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/\s+/g, ' ')
    .replace(SPACE_NEAR_CJK_RE, '')
    .trim();
}

function commonPrefixLength(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/**
 * 在 text 里找出和 committed（之前已经提交翻译的那部分文字）最对应的结尾位置。
 * 识别结果会回头改字，所以不能简单地按长度切：这里在 approxEnd±window 范围内
 * 找一个位置 e，使 committed 和 text[0:e] 的编辑距离最小（相同时取最接近 approxEnd 的）。
 * 一次动态规划就能得到所有 e 的编辑距离（最后一行）。
 */
function alignCommittedEnd(committed, text, approxEnd, window = 8) {
  if (!committed) return 0;
  const n = committed.length;
  const lo = Math.max(0, approxEnd - window);
  const hi = Math.min(text.length, approxEnd + window);
  const m = hi;
  let prev = new Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    const cur = new Array(m + 1);
    cur[0] = i;
    const ci = committed.charCodeAt(i - 1);
    for (let j = 1; j <= m; j++) {
      const cost = ci === text.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  let best = Math.min(Math.max(approxEnd, lo), hi);
  let bestDist = Infinity;
  for (let e = lo; e <= hi; e++) {
    const d = prev[e];
    if (d < bestDist || (d === bestDist && Math.abs(e - approxEnd) < Math.abs(best - approxEnd))) {
      best = e;
      bestDist = d;
    }
  }
  return best;
}

const ALIGN_PUNCT_RE = /[\s，。！？、；：,.!?;:…—“”"'‘’（）()《》·]/;

/**
 * 和 alignCommittedEnd 一样，但对齐时不看标点。
 * Azure 的定稿会在中间结果（没有标点）里加上逗号句号：一句很长的话里加了很多个标点时，
 * 按原文位置找"已提交到哪里"会偏得太多（重复或漏掉几个字）。先去掉标点对齐，再换算回原文位置；
 * 已提交部分后面紧跟的标点也算在已提交里（下一段不会以逗号开头）。
 */
function alignCommittedEndIgnoringPunct(committed, text, window = 8) {
  const strip = (str) => {
    let out = '';
    const idx = [];
    for (let i = 0; i < str.length; i++) {
      if (!ALIGN_PUNCT_RE.test(str[i])) {
        out += str[i];
        idx.push(i);
      }
    }
    return { out, idx };
  };
  const c = strip(committed || '');
  if (!c.out) return 0;
  const t = strip(text || '');
  const e = alignCommittedEnd(c.out, t.out, c.out.length, window);
  if (e <= 0) return 0;
  let end = t.idx[e - 1] + 1;
  while (end < text.length && ALIGN_PUNCT_RE.test(text[end])) end++;
  return end;
}

function levenshtein(a, b) {
  const m = b.length;
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[m];
}

// ---------- 中文里夹着的外文（西班牙语……，4.9） ----------

// 拉丁字母（包括 á é ñ ü 这些带符号的）
const LATIN_LETTER_RE = /[A-Za-z\u00C0-\u024F]/;
const LATIN_WORD_RE = /[A-Za-z\u00C0-\u024F][A-Za-z\u00C0-\u024F'’-]*/g;
const LATIN_RUN4_RE = /[A-Za-z\u00C0-\u024F]{4}/; // 四个字母以上的词：才算"夹着外文"
const LATIN_TENTHS = 3; // 一个拉丁字母算 0.3 个字

function hasLatin(s) {
  return LATIN_LETTER_RE.test(String(s || ''));
}

/**
 * 一段话的"长度"按说出来要多久算：一个汉字（数字、标点）= 1；一个拉丁字母 = 0.3
 * （西语一个词平均五个字母，说一个词的时间大约是一个半汉字）；空格、词里面的 ' - 不算。
 * 返回前缀和 U（U[i] = 前 i 个字符的长度，U[s.length] = 整段的长度）。
 * 没有外文词（四个字母以上的）时返回 null：长度就是字符数，断句和以前完全一样。
 */
function unitPrefix(s) {
  // 只有 ok、PPT、no 这种三个字母以内的词：照以前的算法（一个字母算一个字，和 4.8 完全一样）。
  // 这些词是一个字母一个字母念的；而且有的讲员一场讲道要说上百次 "ok"，断句的节奏不能因为它变掉
  if (!LATIN_RUN4_RE.test(s)) return null;
  const U = new Float64Array(s.length + 1);
  let tenths = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (LATIN_LETTER_RE.test(ch)) tenths += LATIN_TENTHS;
    else if (ch === ' ') tenths += 0;
    else if ((ch === "'" || ch === '’' || ch === '-') && i > 0 && LATIN_LETTER_RE.test(s[i - 1])) tenths += 0;
    else tenths += 10;
    U[i + 1] = tenths / 10;
  }
  return U;
}

function unitLength(s) {
  const U = unitPrefix(s);
  return U ? U[s.length] : s.length;
}

// 中文讲道里本来就会出现的外文词：有这些不算"夹着西语"
const COMMON_LATIN = new Set(
  'ok okay ppt pdf app wifi dna usb cd dvd tv ktv vip ai gps logo email online offline youtube facebook instagram whatsapp wechat tiktok google zoom iphone ipad android windows mac word excel powerpoint covid nba wow hello hi bye yes no yeah amen hallelujah aleluya hosanna shalom abba pk diy it id qq mp bgm vs led'.split(' '),
);

/** 一段话里像外语的词（三个字母以上、不是上面那些常见词） */
function foreignWords(text) {
  return (String(text || '').match(LATIN_WORD_RE) || []).filter((w) => w.replace(/['’-]/g, '').length >= 3 && !COMMON_LATIN.has(w.toLowerCase()));
}

/**
 * 这段识别结果里是不是夹着一段外语（讲员说了西班牙语，只懂中文的识别引擎把它写成了一串拉丁字母）：
 * 至少两个像外语的词，或者一个很长的。"我们看 PPT""OK 好"不算。
 */
function looksForeign(text) {
  const words = foreignWords(text);
  if (!words.length) return false;
  const letters = words.reduce((n, w) => n + w.length, 0);
  return words.length >= 2 || letters >= 9;
}

const CJK_ANY_RE = /[\u3400-\u9fff]/;

// 会众跟着说、讲员也常单独说一句的外文词（阿们、问候语）：有这些词时不算杂音
const MEANINGFUL_LATIN = /(?:^|[^A-Za-z\u00C0-\u024F])(am[eé]n|h?alleluya|aleluya|hallelujah|hosanna?|shalom|abba|jes[uú]s|emm?anuel|gloria|cristo|christ|dios|señor|gracias|hola|buen[oa]s|bienvenid[oa]s?|hermanos|feliz|navidad|merry|christmas|bendiciones)(?![A-Za-z\u00C0-\u024F])/i;

/**
 * 译文里有没有整句粘成一个"词"的（翻译引擎偶尔漏掉所有空格："permisodécirnosquéhaceJesúshoy"）。
 * 西语常用的最长的词也不到 24 个字母；词中间又出现大写字母的，16 个字母就算
 */
function gluedWord(text) {
  for (const w of String(text || '').match(/\p{L}{16,}/gu) || []) {
    if (/[㐀-鿿]/.test(w)) continue;
    if (w.length >= 24 || /\p{Ll}\p{Lu}/u.test(w)) return w;
  }
  return '';
}

/**
 * 一个汉字都没有、只有三个以内的外文词（"turn off""who is""so for"）：多半是识别引擎把会众说话、杂音硬写成了英文（4.12）。
 * 词多一点的（讲员真的说了一句西语）不算，照旧交给翻译引擎按读音猜。
 */
function isLatinNoise(text) {
  const s = String(text || '');
  if (CJK_ANY_RE.test(s) || /[0-9]/.test(s) || MEANINGFUL_LATIN.test(s)) return false;
  const words = s.match(LATIN_WORD_RE) || [];
  return words.length > 0 && words.length <= 3 && words.join('').length <= 14;
}

/** 去掉"呃""嗯"（4.12）：没有意思，留着翻译引擎偶尔会写出 "eh"。整段只剩语气词时原样返回 */
function dropHesitation(text) {
  const s = String(text || '');
  if (!/[呃嗯]/.test(s)) return s;
  const out = s
    .replace(/[呃嗯]+/g, '')
    .replace(/([，、；：])[，、；：]+/g, '$1')
    .replace(/[，、；：]+([。！？])/g, '$1')
    .replace(/([。！？])[，、；：。]+/g, '$1')
    .replace(/^[，。、；：\s]+/, '');
  return CJK_ANY_RE.test(out) ? out : s;
}

// 纯口头禅/语气词：整段只有这些内容时不送去翻译，免得大屏上冒出 "Eh..." 之类的东西
const FILLER_WORDS = ['那个', '这个', '就是说', '就是', '然后', '那么', '嗯', '啊', '呃', '额', '哦', '唉', '哎', '呀', '噢', '嘛', '诶', '欸'];
const PUNCT_RE = /[\s，。！？、；：,.!?;:…—\-~"'“”‘’（）()《》]/g;

function isFillerOnly(text) {
  let rest = String(text || '').replace(PUNCT_RE, '');
  if (!rest) return true;
  let changed = true;
  while (changed && rest) {
    changed = false;
    for (const w of FILLER_WORDS) {
      if (rest.startsWith(w)) {
        rest = rest.slice(w.length);
        changed = true;
        break;
      }
    }
  }
  return rest.length === 0;
}

/** 西班牙语字幕的大致阅读时间（毫秒），按每秒 15 个字母估算，至少 1.5 秒 */
function readingTimeMs(spanishText) {
  const len = String(spanishText || '').length;
  return Math.max(1500, Math.round((len / 15) * 1000));
}

/**
 * 口语清理（给 DeepL 这类"逐句直译"的引擎用）：讲道口语里的语气词、口吃重复，DeepL 会照字面翻出来，
 * 比如"…第五章，好，"→"muy bien"、"…这个主题哈"→"¿vale?"、"研究的学者呢"→"¿Quién es el investigador?"。
 * 这里只去掉几乎不带意思的部分：
 *   · 句尾/停顿处的 啊 哈 呀 啦 嘛 哦 喔 噢 欸 诶（"干嘛"的"嘛"保留）；句中的"啊"
 *   · 停顿处的"呢"（问句"……呢？"保留）
 *   · 单独成句的"好，"（"好不好""很好"保留）
 *   · 口吃重复：你你、我们我们、这个这个、叫叫做
 * Claude 这类大语言模型自己会处理口语，不需要这一步。
 */
const TAIL_PARTICLES_RE = /(?<!干)[啊哈呀啦嘛哦喔噢欸诶]+(?=[，。！？、；：,.!?;:…]|$)/g;
const MID_PARTICLES_RE = /[啊呀啦喔噢]+/g;
const PAUSE_NE_RE = /呢(?=[，、；：,;:]|$)/g;
const LONE_HAO_RE = /(^|[，。！？；：,.!?;:])\s*好\s*(?:[，。！？；：,.!?;:]+|$)/g;
// "……现象。好，为什么呢？"被标点模型标成"……现象好，为什么呢？"：转折词前面的"好"是口头禅
const HAO_BEFORE_TURN_RE = /(?<![很太真挺最更不没还也都就蛮好只正刚恰美友良爱喜和讨叫你家安])好(?=[，,](?:为什么|那么|那|所以|接下来|我们来|来|现在|今天))/g;
// "但是呢在医学上……"：连接词后面停顿用的"呢"
const NE_AFTER_CONJ_RE = /(但是|可是|所以|然后|其实|那么|结果|因为|后来|今天|现在|这样|那)呢(?![？?])/g;
const STUTTER_WORDS_RE = /(我们|你们|他们|她们|这个|那个|就是|所以|但是|因为|如果|这样|那样)(?:\1)+/g;
const STUTTER_CHARS_RE = /([我你他她它这那是就第会要在有也都很叫])\1+/g;

function cleanSpokenChinese(text) {
  let s = String(text || '');
  s = s.replace(STUTTER_WORDS_RE, '$1').replace(STUTTER_CHARS_RE, '$1');
  s = s.replace(TAIL_PARTICLES_RE, '').replace(MID_PARTICLES_RE, '').replace(PAUSE_NE_RE, '');
  s = s.replace(NE_AFTER_CONJ_RE, '$1').replace(HAO_BEFORE_TURN_RE, '');
  s = s.replace(LONE_HAO_RE, (m, before) => before);
  s = s
    .replace(/([，、；：,;:])(?:[，、；：,;:])+/g, '$1')
    .replace(/[，、；：,;:]+([。！？.!?])/g, '$1')
    .replace(/^[，。、；：,.;:\s]+/, '')
    .trim();
  return s || String(text || '').trim();
}

// ---------- 译文整理（上大屏之前） ----------

const WORD_RE = /[\p{L}\p{N}]+/gu;
const norm = (s) => (String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(WORD_RE) || []);

/**
 * 4.9：翻译引擎偶尔把中文原样留在译文里（有一条字幕就是两个汉字 "支取"）。观众看不懂汉字：
 * 去掉汉字和中文标点，连带空了的引号、括号；去掉以后什么都不剩，就返回空的（这一条不上大屏）。
 * 在解析翻译引擎的回复时用（translationProviders/prompt.js）；"模拟翻译"的假译文里本来就带着中文，不经过这里。
 */
function dropChinese(text) {
  let s = String(text || '');
  if (!CJK_ANY_RE.test(s)) return s;
  s = s
    .replace(/[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]+/g, ' ')
    .replace(/[«"“(（\[]\s*[»"”)）\]]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:!?»])/g, '$1')
    .replace(/^[\s,.;:»”)\]]+/, '')
    .trim();
  return /[A-Za-z\u00C0-\u024F0-9]/.test(s) ? s : '';
}

/**
 * 模型偶尔留下的占位符、讲员没说的经文出处：
 *   "¡guau!, ___"          → "¡guau!,"
 *   "… blanca lana» (Isaías 1:18)." → "… blanca lana»."（讲章预译里带着的出处，讲员没念）
 */
function tidyCaption(text, { dropReference = false } = {}) {
  let s = String(text || '')
    .replace(/\s*_{2,}\s*/g, ' ')
    .replace(/\s*\[(?:\.\.\.|…)\]\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // 填空的 "eh"（4.12）："pues, eh, rompieron" → "pues, rompieron"
  if (/\beh\b/i.test(s)) {
    s = s
      .replace(/([,;])\s*eh\b\s*[,;]?/gi, '$1')
      // 原来是大写开头的（"Eh, hoy vamos…"），去掉以后后面的词接着大写
      .replace(/(^|[.!?…]\s+)(e)h\b[\s,.…]*(\S)/gi, (m, a, e, b) => `${a}${e === 'E' ? b.toUpperCase() : b}`)
      .replace(/([¿¡]\s*)(e)h\b[\s,.…]*(\S)/gi, (m, a, e, b) => `${a}${e === 'E' ? b.toUpperCase() : b}`)
      .replace(/[,;]\s*(\.\.\.|…|[.!?])/g, '$1')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!/[A-Za-z\u00C0-\u024F0-9]/.test(s.replace(/\beh\b/gi, ''))) s = '';
  }

  if (dropReference) {
    s = s.replace(/\s*\((?:[1-3]\s?)?[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+\.?\s+\d+(?:[:,.]\s?\d+(?:\s?[-–]\s?\d+)?)?\)(\s*[.;,»”"]*)\s*$/u, '$1').trim();
  }
  return s.replace(/\s+([,.;:!?»])/g, '$1');
}

/**
 * 这一条字幕和上一条重复的部分：
 *  - 整条都已经在上一条里说过了（模型把下一节经文提前翻进了上一条）→ skip = true，不再上大屏
 *  - 开头几个词就是上一条的结尾（"te dirán:" / "te dirán: «Esto habla de Jesús»."）→ 去掉开头重复的那几个词
 */
// 开头这些连接词不影响"是不是重复"的判断（"…se entregaron a la lascivia para cometer" / "y se entregaron a la lascivia para cometer toda clase de impureza."）
const DEDUPE_CONNECTORS = new Set(['y', 'e', 'o', 'u', 'ni', 'pero', 'que', 'pues', 'asi']);

function dedupeCaption(prev, cur) {
  const text = String(cur || '').trim();
  const a = norm(prev);
  const b = norm(text);
  if (!a.length || !b.length) return { text, skip: false };
  const skips = DEDUPE_CONNECTORS.has(b[0]) ? [0, 1] : [0];
  const as = ` ${a.join(' ')} `;
  for (const sk of skips) {
    // 整条包含在上一条里（至少 4 个词，免得"阿们""对吗"这种本来就会重复的短句被吞掉）
    if (b.length - sk >= 4 && as.includes(` ${b.slice(sk).join(' ')} `)) return { text, skip: true };
  }
  for (const sk of skips) {
    // 开头和上一条结尾重复：至少 2 个词，而且去掉以后还剩至少 2 个词
    for (let k = Math.min(8, a.length, b.length - sk - 2); k >= 2; k--) {
      if (a.slice(a.length - k).join(' ') !== b.slice(sk, sk + k).join(' ')) continue;
      // 在原文里找到第 sk + k 个词结束的位置，从那里切
      const re = new RegExp(WORD_RE.source, 'gu');
      let m;
      let count = 0;
      let end = 0;
      while ((m = re.exec(text))) {
        count++;
        end = m.index + m[0].length;
        if (count === sk + k) break;
      }
      const rest = text.slice(end).replace(/^[\s,.;:!?…—-]+/, '');
      if (!rest) return { text, skip: true };
      return { text: rest, skip: false, trimmed: text.slice(0, end) };
    }
  }
  return { text, skip: false };
}

module.exports = {
  tidyCaption,
  dedupeCaption,
  isCJK,
  normalizeAsrText,
  commonPrefixLength,
  alignCommittedEnd,
  alignCommittedEndIgnoringPunct,
  levenshtein,
  isFillerOnly,
  readingTimeMs,
  cleanSpokenChinese,
  dropChinese,
  isLatinNoise,
  gluedWord,
  dropHesitation,
  hasLatin,
  unitPrefix,
  unitLength,
  foreignWords,
  looksForeign,
};
