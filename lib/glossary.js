/**
 * 术语表 + 识别错字纠正。
 *
 * 1. data/corrections.txt —— "错写 => 正确写法" 的纠错表（人工维护，最可靠）
 * 2. data/glossary.tsv    —— 圣经书卷/人名/地名/神学术语 中文→西班牙语 对照表（NVI 的说法；会众用 RVR1960 时
 *                            再用 glossary-rvr1960.tsv 盖过去，见 lib/spanishBible.js）
 *    · 翻译时把句子里出现的术语作为提示交给翻译引擎（DeepL 用 glossary，LLM 用提示）
 *    · 3 个字以上的术语，还会用"拼音比对"自动纠正同音/近音错字：
 *      例如识别成"一马内力"、"法力赛人"、"也和华"，会被纠正为"以马内利"、"法利赛人"、"耶和华"
 * 3. data/my-terms.tsv、data/my-corrections.txt —— 自己教会的词和纠错（有才读；同一个词以它们为准，升级时不会被盖掉）
 * 4. 控制端"今日讲道信息"里写的 "中文=Español" 行，会作为当天的临时术语加进来
 */

const path = require('path');
const { pinyin } = require('pinyin-pro');
const { isCJK } = require('./textUtils');
const { readText } = require('./readText');

const hasSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function';
const wordSegmenter = hasSegmenter ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;

/** 返回 text 中所有"词边界"位置的集合（0 和 text.length 一定在里面） */
function wordBoundaries(text) {
  const set = new Set([0, text.length]);
  if (!wordSegmenter) {
    for (let i = 0; i <= text.length; i++) set.add(i);
    return set;
  }
  for (const s of wordSegmenter.segment(text)) {
    set.add(s.index);
    set.add(s.index + s.segment.length);
  }
  return set;
}

// ---------- 拼音 ----------

function toSyllables(text) {
  let arr;
  try {
    arr = pinyin(text, { type: 'array', toneType: 'num' });
  } catch {
    arr = null;
  }
  if (!arr || arr.length !== text.length) {
    arr = Array.from(text).map((ch) => (isCJK(ch) ? pinyin(ch, { type: 'array', toneType: 'num' })[0] : ch));
  }
  return arr.map((p, i) => {
    if (!isCJK(text[i])) return null;
    const m = /^([a-zü:v]+?)(\d)?$/i.exec(String(p).toLowerCase());
    if (!m) return null;
    const base = m[1].replace(/ü|u:/g, 'v');
    return { base, tone: m[2] || '0', fuzzy: fuzzyBase(base) };
  });
}

/**
 * 近音归并：很多讲员（尤其南方口音，比如温州/青田/福建口音）zh/z、ch/c、sh/s、n/l、f/h、
 * in/ing、en/eng、an/ang 分不太清，识别引擎也就经常在这些音之间认错字。
 */
function fuzzyBase(base) {
  if (base === 'fo') base = 'fu'; // 佛/弗 很多人读得一样（识别引擎把"以弗所"写成"以佛所"）
  return base
    .replace(/^zh/, 'z')
    .replace(/^ch/, 'c')
    .replace(/^sh/, 's')
    .replace(/^l/, 'n')
    .replace(/^f/, 'h')
    .replace(/ing$/, 'in')
    .replace(/eng$/, 'en')
    .replace(/ang$/, 'an');
}

function syllableSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a.base === b.base) return a.tone === b.tone ? 1 : 0.85;
  if (a.fuzzy === b.fuzzy) return 0.7;
  return 0;
}

const INITIAL_RE = /^(zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])/;

/**
 * 更宽的读音比较（只用在"书卷名 + 第几章"这种很确定的地方，见 fixBookRefs）：
 * 除了上面的"同音 / 近音"，声母一样或者韵母一样的也算有一点像（希 xi / 心 xin，米 mi / 理 li）。
 */
function looseSyllableSimilarity(a, b) {
  const s = syllableSimilarity(a, b);
  if (s > 0 || !a || !b) return s;
  const ia = (INITIAL_RE.exec(a.fuzzy) || [''])[0];
  const ib = (INITIAL_RE.exec(b.fuzzy) || [''])[0];
  if (ia && ia === ib) return 0.4;
  if (a.fuzzy.slice(ia.length) === b.fuzzy.slice(ib.length)) return 0.4;
  return 0;
}

const CHAPTER_REF_RE = /([的得地忆]{0,2})第([零〇一二两三四五六七八九十百0-9０-９]{1,4})章/g;
const BOOK_IN_RE = /(里面|里边|里头|这里|这边|当中|那里)/g;


// ---------- 读取文件 ----------

// 自己加词时没有用 Tab 隔开："青田 Qingtian"、"王牧师=pastor Wang"、"团契 => comunidad"
const LOOSE_TERM_RE = /^([\u3400-\u9fff][\u3400-\u9fff0-9A-Za-z·]*)\s*(?:=>|→|[=＝：:]|\s)\s*([^\u3400-\u9fff]*[A-Za-z\u00C0-\u024F][^\u3400-\u9fff]*)$/;

/** onBad(第几行, 那一行) = 看不懂的行（4.14：自己加的词写错了格式时提醒，以前是悄悄不起作用） */
function parseGlossaryTsv(content, { onBad = null } = {}) {
  const entries = [];
  let section = '';
  let lineNo = 0;
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    lineNo++;
    const header = /^\s*#\s*=+\s*(.+?)\s*=+/.exec(rawLine);
    if (header) {
      section = header[1];
      continue;
    }
    const line = rawLine.replace(/\s+#.*$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    let cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 2 && onBad) {
      const m = LOOSE_TERM_RE.exec(line.trim());
      if (m) cols = [m[1], m[2].trim()];
    }
    if (cols.length < 2 || !cols[0] || !cols[1]) {
      if (onBad) onBad(lineNo, line.trim());
      continue;
    }
    const flags = new Set((cols[2] || '').split(/[,\s]+/).filter(Boolean).map((f) => f.toLowerCase()));
    // 书卷名、人名、地名（按术语表里的分节标题判断）：今日讲道信息里提到时可以放宽比对
    if (/书卷|人物|地名|名称/.test(section)) flags.add('name');
    const entry = { zh: cols[0], es: cols[1], flags, note: cols[3] || '', section };
    // "@士师记"：只有正在讲这卷书的时候才放进识别热词（见 lib/azureSpeech.js）
    const books = [...flags].filter((f) => /^[@＠]./.test(f)).map((f) => f.slice(1));
    if (books.length) entry.books = books;
    entries.push(entry);
  }
  return entries;
}

/** 自己教会的那几个文件里看不懂的行：记进 problems [{ file, line, text }] */
const badLines = (problems, file) => (line, text) => problems.push({ file: path.basename(file), line, text: text.slice(0, 40) });

/** 术语表 + 另一个译本的说法（只换西语，选项照旧）+ 自己教会的词（同一个词以它为准） */
function readEntries({ glossaryPath, overridesPath, myTermsPath }, problems = []) {
  const base = parseGlossaryTsv(readText(glossaryPath));
  if (overridesPath) {
    const es = new Map(parseGlossaryTsv(readText(overridesPath)).map((e) => [e.zh, e.es]));
    for (const e of base) if (es.has(e.zh)) e.es = es.get(e.zh);
  }
  return myTermsPath ? [...base, ...parseGlossaryTsv(readText(myTermsPath), { onBad: badLines(problems, myTermsPath) })] : base;
}

const readCorrections = ({ correctionsPath, myCorrectionsPath }, problems = []) => [
  ...parseCorrections(readText(correctionsPath)),
  ...(myCorrectionsPath ? parseCorrections(readText(myCorrectionsPath), { onBad: badLines(problems, myCorrectionsPath) }) : []),
];

/**
 * 每行 "错写 => 正确写法"；后面可以加 "@ 词1 词2 …"：只有这一段话里同时出现其中某个词时才改
 * （例如 "公益 => 公义 @ 神 主 良善"：讲"神的公益"才改，讲"做公益活动"不改）
 * 返回 [错写, 正确写法, 上下文词数组或 null, 经文词数组或 null]
 * 行尾 "@ 词…" = 这一段话里同时出现其中某个词才改；"@@ 词…" = 今天读的经文里有其中某个词才改（4.9）。
 */
function parseCorrections(content, { onBad = null } = {}) {
  const pairs = [];
  let lineNo = 0;
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    lineNo++;
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    line = line.replace(/\s+#.*$/, '');
    let context = null;
    let scripture = null;
    const words = (t) => {
      const list = t.split(/[\s,，、]+/).filter(Boolean);
      return list.length ? list : null;
    };
    // "@@ 词…"：今天读的经文里有这个词才改（写在 "@ 词…" 的后面或者单独写都可以）
    const at2 = line.search(/[@＠]{2}/);
    if (at2 > 0) {
      scripture = words(line.slice(at2 + 2));
      line = line.slice(0, at2).trim();
    }
    const at = line.search(/[@＠]/);
    if (at > 0) {
      context = words(line.slice(at + 1));
      line = line.slice(0, at).trim();
    }
    const m = /^(.+?)\s*(?:=>|→|\t)\s*(.+?)$/.exec(line);
    if (!m) {
      if (onBad) onBad(lineNo, line);
      continue;
    }
    const wrong = m[1].trim();
    const right = m[2].trim();
    // "re:正则 => 替换"（4.10）：错写是一个正则表达式，替换里可以用 $1 $2（例如"五个瓦""31个锅"→"五个王""31个王"）
    if (/^re:/i.test(wrong)) {
      let re = null;
      try {
        re = new RegExp(wrong.slice(3), 'g');
      } catch {
        re = null; // 正则写错了：这一条不用（不影响别的）
        if (onBad) onBad(lineNo, line);
      }
      if (re && right) pairs.push([wrong, right, context, scripture, re]);
      continue;
    }
    if (wrong && right && wrong !== right) pairs.push([wrong, right, context, scripture]);
  }
  return pairs;
}

/** 从"今日讲道信息"里挑出 "中文=Español" 这种行，作为当天的临时术语 */
function parseSermonTerms(text) {
  const entries = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const m = /^\s*([^=＝]{1,30}?)\s*[=＝]\s*(.{1,80}?)\s*$/.exec(rawLine);
    if (!m) continue;
    const zh = m[1].trim();
    const es = m[2].trim();
    if (!/[\u3400-\u9fff]/.test(zh) || !es) continue;
    entries.push({ zh, es, flags: new Set(['sermon']), note: '今日讲道信息' });
  }
  return entries;
}

// ---------- 主体 ----------

const escapeRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PREP_START = new Set('在奉从向靠'.split(''));
const NUM_CLASSIFIER_RE = /^[一两二三四五六七八九十几每这那哪][个粒颗副幅本张条只件位把块片份种句段次天年些群批双对根支滴口间座首篇封]/;
const FOLLOW_OK = new Set('第的是里中就这那说告因大在讲也都和跟我你他她有所一二三四五六七八九十章节呢啊吗了好来又还要会可让叫把被给对从向为而才却今写'.split(''));

const NUMERAL_RUN_RE = /第?[零〇一二两三四五六七八九十百千0-9０-９]+(?:[章节篇卷:：][零〇一二两三四五六七八九十百千0-9０-９]*)*(?:[到至\-~—][零〇一二两三四五六七八九十百千0-9０-９]+[章节]?)*[章节篇卷]?/g;

// 今天这卷书的两个字的人名地名（bookHomophones）：识别出来的两个字的第一个字是这些字（而名字不是）时不改，
// 多半是一句正常的话（"读了几遍"不是"基遍"，"神的道是剑"不是"示剑"）；第二个字同理
const HOMO_FIRST_SKIP = new Set('一二两三四五六七八九十几百千万零我你他她它这那哪每某各是在的了有和与跟就也都又还很太不没被把给对向从到为以而且或吗呢吧啊'.split(''));
const HOMO_SECOND_SKIP = new Set('的了吗呢吧啊着过是在和就也都不个们为给对向从到把被让叫使得地来去上下里中说要会能有没'.split(''));
const BOOK_FOLLOW_RE = /^(?:的?第|里|说|这卷|这本|[0-9一二三四五六七八九十]{1,3}章)/;
const NO_NAMES = new Set();
const MINOR_MAX = 5; // 全本圣经里出现不超过这么多次的，算不常见的人名地名（见 minorNames）
const BOOK_NAME_MIN = 3; // 名字在这卷书里至少出现几次，才算这卷书里的重要人名地名

class Glossary {
  constructor({ entries = [], corrections = [], problems = [] } = {}) {
    this.problems = problems; // 自己教会的词表里看不懂的行（见 readEntries）
    this.baseEntries = entries;
    this.extraEntries = [];
    this._setCorrections(corrections);
    // 拿到某一卷书的经文（4.10，流水线接上整本和合本以后设置）：(书卷名) => 经文 | ''
    this.bookText = null;
    this._rebuild();
  }

  /** files 见 lib/spanishBible.js 的 glossaryFiles（只给 glossaryPath、correctionsPath 也可以） */
  static load(files) {
    const problems = [];
    return new Glossary({ entries: readEntries(files, problems), corrections: readCorrections(files, problems), problems });
  }

  /** 重新读取术语表和纠错表文件（服务器在文件被修改后调用，不用重启） */
  reload(files) {
    this.problems = [];
    this.baseEntries = readEntries(files, this.problems);
    this._setCorrections(readCorrections(files, this.problems));
    this._rebuild();
  }

  /** 纠错表：普通的"错写 => 正确写法"放 corrections，"re:" 开头的正则放 patterns */
  _setCorrections(all) {
    this.corrections = (all || []).filter((c) => !c[4]);
    this.patterns = (all || []).filter((c) => c[4]);
  }

  setExtraEntries(entries) {
    this.extraEntries = entries || [];
    this._rebuild();
  }

  /** 这段文字里提到了哪几卷书（三个字以上的书卷名） */
  booksIn(text) {
    const t = String(text || '');
    return t ? (this.books || []).filter((b) => t.includes(b.zh)).map((b) => b.zh) : [];
  }

  /** 今天"热"的书卷：今日讲道信息里写了的，加上这场讲道里已经提到过好几次的（extra，流水线记着，见 Pipeline.noteBooks） */
  _hotBooks(extra = []) {
    const info = this.todayText || '';
    return (this.books || []).filter((b) => info.includes(b.zh) || extra.includes(b.zh));
  }

  /**
   * 书卷名被识别成了别的字，后面跟着"第几章"（或者前面是"在"、后面是"里面"）：
   *   你心理记第八章 → 尼希米记第八章      零星米记的第八章 → 尼希米记的第八章
   *   心理记忆第八章 → 尼希米记第八章（开头的"尼"没识别出来）   在你心笔记里面 → 在尼希米记里面
   * 讲员说"尼希米记第八章"，识别引擎有时写成"你心理记第八章"——读音差得远，平常的拼音比对不敢改；
   * 但如果这一卷书今天已经提到过好几次（hotBooks），或者写在今日讲道信息里，"第几章"前面那几个字又有点像它，就可以放心改。
   * 读音要有六成以上像、最后一个字（记 / 书）要对得上。
   */
  fixBookRefs(text, hotBooks = []) {
    const hot = this._hotBooks(hotBooks);
    if (!hot.length || text.length < 4) return { text, changes: [] };
    const syl = toSyllables(text);
    const exact = this.findTerms(text);
    const edits = [];
    const overlapsTerm = (a, b) => exact.some((t) => t.start < b && t.end > a && t.zh.length >= 2);
    const tryAt = (end, { tail = true, minAvg = 0.62 } = {}) => {
      // end = 书卷名应该结束的位置。先比整个名字，再比"少了第一个字"的
      for (const book of hot) {
        const n = book.zh.length;
        for (const skip of tail && n >= 4 ? [0, 1] : [0]) {
          const len = n - skip;
          const start = end - len;
          if (start < 0) continue;
          const piece = text.slice(start, end);
          if (piece === book.zh.slice(skip)) {
            // 已经是对的了（少第一个字的情况：前面正好是那个字）
            if (skip === 0 || text[start - 1] === book.zh[0]) return null;
          }
          if (overlapsTerm(start, end)) continue;
          let total = 0;
          let ok = true;
          let strong = 0;
          for (let k = 0; k < len; k++) {
            const sim = looseSyllableSimilarity(syl[start + k], book.syl[k + skip]);
            if (sim <= 0) { ok = false; break; }
            if (sim >= 0.85) strong++;
            total += sim;
          }
          if (!ok) continue;
          const last = looseSyllableSimilarity(syl[end - 1], book.syl[n - 1]);
          const avg = total / len;
          // 三个字的书卷名（约伯记、利未记……）要更像才改；少了第一个字的也是
          const need = n === 3 || skip ? Math.max(minAvg, skip ? 0.6 : 0.75) : minAvg;
          if (last < 0.85 || strong < (skip ? 1 : 2) || avg < need - 1e-9) continue;
          return { start, end, to: book.zh, score: avg };
        }
      }
      return null;
    };
    let m;
    CHAPTER_REF_RE.lastIndex = 0;
    while ((m = CHAPTER_REF_RE.exec(text))) {
      const hit = tryAt(m.index);
      // "你心里记得第八章"：多出来的"得 / 忆"是书卷名后面的"的"
      if (hit) edits.push({ ...hit, end: m.index + m[1].length, to: `${hit.to}${m[1] ? '的' : ''}` });
    }
    BOOK_IN_RE.lastIndex = 0;
    while ((m = BOOK_IN_RE.exec(text))) {
      const hit = tryAt(m.index, { tail: false, minAvg: 0.65 });
      if (hit && hit.start > 0 && text[hit.start - 1] === '在') edits.push(hit);
    }
    if (!edits.length) return { text, changes: [] };
    edits.sort((a, b) => a.start - b.start);
    let out = '';
    let lastEnd = 0;
    const changes = [];
    for (const e of edits) {
      if (e.start < lastEnd) continue;
      out += text.slice(lastEnd, e.start) + e.to;
      changes.push({ from: text.slice(e.start, e.end), to: e.to, index: e.start, kind: 'book', score: Number(e.score.toFixed(2)) });
      lastEnd = e.end;
    }
    out += text.slice(lastEnd);
    return { text: out, changes };
  }

  /**
   * "今日讲道信息"里提到的书卷名、人名（例如写了"经文：以弗所书 5:6-14"）：
   * 今天这些词会反复出现，拼音比对时放宽一点——四个字以上的词允许有一个字读音对不上
   * （"一副手术""乙方所述"→"以弗所书"），也不要求至少有一个字写对。
   */
  setTodayText(text) {
    this.todayText = String(text || '');
    this._rebuild();
  }

  _rebuild() {
    // 同一个中文词以"今日讲道信息"里的写法为准，其次是术语表
    const byZh = new Map();
    for (const e of this.baseEntries) byZh.set(e.zh, e);
    for (const e of this.extraEntries) byZh.set(e.zh, e);
    this.entries = [...byZh.values()].sort((a, b) => b.zh.length - a.zh.length);
    this.termSet = new Set(this.entries.map((e) => e.zh));
    // 今天的重点词：今日讲道信息里提到的书卷名/人名/地名（三个字以上），以及当天写的 "中文=Español" 术语。
    // （一般的用语不放宽：贴了整段经文时，经文里的"虚浮的话"之类不能把讲员说的"虚妄的话"也改掉）
    const info = this.todayText || '';
    this.todayTerms = new Set(
      this.entries
        .filter((e) => e.zh.length >= 3 && !e.flags.has('nofuzzy'))
        .filter((e) => e.flags.has('sermon') || (e.flags.has('name') && info.includes(e.zh)))
        .map((e) => e.zh),
    );

    this.fuzzyByFirst = new Map();
    for (const e of this.entries) {
      const n = e.zh.length;
      const allowed = e.flags.has('fuzzy') || (n >= 3 && !e.flags.has('nofuzzy'));
      if (!allowed || n < 2 || n > 8) continue;
      const syl = toSyllables(e.zh);
      if (syl.some((s) => !s)) continue;
      const item = { entry: e, syl };
      const key = syl[0].fuzzy;
      if (!this.fuzzyByFirst.has(key)) this.fuzzyByFirst.set(key, []);
      this.fuzzyByFirst.get(key).push(item);
    }
    this.sortedCorrections = [...this.corrections].sort((a, b) => b[0].length - a[0].length);
    // 错写正好是某个更长的术语的一部分时不改（"以萨 => 以撒" 不能把术语"以萨迦"改坏）：
    // 错写 → [{ zh: 术语, offsets: 错写在术语里的位置 }]
    this.correctionGuards = new Map();
    for (const [wrong] of this.corrections) {
      const guards = [];
      for (const e of this.entries) {
        if (e.zh.length <= wrong.length || !e.zh.includes(wrong)) continue;
        const offsets = [];
        for (let k = e.zh.indexOf(wrong); k >= 0; k = e.zh.indexOf(wrong, k + 1)) offsets.push(k);
        guards.push({ zh: e.zh, offsets });
      }
      if (guards.length) this.correctionGuards.set(wrong, guards);
    }
    // 书卷名（三个字以上的）和它们的读音：见 fixBookRefs
    this.books = this.entries
      .filter((e) => /书卷/.test(e.section || '') && e.zh.length >= 3)
      .map((e) => ({ zh: e.zh, syl: toSyllables(e.zh) }))
      .filter((b) => b.syl.every(Boolean));
    // 书卷名后面的"X张"几乎一定是"X章"（识别引擎常把"以赛亚书六十章"写成"以赛亚书六十张"）
    const books = this.entries.filter((e) => /书卷/.test(e.section || '')).map((e) => e.zh);
    this.chapterRe = books.length
      ? new RegExp(`(${books.map(escapeRe).join('|')})(的)?(第)?([零〇一二两三四五六七八九十百0-9０-９]{1,4})张`, 'g')
      : null;
    this._bookNameCache = new Map(); // 书卷名 → 这卷书里的两个字的人名地名（见 bookHomophones）
    this._homoTables = new Map();
  }

  /**
   * 某一卷书里出现了好几次的两个字的人名地名（术语表"人物""地名"里的）：[{ zh, count }]
   * 次数不算更长的名字里的（"迦勒底"里的"迦勒"不算）。和合本还没载入好时返回 null
   */
  bookNames(book) {
    if (this._bookNameCache.has(book)) return this._bookNameCache.get(book);
    let text = '';
    try {
      text = this.bookText ? String(this.bookText(book) || '') : '';
    } catch {
      text = '';
    }
    if (!text) return null; // 和合本还没载入好：先不记，等载入好了再算
    const count = (w) => {
      let n = 0;
      for (let k = text.indexOf(w); k >= 0; k = text.indexOf(w, k + w.length)) n++;
      return n;
    };
    const names = this.entries.filter((e) => e.flags.has('name') && !e.flags.has('nofuzzy'));
    const out = [];
    for (const e of names) {
      if (e.zh.length !== 2 || !/^[㐀-鿿]{2}$/.test(e.zh)) continue;
      let n = count(e.zh);
      if (n < BOOK_NAME_MIN) continue;
      for (const longer of names) if (longer.zh.length > 2 && longer.zh.includes(e.zh)) n -= count(longer.zh);
      if (n >= BOOK_NAME_MIN) out.push({ zh: e.zh, count: n });
    }
    this._bookNameCache.set(book, out);
    return out;
  }

  /**
   * 圣经里只出现过几次、又不在今天这几卷书里的人名地名（4.13）：讲某一卷书时热词放不下，先不放这些
   * （讲士师记时，"推基古""循都基"让位给"撒慕拿""西伊伯"）。没选、没认出是哪卷书时返回空的集合。
   */
  minorNames(hot = []) {
    if (!hot.length || !this.bookText) return NO_NAMES;
    const key = hot.map((b) => b.zh).join('|');
    if (this._minor && this._minor.key === key && this._minor.entries === this.entries) return this._minor.set;
    const whole = String(this.bookText('') || '');
    const today = hot.map((b) => String(this.bookText(b.zh) || '')).join('\n');
    if (!whole || !today.trim()) return NO_NAMES; // 和合本还没载入好
    const set = new Set();
    for (const e of this.entries) {
      if (!e.flags.has('name') || /书卷|名称/.test(e.section || '') || today.includes(e.zh)) continue;
      let n = 0;
      for (let k = whole.indexOf(e.zh); k >= 0 && n <= MINOR_MAX; k = whole.indexOf(e.zh, k + e.zh.length)) n++;
      if (n >= 1 && n <= MINOR_MAX) set.add(e.zh);
    }
    this._minor = { key, entries: this.entries, set };
    return set;
  }

  /** 今天这几卷书的两个字的人名地名，按读音（带声调）建索引："ji1|bian4" → [{ zh, count }] */
  _homoTable(hot) {
    const key = hot.map((b) => b.zh).join('|');
    if (this._homoTables.has(key)) return this._homoTables.get(key);
    const byName = new Map();
    let complete = true;
    for (const b of hot) {
      const names = this.bookNames(b.zh);
      if (!names) {
        complete = false;
        continue;
      }
      for (const n of names) byName.set(n.zh, (byName.get(n.zh) || 0) + n.count);
    }
    const table = new Map();
    for (const [zh, count] of byName) {
      const s = toSyllables(zh);
      if (s.length !== 2 || !s[0] || !s[1]) continue;
      const k = `${s[0].base}${s[0].tone}|${s[1].base}${s[1].tone}`;
      if (!table.has(k)) table.set(k, []);
      table.get(k).push({ zh, count });
    }
    for (const list of table.values()) list.sort((a, b) => b.count - a.count);
    if (complete) {
      this._homoTables.set(key, table);
      if (this._homoTables.size > 16) this._homoTables.delete(this._homoTables.keys().next().value);
    }
    return table;
  }

  /**
   * 今天正在讲的这卷书里的两个字的人名地名（4.10）：识别成了读音完全一样的别的字时改过来
   * （讲约书亚记时 利拿→立拿、底壁→底璧、畸变→基遍、家乐→迦勒、耶莫→耶末）。
   * "今天正在讲的书"= 今日讲道信息里写了的、讲道里提到过好几次的、念经文时认出来的（见 Pipeline.noteBooks）。
   * 两个字的词平常不做拼音比对（误改的风险太大），这里要求：
   *  - 这个名字在这卷书里出现了好几次（至少 3 次）
   *  - 两个字的读音（声调也算）和名字完全一样
   *  - 识别出来的两个字不是分词词典里的词（"事件"不会改成"示剑"、"机变"不会改成"基遍"），也不是术语表里的词
   *  - 前后都在词边界上；第一个字不是数词、代词、"是 / 在 / 的"这类字（"几遍""是剑"不改）
   */
  bookHomophones(text, hot = []) {
    if (!hot.length || !this.bookText || !wordSegmenter || text.length < 2) return { text, changes: [] };
    const table = this._homoTable(hot);
    if (!table.size) return { text, changes: [] };
    const syl = toSyllables(text);
    let bounds = null;
    let exact = null;
    const edits = [];
    for (let i = 0; i + 2 <= text.length; i++) {
      const a = syl[i];
      const b = syl[i + 1];
      if (!a || !b) continue;
      const cands = table.get(`${a.base}${a.tone}|${b.base}${b.tone}`);
      if (!cands) continue;
      const piece = text.slice(i, i + 2);
      if (this.termSet.has(piece) || cands.some((c) => c.zh === piece)) continue;
      if (!bounds) bounds = wordBoundaries(text);
      if (!bounds.has(i) || !bounds.has(i + 2)) continue;
      if ([...wordSegmenter.segment(piece)].length < 2) continue; // 分词词典里的词
      if (!exact) exact = this.findTerms(text);
      if (exact.some((t) => t.start < i + 2 && t.end > i)) continue;
      const name = cands.find((c) => (piece[0] === c.zh[0] || !HOMO_FIRST_SKIP.has(piece[0])) && (piece[1] === c.zh[1] || !HOMO_SECOND_SKIP.has(piece[1])));
      if (!name) continue;
      edits.push({ start: i, from: piece, to: name.zh });
      i++;
    }
    if (!edits.length) return { text, changes: [] };
    let out = '';
    let last = 0;
    for (const e of edits) {
      out += text.slice(last, e.start) + e.to;
      last = e.start + 2;
    }
    out += text.slice(last);
    return { text: out, changes: edits.map((e) => ({ from: e.from, to: e.to, index: e.start, kind: 'name' })) };
  }

  /** 书卷名 + 数字 + "张" → "章" */
  fixChapters(text) {
    if (!this.chapterRe) return { text, changes: [] };
    const changes = [];
    const out = text.replace(this.chapterRe, (m, book, de = '', di = '', num, offset) => {
      const to = `${book}${de}${di}${num}章`;
      changes.push({ from: m, to, index: offset, kind: 'chapter' });
      return to;
    });
    return { text: out, changes };
  }

  /** 句子里出现的术语（精确匹配，长词优先、不重叠） */
  findTerms(text) {
    const taken = new Array(text.length).fill(false);
    const found = [];
    for (const e of this.entries) {
      let from = 0;
      while (true) {
        const idx = text.indexOf(e.zh, from);
        if (idx < 0) break;
        const end = idx + e.zh.length;
        let free = true;
        for (let i = idx; i < end; i++) if (taken[i]) { free = false; break; }
        if (free) {
          for (let i = idx; i < end; i++) taken[i] = true;
          found.push({ zh: e.zh, es: e.es, start: idx, end, flags: e.flags, note: e.note });
        }
        from = idx + 1;
      }
    }
    return found.sort((a, b) => a.start - b.start);
  }

  /**
   * 纠错表：逐条替换（长的优先）；只在"词边界对齐"时才替换，避免把正常词语的一部分改掉。
   * scriptureText = 今天读的经文（讲员念经文时认出来的那几节），后面还跟着今天正在讲的书卷名（"@@ 约书亚记"用）
   */
  applyCorrections(text, scriptureText = '') {
    const changes = [];
    let out = text;
    // "@@ 词"：今天读的经文（今日讲道信息里贴的，或者讲员念的时候认出来的）、今天正在讲的书卷里有这个词才改
    const scriptureOk = (scripture) => !scripture || scripture.some((w) => (this.todayText || '').includes(w) || scriptureText.includes(w));
    for (const [wrong, right, context, scripture] of this.sortedCorrections) {
      if (!scriptureOk(scripture)) continue;
      let from = 0;
      while (true) {
        const idx = out.indexOf(wrong, from);
        if (idx < 0) break;
        const end = idx + wrong.length;
        const guards = this.correctionGuards.get(wrong);
        if (guards && guards.some((g) => g.offsets.some((k) => idx - k >= 0 && out.startsWith(g.zh, idx - k)))) {
          from = idx + 1;
          continue;
        }
        if (context) {
          const rest = out.slice(0, idx) + '|' + out.slice(end);
          if (!context.some((w) => rest.includes(w))) {
            from = idx + 1;
            continue;
          }
        }
        // 2 个字的错写：前后都必须在词边界上；3 个字及以上：开头在词边界上就行
        // （例如"真言第三章"里的"真言第"，结尾会落在"第三"这个词中间）
        const bounds = wrong.length >= 4 ? null : wordBoundaries(out);
        const aligned = !bounds || (bounds.has(idx) && (wrong.length >= 3 || bounds.has(end)));
        if (!aligned) {
          from = idx + 1;
          continue;
        }
        out = out.slice(0, idx) + right + out.slice(end);
        changes.push({ from: wrong, to: right, index: idx, kind: 'table' });
        from = idx + right.length;
      }
    }
    // "re:" 开头的（正则表达式）：在普通的那些后面
    for (const [, right, context, scripture, re] of this.patterns || []) {
      if (!scriptureOk(scripture)) continue;
      re.lastIndex = 0;
      const src = out;
      out = src.replace(re, (...args) => {
        const m = args[0];
        const named = typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null;
        const offset = args[args.length - (named ? 3 : 2)];
        const groups = args.slice(1, args.length - (named ? 3 : 2));
        if (!m) return m;
        if (context) {
          const rest = src.slice(0, offset) + '|' + src.slice(offset + m.length);
          if (!context.some((w) => rest.includes(w))) return m;
        }
        const to = right.replace(/\$(\d)/g, (_, d) => (groups[Number(d) - 1] == null ? '' : groups[Number(d) - 1]));
        if (to !== m) changes.push({ from: m, to, index: offset, kind: 'table' });
        return to;
      });
    }
    return { text: out, changes };
  }

  /**
   * 拼音比对，找出"读音和术语一样/很接近、但字写错了"的地方。
   * 规则（为了尽量不误改）：
   *  - 只对 3 个字以上的术语（或术语表里标了 fuzzy 的）生效
   *  - 每个字的读音都必须相同或是近音；整体相似度 3 字词 ≥0.9，4 字以上 ≥0.85
   *  - 至少有一个字和术语完全相同
   *  - 这一段在分词上必须是独立的（不会把"完成义务"里的"成义"当成错字）
   */
  fuzzyMatches(text, { exactSpans = [] } = {}) {
    const syl = toSyllables(text);
    const taken = new Array(text.length).fill(false);
    const bounds = wordBoundaries(text);
    const results = [];
    // 已经精确匹配到的短术语（比如"撒马利亚"里的"马利亚"）不妨碍更长的术语做近音匹配，
    // 但近音匹配不能把一个精确匹配的术语切开，也不能盖掉同样长或更长的精确术语
    const blockedByExact = (s, e) =>
      exactSpans.some(([a, b]) => a < e && b > s && (a < s || b > e || b - a >= e - s));
    for (let i = 0; i < text.length; i++) {
      if (taken[i] || !syl[i]) continue;
      const candidates = this.fuzzyByFirst.get(syl[i].fuzzy);
      if (!candidates) continue;
      for (const { entry, syl: tsyl } of candidates) {
        const n = entry.zh.length;
        if (i + n > text.length) continue;
        const piece = text.slice(i, i + n);
        if (piece === entry.zh) continue;
        if (blockedByExact(i, i + n)) continue;
        const today = this.todayTerms.has(entry.zh);
        const allowedMisses = today && n >= 4 ? 1 : 0;
        let ok = true;
        let total = 0;
        let same = 0;
        let misses = 0;
        let lastSim = 1;
        for (let k = 0; k < n; k++) {
          if (taken[i + k]) { ok = false; break; }
          const sim = syllableSimilarity(syl[i + k], tsyl[k]);
          if (k === n - 1) lastSim = sim;
          if (sim <= 0) {
            // 第一个字必须读音相同/相近；今天的重点词可以有一个字对不上
            if (k === 0 || ++misses > allowedMisses) { ok = false; break; }
            continue;
          }
          total += sim;
          if (text[i + k] === entry.zh[k]) same++;
        }
        if (!ok) continue;
        const avg = total / n;
        if (!today) {
          // 平常：整体读音相似度 3 字词 ≥0.9、4 字以上 ≥0.85、2 字词必须完全同音；
          // 并且至少有一个字写对（完全同音的除外，比如"鼠龄"→"属灵"）
          const threshold = n >= 4 ? 0.85 : n === 3 ? 0.9 : 0.999;
          if (avg < threshold - 1e-9) continue;
          if (same === 0 && avg < 0.999) continue;
        }
        // 今天的重点词不要求有字写对，但三个字的（士师记、路得记……）和日常用语太容易撞上（"这|是实际|的问题""史诗级"），
        // 一个字都没写对时，后面要像是在说书卷（"第六章""里面""说"）才改（4.13）
        if (today && n === 3 && same === 0 && avg < 0.999 && !BOOK_FOLLOW_RE.test(text.slice(i + n))) continue;
        // "试试记一下"：叠字多半是动词，不是名字
        if (piece[0] === piece[1] && entry.zh[0] !== entry.zh[1] && avg < 0.999) continue;
        if (this.termSet.has(piece)) continue;
        // "一粒沙""一个人"这类"数词+量词"开头的，是正常的名词短语，不是人名（"一粒沙"不能改成"以利沙"）
        if (!today && NUM_CLASSIFIER_RE.test(piece) && !NUM_CLASSIFIER_RE.test(entry.zh)) continue;
        // 必须是独立的词，不能是别的词的一部分。"在主里面"这类以介词开头的词，
        // 分词器常把介词和前一个字连在一起（"你在|组|里面"），所以开头放宽一点
        const startOk = bounds.has(i) || (PREP_START.has(entry.zh[0]) && text[i] === entry.zh[0] && bounds.has(i + 1));
        if (!startOk || !bounds.has(i + n)) continue;
        // 有一个字对不上的（只有今天的重点词才允许）：后面紧跟的字必须像是一句话的继续，
        // 而不是和前面的字组成别的词（"一副手术刀"不能改成"以弗所书刀"）
        if (misses > 0 && i + n < text.length && isCJK(text[i + n]) && !FOLLOW_OK.has(text[i + n])) continue;
        // 最后一个字只是近音（声母或韵母不一样，比如 圣/神）：后面紧跟的字也必须像是一句话的继续，
        // 不能和这个字组成别的词（"以色列的圣山"不能改成"以色列的神山"）
        if (lastSim > 0 && lastSim < 0.85 && i + n < text.length && isCJK(text[i + n]) && !FOLLOW_OK.has(text[i + n]) && text[i + n - 1] !== entry.zh[n - 1]) continue;
        // 除了头一个或最后一个字，其余的字本身就是写对了的另一个术语（"以诺|是"、"亚哈|是"、"赞美|时"、"住|耶和华"）：
        // 多出来的那个字多半是另一个词，不是识别错字。只有读音完全一样时才改
        if (!today && avg < 0.999 && exactSpans.some(([a, b]) => b - a === n - 1 && ((a === i && b === i + n - 1) || (a === i + 1 && b === i + n)))) continue;
        results.push({ start: i, end: i + n, from: piece, to: entry.zh, score: avg, entry });
        for (let k = i; k < i + n; k++) taken[k] = true;
        break;
      }
    }
    return results;
  }

  fuzzyCorrect(text) {
    const exact = this.findTerms(text).map((t) => [t.start, t.end]);
    const matches = this.fuzzyMatches(text, { exactSpans: exact });
    if (!matches.length) return { text, changes: [] };
    let out = '';
    let last = 0;
    const changes = [];
    for (const m of matches) {
      out += text.slice(last, m.start) + m.to;
      last = m.end;
      changes.push({ from: m.from, to: m.to, index: m.start, kind: 'pinyin', score: Number(m.score.toFixed(2)) });
    }
    out += text.slice(last);
    return { text: out, changes };
  }

  /**
   * 完整纠错流程：先纠错表，再拼音比对、今天这卷书的两个字的人名地名，然后把书卷名后面的"X张"改成"X章"，
   * 最后是"第几章"前面认错的书卷名
   */
  correct(text, { hotBooks = [], scripture = '' } = {}) {
    const hot = this._hotBooks(hotBooks);
    // 纠错表的 "@@ 约书亚记"：今天正在讲约书亚记（讲道信息里写了，或者讲道里提到了好几次）
    const ctx = hot.length ? `${scripture}\n${hot.map((x) => x.zh).join(' ')}` : scripture;
    const a = this.applyCorrections(text, ctx);
    const b = this.fuzzyCorrect(a.text);
    const n = this.bookHomophones(b.text, hot);
    const c = this.fixChapters(n.text);
    const d = this.fixBookRefs(c.text, hotBooks);
    return { text: d.text, changes: [...a.changes, ...b.changes, ...n.changes, ...c.changes, ...d.changes] };
  }

  /** 断句时"不许从中间切开"的范围：术语（含识别错的近音写法）、纠错表里的错写、经文章节号 */
  protectedSpans(text) {
    const spans = this.findTerms(text).map((t) => [t.start, t.end]);
    for (const m of this.fuzzyMatches(text, { exactSpans: spans.slice() })) spans.push([m.start, m.end]);
    // 纠错表里的错写也不从中间切（4.12："包装成旧｜主要让人……"，切开就认不出是"包装成救主"了）
    for (const c of this.corrections) {
      if (c[0].length < 3) continue;
      for (let i = text.indexOf(c[0]); i >= 0; i = text.indexOf(c[0], i + 1)) spans.push([i, i + c[0].length]);
    }
    NUMERAL_RUN_RE.lastIndex = 0;
    let m;
    while ((m = NUMERAL_RUN_RE.exec(text))) {
      if (m[0].length >= 2) spans.push([m.index, m.index + m[0].length]);
    }
    return spans;
  }

  /** 交给 DeepL 做 glossary 的词条：两个字以上、没有标 nodeepl 的（标了 verse 的第二列是经文出处，不是译法） */
  deeplEntries() {
    const seen = new Set();
    const out = [];
    for (const e of this.entries) {
      if (e.zh.length < 2 || e.flags.has('nodeepl') || e.flags.has('verse') || seen.has(e.zh)) continue;
      if (/[\t\r\n]/.test(e.zh + e.es)) continue;
      seen.add(e.zh);
      out.push([e.zh, e.es]);
    }
    return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }
}

module.exports = {
  Glossary,
  parseGlossaryTsv,
  parseCorrections,
  parseSermonTerms,
  wordBoundaries,
  toSyllables,
};
