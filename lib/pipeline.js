/**
 * 整条处理流水线：
 *
 *   识别结果 → 断句器（只在完整意群处切，只提交一次）
 *            → 纠错（纠错表 + 拼音比对圣经术语）
 *            → 翻译（带上下文和术语提示，有超时和备用引擎）
 *            → 按顺序、按节奏发给大屏（先说的先显示；同时到的几段错开 1.2 秒，保证来得及读——
 *              大屏上一句会移到上面一行继续显示，所以不用等太久）
 *
 * 中西文混合讲道（4.9，setMixed / setAudioTap）：讲员夹着说西班牙语时，识别引擎（只懂中文）写出来的是一串字母、
 * 同音的汉字，或者什么都不写。这时把每一段对应的那几秒声音和文字一起交给翻译引擎，它自己听讲员说了什么。
 *   'off'    只说中文（默认）：和以前完全一样，不碰声音
 *   'auto'   识别结果里出现一串像外语的字母时（这一段、它后面正在说的、或者上一段），才带上声音
 *   'always' 每一段都带上声音（专门给中西文混着讲的讲员：短的西语常常被写成同音的汉字，从文字看不出来）；
 *            识别引擎完全没写出字的那几秒声音（handleUnrecognized）也单独交给翻译引擎听
 *
 * 事件：
 *   'segment'          一段中文刚提交（还在翻译），控制端用来显示
 *   'caption'          一段译文可以上大屏了
 *   'caption-skipped'  这段没有上大屏（翻译失败，或者只是口头禅/空译文）
 *   'debug'            断句器内部事件（识别引擎回头改字等），写日志用
 *   'manuscript-pos'   讲章模式：讲到讲章的哪一句了（控制端显示）
 *   'fault'            { where, error }：程序内部出了意外（不影响后面的字幕，见 _safe），服务器记下来
 *
 * 字幕是按编号一条一条发的：前一条没有着落，后面的就一直等着。所以 4.14 起，任何一步出意外（纠错、认经文、记录写不进去……）
 * 都只影响那一步：这一段改成直接翻译识别出来的原文，编号照样往下走，绝不会因为一个小错误整场没有字幕。
 */

const EventEmitter = require('events');
const { Segmenter } = require('./segmenter');
const { parseSermonTerms } = require('./glossary');
const { PassageMatcher } = require('./passage');
const { Manuscript } = require('./manuscript');
const { BibleMatcher } = require('./bible');
const { tidyCaption, dedupeCaption, looksForeign, unitLength, isLatinNoise, dropHesitation } = require('./textUtils');
const { wordPairs, usablePairs, createWordCheck } = require('./learn');

// 切给翻译引擎听的那段声音：前后各多留一点（识别结果里的时间只准到零点几秒）；
// 上一段和这一段之间没有识别出文字的声音，最多往前带 6 秒（开头的安静部分去掉）；一段最长 20 秒
const NO_BOOKS = [];
const MIXED_DEFAULTS = { padBeforeMs: 300, padAfterMs: 300, maxGapMs: 6000, maxClipMs: 20000, minClipMs: 400, audioOnlyMinMs: 900, audioOnlyMaxMs: 15000 };

class Pipeline extends EventEmitter {
  constructor({ clock, glossary, translator, segmenterConfig = {}, minGapMs = 1200, catchUpGapMs = 650, sermonInfo = '', passage = null, manuscript = '', manuscriptTranslations = null, manuscriptSolo = null, punctuate = null, speculate = false, bible = null, mixed = 'off', audioTap = null, mixedConfig = {}, mishearing = null, stuckMs = 0 }) {
    super();
    this.clock = clock;
    this.glossary = glossary;
    this.translator = translator;
    this.passage = new PassageMatcher();
    // 整本和合本（lib/bible.js 的 BibleIndex）：讲道信息、讲章里没有贴的经文，讲员念到时也能认出来、按原文纠错
    this.bible = bible ? new BibleMatcher(bible) : null;
    // 今天正在讲的这卷书里的两个字的人名地名（4.10，见 Glossary.bookHomophones）：要用到那一卷书的经文
    if (bible && typeof bible.bookText === 'function') glossary.bookText = (zh) => bible.bookText(zh);
    this.manuscript = new Manuscript();
    this.manuscript.setText(manuscript);
    if (manuscriptTranslations) this.manuscript.setTranslations(manuscriptTranslations, manuscriptSolo || []);
    this.lastPos = null;
    // 可能听错的词（4.12，见 lib/mishearing.js）：翻译每一段时提醒翻译引擎；翻译引擎自己改对过的词，这一场里就学
    this.mishearing = mishearing || null;
    this.bibleIndex = bible || null;
    this.wordCheck = null;
    this.focus = []; // 这场讲道念到过的经文：[{ chapter, v1, v2, hits, at }]（见 _notePassage）；pinned = 控制端选的那一段
    this.today = { book: '', spec: '', ref: null }; // 控制端选的"今天讲的经文"（见 setPassage）
    this.minGapMs = minGapMs;
    this.catchUpGapMs = catchUpGapMs;
    this.seq = 0;
    this.nextEmitId = 1;
    this.items = new Map();
    this.history = [];
    this.lastEmitAt = null;
    this.pumpTimer = null;
    this.stuckMs = stuckMs; // 一段翻译这么久都没有着落（正常情况下翻译引擎自己会超时）：当作失败，不让后面的一直等；0 = 不管
    this.faults = 0;
    this.sermonInfo = String(sermonInfo || '');
    this.setPassage((passage && passage.book) || '', (passage && passage.spec) || '');
    this.punctuateModel = punctuate || null;
    this.segmenterConfig = segmenterConfig;
    this.asrEngine = null;
    // 提前翻译：断句器预判出下一段后先开始翻译，真正切下来的正好是这一段时直接用（省下等"字稳定"的那段时间）
    this.speculate = Boolean(speculate);
    this.spec = new Map(); // 预判的原文 → { promise, at, corrected }
    this.specStats = { calls: 0, hits: 0 };
    this.specMax = 8; // 最多同时预判几段（每段只翻一次；没用上的就是多花了一次翻译）
    this.bookMentions = new Map(); // 这场讲道里提到过的书卷：书卷名 → { count, at }（见 noteBooks）
    this.recentScripture = ''; // 这场讲道里讲员念过的经文（读经时认出来的）
    // 中西文混合讲道（见文件开头）
    this.mixed = 'off';
    this.mixedCfg = { ...MIXED_DEFAULTS, ...mixedConfig };
    this.audioTap = audioTap || null;
    this.audioCursor = null; // { stream, endMs } 上一段的声音到哪里结束
    this.mixedStats = { clips: 0, clipMs: 0, audioOnly: 0, noAudio: 0, badTiming: 0 };
    this.asrLagMs = 0; // 最近一条识别结果晚到了多久（见 handleAsr）
    this.setMixed(mixed);
    this.segmenter = new Segmenter({
      clock,
      config: segmenterConfig,
      onCommit: (seg) => this._onCommit(seg),
      protectedSpans: (text) => this._safe('断句：找术语', () => glossary.protectedSpans(text), []),
      onEvent: (ev) => this._say('debug', ev),
      punctuate: (text) => this._safe('断句：标点', () => this._punctMarks(text), null),
      confirmed: (text) => this._safe('断句：认经文', () => (this.passage.active ? this.passage.confirmedRun(text) : null) || (this.bible ? this.bible.confirmedRun(text) : null), null),
      onPreview: this.speculate ? (p) => this._safe('提前翻译', () => this._onPreview(p)) : null,
      onPeek: (text) => this._safe('提前翻译', () => this.correct(text)), // 先不翻的那几段（4.12，见 endings.js）：只让认经文的部分看到这些文字
      isNoise: (text) => this._isNoise(text),
    });
  }

  /** 做一件事，出了意外就记下来、用 fallback 代替：一个小步骤出错不能让字幕停下来 */
  _safe(where, fn, fallback) {
    try {
      return fn();
    } catch (error) {
      this._fault(where, error);
      return fallback;
    }
  }

  _fault(where, error) {
    this.faults++;
    try {
      if (this.listenerCount('fault')) this.emit('fault', { where, error });
      else console.error(`[意外错误，字幕照常] ${where}:`, error);
    } catch {
      /* 连记都记不下来：算了，字幕要紧 */
    }
  }

  /** 通知外面（控制端、大屏、记录）：听的那一头出错，不能连累后面的字幕 */
  _say(event, ...args) {
    this._safe(`通知 ${event}`, () => this.emit(event, ...args));
  }

  /**
   * 断句用的"标点位置"：标点模型（如果装了）预测的标点；
   * 正在读今天的经文时，和经文对得上的那一段改用经文原文的标点（"欺哄；因这些事，神的忿怒……"）。
   */
  _punctMarks(text) {
    const model = this.punctuateModel ? this.punctuateModel(text) : null;
    const scripture = (this.passage.active ? this.passage.marks(text) : null) || (this.bible ? this.bible.marks(text) : null);
    if (!scripture || !scripture.marks.size) return model;
    const merged = new Map();
    if (model) {
      for (const [pos, m] of model) if (pos <= scripture.start || pos >= scripture.end) merged.set(pos, m);
    }
    for (const [pos, m] of scripture.marks) merged.set(pos, m);
    // 经文原文的标点是确定的（不是猜的）：不用等后面再说出几个字才相信它，读经时可以早一点切
    merged.certain = new Set(scripture.marks.keys());
    return merged;
  }

  setSermonInfo(text) {
    this.sermonInfo = String(text || '');
    this._refreshSources();
  }

  /**
   * 今天讲的经文（4.13，控制端选的书卷和章节）：从第一句话起，这卷书的人名地名、这几节的短句就认得准，
   * 不用等讲道里提到好几次以后系统自己认出来（现场都要等三四分钟）。
   * book = '士师记'（空 = 没选）；spec = '6:1-16'、'6-8'（可以不写）。和合本还没载入好时先记着，载入好了再调用一次 refreshPassage。
   */
  setPassage(book = '', spec = '') {
    this.today = { book: String(book || '').trim(), spec: String(spec || '').trim(), ref: null };
    this.refreshPassage();
  }

  refreshPassage() {
    const idx = this.bibleIndex;
    const { book, spec } = this.today;
    this.today.ref = null;
    this.focus = this.focus.filter((f) => !f.pinned);
    if (book && idx && idx.ready && typeof idx.findPassage === 'function') {
      const r = idx.findPassage(book, spec);
      if (r) {
        const d = idx.describe(idx.verseRange(r[0])[0], idx.verseRange(r[1])[1]);
        const es = idx.books && [...idx.books.values()].find((b) => b.zh === book);
        this.today.ref = spec ? { zh: d.zh, es: d.es, verses: r } : { zh: book, es: (es && es.es) || '', verses: r };
        // 写了章节的才当作"正在讲的那一段"（整卷书太长，只用它的人名地名）
        if (spec) this.focus.unshift({ pinned: true, chapter: Math.floor(idx.verseRef[r[0]] / 1000), v1: r[0], v2: r[1], hits: 1000, at: this.clock.now() });
      }
    }
    if (this.bible) this.bible.setPreferred(this.today.ref ? this.today.ref.verses : null);
    if (this.mishearing) this.mishearing.setPassage(this.focus.map((x) => this._focusText(x)).join('\n'));
    this._refreshSources();
  }

  /** 交给翻译引擎的讲道信息：控制端选的经文 + 今日讲道信息 */
  _infoText() {
    const { book, spec, ref } = this.today;
    if (!book) return this.sermonInfo;
    const zh = ref ? ref.zh : `${book}${spec ? ` ${spec}` : ''}`;
    return [`今天的经文：${zh}${ref && ref.es ? `（${ref.es}）` : ''}`, this.sermonInfo].filter((x) => x && x.trim()).join('\n');
  }

  /**
   * 讲章模式：讲员的讲章全文（没有讲章时传空字符串）。translations = 预先翻好的西语 { 句子key: 译文 }，可以以后再给
   */
  setManuscript(text, translations, solo) {
    this.manuscript.setText(text);
    if (translations !== undefined) this.manuscript.setTranslations(translations, solo);
    this.lastPos = null;
    this._refreshSources();
  }

  setManuscriptTranslations(translations, solo) {
    this.manuscript.setTranslations(translations, solo);
  }

  /**
   * 今日讲道信息、讲章变了以后：今天的临时术语（"中文=Español"）、今天的重点人名书卷（拼音比对放宽）、
   * 读经对照的经文（讲道信息里贴的经文 + 讲章里引号中的经文/引文）
   */
  _refreshSources() {
    const ms = this.manuscript.active ? this.manuscript.text : '';
    this.infoText = this._infoText();
    this.glossary.setExtraEntries(parseSermonTerms(this.sermonInfo));
    this.glossary.setTodayText(ms ? `${this.infoText}\n${ms}` : this.infoText);
    const quotes = this.manuscript.active ? this.manuscript.quoteText() : '';
    this.passage.setText(quotes ? `${this.sermonInfo}\n${quotes}` : this.sermonInfo);
  }

  /**
   * 纠错：纠错表 + 圣经术语拼音比对 + 今日经文对照（讲道信息、讲章里的经文）+ 整本和合本。
   * bible = 这一段念的是哪几节经文（{ zh, es, text }，给翻译引擎参考），不是在念经文时为 null
   */
  correct(text, following = '') {
    const a = this.glossary.correct(text, { hotBooks: this._hotBooks(), scripture: this.recentScripture });
    const b = this.passage.correct(a.text, { following });
    const changes = [...a.changes, ...b.changes];
    let out = b.text;
    let bible = null;
    if (this.bible && this.bible.ready) {
      if (this.passage.active && this.passage.matches(a.text)) {
        // 讲道信息/讲章里贴的经文已经对上了（按那里的原文改）：这里只查是哪一节
        bible = this.bible.refFor(out);
      } else {
        const c = this.bible.correct(out);
        out = c.text;
        changes.push(...c.changes);
        bible = c.ref;
      }
    }
    // "呃""嗯"：没有意思，翻译引擎偶尔会照着写出 "eh"（4.12）
    return { text: dropHesitation(out), changes, bible };
  }

  /**
   * 讲员念到了哪几节经文（4.12）：记下来。今天讲的那一段前后几节里的词（马槽、婴孩、诧异、反复思想……），讲员多半会反复说——
   *   · 识别出来的词读音和它们很像时，提醒翻译引擎（mishearing.setPassage）
   *   · 同一章念到过两次以上，就是今天的经文：那一段按标点拆成短句，加进 Azure 热词（focusClauses，服务器推给控制端）
   */
  _notePassage(ref) {
    const idx = this.bibleIndex;
    if (!ref || !Array.isArray(ref.verses) || !idx || !idx.ready) return;
    const now = this.clock.now();
    const [v1, v2] = ref.verses;
    const chapter = Math.floor(idx.verseRef[v1] / 1000);
    if (this.focus.some((x) => x.pinned && v1 >= x.v1 && v2 <= x.v2)) return; // 控制端选的那一段：已经在用了
    this.focus = this.focus.filter((f) => f.pinned || now - f.at <= 3 * 3600 * 1000);
    let f = this.focus.find((x) => !x.pinned && x.chapter === chapter);
    if (!f) {
      f = { chapter, v1, v2, hits: 0, at: now };
      this.focus.push(f);
      if (this.focus.length > 8) this.focus.splice(this.focus[0].pinned ? 1 : 0, 1);
    }
    const before = this.focusClauses().length;
    f.v1 = Math.min(f.v1, v1);
    f.v2 = Math.max(f.v2, v2);
    f.hits++;
    f.at = now;
    if (this.mishearing) this.mishearing.setPassage(this.focus.map((x) => this._focusText(x)).join('\n'));
    if (f.hits === 2 || this.focusClauses().length > before) this._say('passage-focus', this.focusPassages());
  }

  /** 一段经文前后几节（同一章里，前面 10 节、后面 10 节）的范围和文字 */
  _focusRange(f) {
    if (f.pinned) return [f.v1, f.v2];
    const idx = this.bibleIndex;
    const same = (v) => v >= 0 && v < idx.verseRef.length && Math.floor(idx.verseRef[v] / 1000) === f.chapter;
    let a = f.v1;
    let b = f.v2;
    for (let k = 0; k < 10 && same(a - 1); k++) a--;
    for (let k = 0; k < 10 && same(b + 1); k++) b++;
    return [a, b];
  }

  _focusText(f) {
    const [a, b] = this._focusRange(f);
    return this.bibleIndex.describe(this.bibleIndex.verseRange(a)[0], this.bibleIndex.verseRange(b)[1]).text;
  }

  /** 今天讲的经文（念到过两次以上的）：['路加福音 2:1-21']（控制端、讲道记录里显示） */
  focusPassages() {
    const idx = this.bibleIndex;
    if (!idx || !idx.ready) return [];
    return this.focus.filter((f) => f.hits >= 2).map((f) => {
      const [a, b] = this._focusRange(f);
      return idx.describe(idx.verseRange(a)[0], idx.verseRange(b)[1]).zh;
    });
  }

  /** 今天讲的经文按标点拆成的短句（4～16 个字），给 Azure 当热词；最多 120 个（念得最多的那一段排在前面） */
  focusClauses() {
    if (!this.bibleIndex || !this.bibleIndex.ready) return [];
    const out = [];
    for (const f of this.focus.filter((x) => x.hits >= 2).sort((a, b) => b.hits - a.hits || b.at - a.at)) {
      for (const c of this._focusText(f).split(/[，。！？、；：]/)) if (c.length >= 4 && c.length <= 16 && !out.includes(c)) out.push(c);
    }
    return out.slice(0, 120);
  }

  handleAsr(msg) {
    // 4.11.1：这条识别结果比讲员说出来晚了多久才到（控制端和服务器断开过、重连后把攒着的整句一起补发时才会晚好几秒）。
    // 这时切出来的字幕标上"晚了多久"，大屏就知道它们已经过时了：直接整块显示，不再一条条涌出来
    this.asrLagMs = Number(msg.lagMs) > 0 ? Number(msg.lagMs) : 0;
    this.segmenter.handleAsr(msg);
  }

  /**
   * 这场讲道里提到了哪几卷书（4.9）：纠错以后的文字里出现的书卷名、读经时认出来的那一卷，都记一次。
   * 提到过两次以上的就是今天"热"的书卷——以后"第几章"前面认错的书卷名（"你心理记第八章"）会按它来改，
   * 见 Glossary.fixBookRefs。今日讲道信息里写了经文的话本来就算；这里是给"忘了更新今日讲道信息"的时候兜底。
   */
  noteBooks(text) {
    const now = this.clock.now();
    const found = this.glossary.booksIn(text);
    if (!found.length) return;
    const before = this._hotBooks().join(' ');
    for (const zh of found) {
      const rec = this.bookMentions.get(zh);
      if (rec && now - rec.at <= 3 * 3600 * 1000) {
        rec.count++;
        rec.at = now;
      } else this.bookMentions.set(zh, { count: 1, at: now });
    }
    // 认出了今天讲的是哪卷书（4.10）：告诉控制端（显示出来，同工可以看到讲道信息没写时系统自己认出来的是哪一卷）
    const after = this._hotBooks();
    if (after.join(' ') !== before) this._say('hot-books', after);
  }

  _hotBooks() {
    if (!this.bookMentions.size) return NO_BOOKS;
    const now = this.clock.now();
    const out = [];
    for (const [zh, rec] of this.bookMentions) if (rec.count >= 2 && now - rec.at <= 3 * 3600 * 1000) out.push(zh);
    return out;
  }

  /** 讲员的语言：'off' 只说中文 / 'auto' 出现外语字母时才听声音 / 'always' 每一段都听。返回有没有变 */
  setMixed(mode) {
    const m = mode === 'auto' || mode === 'always' ? mode : 'off';
    if (m === this.mixed) return false;
    this.mixed = m;
    this.spec.clear(); // 已经在提前翻译的那几段是按原来的方式请求的
    return true;
  }

  setAudioTap(tap) {
    this.audioTap = tap || null;
  }

  /** 现在能不能把声音交给翻译引擎（开了混合模式、控制端在发声音、翻译引擎听得了） */
  canHear() {
    return this.mixed !== 'off' && Boolean(this.audioTap) && typeof this.translator.supportsAudio === 'function' && this.translator.supportsAudio();
  }

  /**
   * 这一段要交给翻译引擎听的声音：{ mimeType, data(base64), ms, startMs, endMs, stream }，不用听 / 没有声音时返回 null。
   * audio = 断句器算出来的这一段文字对应的声音 { stream, startMs, endMs }。
   * 从上一段结束的地方（留一点重叠）听到这一段结束：两段之间没识别出文字的那一截（讲员说了西语、识别引擎没写）也在里面。
   */
  _clip(text, lookahead, audio) {
    if (!audio || audio.stream === null || audio.stream === undefined || !this.canHear()) return null;
    if (this.mixed === 'auto') {
      const prev = this.history[this.history.length - 1];
      if (!looksForeign(text) && !looksForeign(lookahead) && !(prev && prev.foreign)) return null;
    }
    const c = this.mixedCfg;
    const tap = this.audioTap;
    const cur = this.audioCursor && this.audioCursor.stream === audio.stream ? this.audioCursor.endMs : null;
    const latest = tap.latestMs(audio.stream);
    // 先看识别引擎给的时间靠不靠得住。两种情况说明它和我们手上的声音对不上：
    //  ① 这么多字不可能这么快说完（给的时长不到正常语速的三分之一）
    //  ② 它说这句话在第 N 秒，可是声音才收到 N 秒以前（而声音确实在正常地来）
    // 对不上时不用它的时间，改成"从上一段结束的地方，听到现在为止"——宁可多听一点，也不要听错地方
    const units = unitLength(String(text || '').replace(/[\s，。！？、,.!?：:；;]/g, ''));
    const expectMs = units * 180;
    let badTiming = units >= 5 && audio.endMs - audio.startMs < expectMs * 0.35;
    if (!badTiming && latest < audio.endMs - 300) {
      if (tap.idleMs(audio.stream) > 1500) {
        // 这一路声音断了（控制端没有在发）：这一段只按文字翻
        this.mixedStats.noAudio++;
        return null;
      }
      badTiming = true;
    }
    let lo;
    let hi;
    if (badTiming) {
      this.mixedStats.badTiming = (this.mixedStats.badTiming || 0) + 1;
      if (this.mixedStats.badTiming === 3) this._say('mixed-timing', { text, audio, latest });
      hi = latest;
      lo = Math.max(cur !== null ? cur - 200 : 0, hi - Math.min(c.maxClipMs, expectMs * 1.8 + 1500));
    } else {
      // 从这一段开始前 0.3 秒听起（和上一段的声音重叠一点没关系：提示词里说了"上一条字幕已经有的不要再写"）；
      // 上一段结束和这一段开始之间有一截没写成文字的话（讲员说了西语、识别引擎没写），从那截话开始听
      lo = audio.startMs - c.padBeforeMs;
      if (cur !== null && cur < lo) {
        const from = Math.max(cur - 200, audio.startMs - c.maxGapMs);
        lo = Math.min(lo, tap.resumeMs(audio.stream, from, lo));
      }
      hi = Math.min(audio.endMs + c.padAfterMs, latest);
    }
    lo = Math.max(lo, hi - c.maxClipMs, 0);
    if (hi - lo < c.minClipMs) {
      this.mixedStats.noAudio++;
      return null;
    }
    const wav = tap.wav(audio.stream, lo, hi);
    if (!wav || wav.ms < c.minClipMs) {
      this.mixedStats.noAudio++;
      return null;
    }
    return { mimeType: 'audio/wav', data: wav.base64, ms: wav.ms, startMs: wav.startMs, endMs: wav.endMs, stream: audio.stream, fallback: badTiming || undefined };
  }

  /**
   * 识别引擎说"这里有人说话，但一个字都没认出来"（Azure 的 NoMatch：多半说的不是中文）。
   * 混合模式选了"每一段都听"时：把这几秒声音单独交给翻译引擎听，当作一段字幕（没有中文原文）。
   * a = { stream, startMs, endMs }（时间不可靠时只要有 stream，就听到刚收到的声音为止）。返回有没有处理。
   */
  handleUnrecognized(a = {}) {
    if (this.mixed !== 'always' || a.stream === null || a.stream === undefined || !this.canHear()) return false;
    const c = this.mixedCfg;
    const tap = this.audioTap;
    if (!tap.has(a.stream)) return false;
    const now = this.clock.now();
    const latest = tap.latestMs(a.stream);
    let endMs = Number.isFinite(a.endMs) && a.endMs > 0 && latest - a.endMs < 15000 ? Math.min(a.endMs, latest) : latest - 200;
    const spanMs = Number.isFinite(a.startMs) && Number.isFinite(a.endMs) && a.endMs > a.startMs ? a.endMs - a.startMs : null;
    if (spanMs !== null && spanMs < 600) return false; // 太短：咳嗽、杂音
    const cur = this.audioCursor && this.audioCursor.stream === a.stream ? this.audioCursor.endMs : null;
    if (cur !== null && cur >= endMs - c.padAfterMs) return false; // 这段声音已经算在前面的字幕里了
    // 留着的尾巴（说得比这段声音早）先提交，字幕的顺序才对
    this.segmenter.flush('nomatch');
    const cur2 = this.audioCursor && this.audioCursor.stream === a.stream ? this.audioCursor.endMs : null;
    // 识别引擎说了这段声音从哪里开始：就从那里听；没说（时间是 0）：从上一段结束的地方听起，最多 8 秒
    let lo = spanMs !== null ? a.startMs - c.padBeforeMs : cur2 !== null ? cur2 - 200 : endMs - 8000;
    if (cur2 !== null) lo = Math.max(lo, cur2 - 200);
    lo = Math.max(lo, endMs - c.audioOnlyMaxMs, 0);
    // 开头的安静部分去掉（从上一段结束的地方听起时，上一段最后一个字的尾巴不算）
    lo = spanMs === null && cur2 !== null && lo <= cur2 ? tap.resumeMs(a.stream, lo, endMs) : tap.firstSoundMs(a.stream, lo, endMs);
    endMs = Math.min(endMs + c.padAfterMs, latest);
    if (endMs - lo < c.audioOnlyMinMs) return false; // 太短：咳嗽、杂音
    const wav = tap.wav(a.stream, lo, endMs);
    if (!wav || wav.ms < c.audioOnlyMinMs) return false;
    this.audioCursor = { stream: a.stream, endMs: wav.endMs - c.padAfterMs };
    this.mixedStats.audioOnly++;
    this.mixedStats.clips++;
    this.mixedStats.clipMs += wav.ms;
    const id = ++this.seq;
    const request = {
      context: { previous: this.history.slice(-3).map((h) => ({ zh: h.zh, es: h.es })), following: '', sermonInfo: this.infoText },
      hints: [],
      audio: { mimeType: 'audio/wav', data: wav.base64, ms: wav.ms, startMs: wav.startMs, endMs: wav.endMs, stream: a.stream },
      audioOnly: true,
      noFallback: true,
    };
    const item = {
      id, zhRaw: '', zhPunct: '', zh: '', zhFixed: '', corrections: [], reason: 'audio-only', pieces: [], lookahead: '',
      committedAt: now, requestedAt: now, speculative: false, audioOnly: true, foreign: true,
      audio: { stream: a.stream, startMs: wav.startMs, endMs: wav.endMs },
      clip: { ms: wav.ms, startMs: wav.startMs, endMs: wav.endMs },
      status: 'translating',
    };
    this._start(item, () => this.translator.translate('', request), { heard: true });
    return true;
  }

  /**
   * 控制端换了识别引擎（azure / chrome）：断句参数跟着换。
   * profiles 来自配置；segmenterConfig（.env 里的 SEG_*）永远优先。
   */
  setAsrEngine(engine, profiles = {}) {
    if (!engine || engine === this.asrEngine) return false;
    this.asrEngine = engine;
    this.segmenter.configure(profiles[engine] || {}, this.segmenterConfig);
    return true;
  }

  tick() {
    this.segmenter.tick();
  }

  flush(reason) {
    this.segmenter.flush(reason);
  }

  /** 断句器预判出下一段：先开始翻译（最多同时预判几段；太久没用上的丢掉） */
  _onPreview(p) {
    if (!this.speculate || this.spec.has(specKey(p.text)) || this._isNoise(p.text)) return;
    const now = this.clock.now();
    for (const [k, v] of this.spec) if (now - v.at > 8000) this.spec.delete(k);
    // 同时在翻的猜测太多了：丢掉最早的那个（越新的越可能正好是下一段；4.7 以前是不再接新的）
    while (this.spec.size >= this.specMax) this.spec.delete(this.spec.keys().next().value);
    const corrected = this.correct(p.textPunct || p.text, p.lookahead);
    const request = this._request(corrected.text, p.lookahead, { commit: false, bible: corrected.bible, audio: p.audio });
    const promise = this._translate(corrected.text, request);
    promise.catch(() => {}); // 没用上的预判出错了也不用管
    this.spec.set(specKey(p.text), { promise, at: now, corrected, following: request.context.following, heard: Boolean(request.audio), clip: clipInfo(request.audio), doubts: request.doubts });
    this.specStats.calls++;
  }

  /**
   * 翻译请求的上下文：前三段（中文 + 译文）、后面正在说的话、讲道信息、这一段里的术语，
   * 讲章模式下还有讲章里"现在讲到的这几句"（commit = 这一段已经定稿：跟稿位置往下走）
   */
  _request(text, lookahead, { commit = false, bible = null, audio = null } = {}) {
    const context = {
      previous: this.history.slice(-3).map((h) => ({ zh: h.zh, es: h.es })),
      following: lookahead ? this.glossary.correct(lookahead, { hotBooks: this._hotBooks() }).text : '',
      sermonInfo: this.infoText,
    };
    if (bible) context.bible = { zh: bible.zh, es: bible.es, text: bible.text };
    let direct = '';
    if (this.manuscript.active) {
      const loc = this.manuscript.locateRecent(this.history.slice(-2).map((h) => h.zh), text, { commit });
      context.manuscript = this.manuscript.excerpt(loc);
      direct = this.manuscript.exactTranslation(text);
      if (commit) this._emitPosition();
    }
    const request = { context, hints: this._hints(text), direct };
    // 这一段里可能听错的词（4.12）。正在念经文的那几段已经按和合本改过了，不用再猜
    if (this.mishearing && !direct && !bible) {
      const around = [...this.history.slice(-6).map((h) => h.zh), context.following].join('\n');
      const doubts = this.mishearing.suggest(text, { around, count: commit });
      if (doubts.length) request.doubts = doubts;
    }
    // 中西文混合：带上这一段的声音；没有声音、但文字里有一串像外语的字母时，至少告诉翻译引擎那是识别引擎记下的读音
    const clip = direct ? null : this._clip(text, lookahead, audio);
    if (clip) {
      request.audio = clip;
      // 这一段大部分是那种字母（中文很少）：主引擎出错时不用备用引擎（它只能照着那串字母翻，更糟）
      if (mostlyForeign(text)) request.noFallback = true;
    } else if (looksForeign(text)) request.foreign = true;
    return request;
  }

  /**
   * 这一段里的术语（交给翻译引擎作提示）。4.12："如果你是神的话"里的"……的话"是"如果"的意思，
   * 不是"神的话（la palabra de Dios）"——现场有一次因此翻成了 Si eres la palabra de Dios
   */
  _hints(text) {
    const conditional = /(如果|假如|要是|若是|倘若|万一)[^，。！？；]*?是(神|上帝|主)的话/.test(text);
    return this.glossary
      .findTerms(text)
      .filter((t) => !(conditional && /^(神|上帝|主)的话$/.test(t.zh)))
      .map((t) => (t.flags && t.flags.has('verse') ? { zh: t.zh, es: t.es, verse: true } : { zh: t.zh, es: t.es }));
  }

  /**
   * 选了"只说中文"时，一段里一个汉字都没有、只有一两个英文字母拼的词（"turn off""do you""who is"）：
   * 讲员停下来、会众说话或者有杂音时，识别引擎猜出来的。两场现场有 5 条这样的上了大屏（"turn off"、"¿vosotros?"）。
   */
  _isNoise(text) {
    return this.mixed === 'off' && isLatinNoise(text);
  }

  /** 翻译引擎把识别错的字改对了（"马超 → 马槽"）：记下来，这一场后面再出现时提醒它（4.12） */
  _learnFrom(item, source) {
    if (!this.mishearing || !item.zhFixed || item.bible) return;
    if (!this.wordCheck || this.wordCheck.for !== this.glossary.entries) {
      this.wordCheck = createWordCheck({ bible: this.bibleIndex, glossary: this.glossary });
      this.wordCheck.for = this.glossary.entries;
    }
    for (const r of usablePairs(wordPairs(item.zhFixed, source, this.wordCheck), this.mishearing.common)) {
      if (!this.wordCheck.isTerm(r.to) && this.wordCheck.bibleCount(r.from) > 0) continue;
      this.mishearing.learn(r.from, r.to);
      this.mishearing.note(r.to);
    }
  }

  /** 翻译一段：正好是讲章里完整的句子、又有预先翻好的译文时直接用，不用等翻译引擎 */
  _translate(text, request) {
    if (request.direct) return Promise.resolve({ text: request.direct, provider: 'manuscript', fellBack: false, latencyMs: 0 });
    return this.translator.translate(text, request);
  }

  _emitPosition() {
    const pos = this.manuscript.position();
    const key = pos ? `${pos.sentence}:${pos.following}` : '';
    if (key === this.lastPos) return;
    this.lastPos = key;
    this._say('manuscript-pos', pos);
  }

  /** 断句器切下来一段：准备好（纠错、认经文、上下文……）就去翻译。准备的时候出了意外：直接翻译识别出来的原文 */
  _onCommit(seg) {
    const now = this.clock.now();
    const id = ++this.seq;
    const job = this._safe('准备翻译', () => this._prepare(seg, id, now), null) || this._plain(seg, id, now);
    this._start(job.item, job.run, { heard: job.heard });
  }

  /** 编号占好、告诉控制端，开始翻译。这一步以后这个编号一定会有着落（上大屏、跳过、或者失败） */
  _start(item, run, { heard = false } = {}) {
    this.items.set(item.id, item);
    if (item.status === 'translating') {
      this.history.push(item);
      if (this.history.length > 12) this.history.shift();
    }
    this._say('segment', item);
    if (item.status !== 'translating') return this._pump();
    let promise;
    try {
      promise = Promise.resolve(run());
    } catch (e) {
      promise = Promise.reject(e);
    }
    this._finish(item, promise, { heard });
  }

  /** 准备的时候出了意外：不纠错、不带提示，直接翻译识别出来的原文 */
  _plain(seg, id, now) {
    if (this.speculate) this.spec.clear();
    const zh = seg.textPunct || seg.text;
    const request = { context: { previous: this.history.slice(-3).map((h) => ({ zh: h.zh, es: h.es })), following: '', sermonInfo: this.infoText }, hints: [] };
    return {
      item: { id, zhRaw: seg.text, zhPunct: zh, zh, zhFixed: zh, corrections: [], reason: seg.reason, pieces: seg.pieces, lookahead: '', committedAt: now, requestedAt: now, speculative: false, status: 'translating' },
      run: () => this.translator.translate(zh, request),
      heard: false,
    };
  }

  /** 准备一段：{ item, run（去翻译）, heard（翻译引擎听不听得到声音） } */
  _prepare(seg, id, now) {
    if (this._isNoise(seg.text)) {
      // 不上大屏，也不当作后面几段的上下文；记录里留一笔（status: 'noise'）
      if (this.speculate) this.spec.clear();
      return { item: { id, zhRaw: seg.text, zh: seg.text, zhFixed: seg.text, corrections: [], reason: seg.reason, pieces: seg.pieces, committedAt: now, requestedAt: now, status: 'noise' } };
    }
    // 这一段正好是之前预判的那一段：直接用已经在翻（或者已经翻好）的结果
    let spec = this.speculate ? this.spec.get(specKey(seg.text)) : null;
    if (this.speculate) this.spec.clear(); // 切下来以后，别的预判都不会再用上
    // 有标点模型时，交给翻译的是带标点的中文（翻得更准）；控制端记录里也显示带标点的版本。
    // 预判时还不知道后面的话：现在知道了，读经纠错可能改得不一样（段尾的错字，见 PassageMatcher.correct）——
    // 改得不一样时预判的译文不能用，重新翻译
    let corrected = spec ? spec.corrected : this.correct(seg.textPunct || seg.text, seg.lookahead);
    if (spec && seg.lookahead && this.passage.active) {
      const fresh = this.correct(seg.textPunct || seg.text, seg.lookahead);
      if (specKey(fresh.text) !== specKey(spec.corrected.text)) {
        corrected = fresh;
        spec = null;
      }
    }
    // 读经对照：记下这一段读到了经文的哪里（下一段接着往下读时纠错放宽一点）
    if (this.passage.active) this.passage.observe(corrected.text);
    if (this.bible) this.bible.observe(corrected.text);
    // 这一段提到了哪卷书、念的是哪卷书的经文：记下来（以后"第几章"前面认错的书卷名按它来改）
    this.noteBooks(corrected.text);
    if (corrected.bible) {
      this.noteBooks(corrected.bible.zh);
      this._notePassage(corrected.bible);
      // 讲员念过的经文（最近的几千字）：纠错表里写了 "@@ 词" 的那几条，看的就是这里面有没有那个词
      const verse = String(corrected.bible.text || '');
      if (verse && !this.recentScripture.endsWith(verse)) this.recentScripture = `${this.recentScripture}${verse}`.slice(-4000);
    }
    // 请求（上下文）在把这一段加进"前文"之前就准备好；预判的那次翻译失败时用它重新翻译
    const request = this._request(corrected.text, seg.lookahead, { commit: true, bible: corrected.bible, audio: seg.audio });
    // 这一段要带着声音翻译，但预判的那次没有带（当时还看不出夹着外语）：预判的译文不能用
    if (spec && request.audio && !spec.heard) spec = null;
    if (spec) this.specStats.hits++;
    if (seg.audio && seg.audio.stream !== null && seg.audio.stream !== undefined) {
      const same = this.audioCursor && this.audioCursor.stream === seg.audio.stream;
      // 这一段的声音到哪里结束（下一段从这里接着听）。识别引擎给的时间对不上时（见 _clip），以实际交给翻译引擎的那一截为准
      const end = request.audio && request.audio.fallback ? request.audio.endMs : seg.audio.endMs;
      this.audioCursor = { stream: seg.audio.stream, endMs: same ? Math.max(this.audioCursor.endMs, end) : end };
    }
    if (this.mishearing) this.mishearing.note(corrected.text);
    const heard = spec ? spec.heard : Boolean(request.audio);
    // 实际交给翻译引擎听的那一截（用了预判的译文时，是预判那一次切的）
    const clip = heard ? (spec && spec.clip) || clipInfo(request.audio) : undefined;
    if (clip) {
      this.mixedStats.clips++;
      this.mixedStats.clipMs += clip.ms;
    }
    const following = spec ? spec.following : request.context.following;
    const item = {
      id,
      zhRaw: seg.text,
      zhPunct: seg.textPunct || seg.text, // 加了标点、还没纠错的中文（对比工具用）
      zh: corrected.text,
      zhFixed: corrected.text, // 程序纠错后、交给翻译引擎的中文（翻译引擎再改的，见 zh；讲道后"学习"用）
      corrections: corrected.changes,
      reason: seg.reason,
      pieces: seg.pieces,
      lookahead: following,
      committedAt: now,
      requestedAt: spec ? spec.at : now, // 翻译请求是什么时候发出的（提前翻译的话比切下来还早）
      speculative: Boolean(spec),
      // 讲章模式：交给翻译引擎的讲章参考（重放、对比工具用它重新翻译）
      manuscript: request.context.manuscript || undefined,
      // 这一段念的是哪几节经文（整本和合本里认出来的）
      bible: request.context.bible || undefined,
      // 这一段文字对应的声音（识别引擎给了时间才有）；clip = 交给翻译引擎听的那一截（中西文混合时）
      audio: seg.audio || undefined,
      clip: clip || undefined,
      foreign: looksForeign(seg.text) || undefined, // 文字里有一串像外语的字母
      doubts: spec ? spec.doubts : request.doubts, // 提醒翻译引擎"可能听错"的词（4.12，记录里留着，讲道后看提醒得对不对）
      // 4.11.1：这一段的识别结果晚到了多久（控制端断线重连后补发的整句才有，见 handleAsr）
      asrLagMs: this.asrLagMs >= 1000 ? Math.round(this.asrLagMs) : undefined,
      status: 'translating',
    };
    // 预判的那次翻译失败了（比如偶尔的 429、网络抖动）：这一段已经切下来了，重新翻译一次，不能就这样丢掉
    const run = () => (spec ? spec.promise.catch(() => this._translate(corrected.text, request)) : this._translate(corrected.text, request));
    return { item, run, heard };
  }

  /** 译文回来以后：整理、记下用了哪个引擎和多久，然后按顺序发给大屏 */
  _finish(item, promise, { heard = false } = {}) {
    this._settle(promise)
      .then((r) => {
        // 占位符（"___"）去掉；讲章预译里带着的经文出处（讲员没念）去掉
        item.es = tidyCaption(r.text, { dropReference: r.provider === 'manuscript' });
        item.provider = r.provider;
        item.fellBack = r.fellBack;
        item.primaryError = r.primaryError;
        item.latencyMs = r.latencyMs;
        if (r.tier) item.tier = r.tier; // Gemini 这一次实际用的是 priority 还是 standard
        item.translatedAt = this.clock.now();
        // 翻译引擎顺便改正过的中文；听了声音的那几段，是它听到的原话（中文 + 西语），留给后面几段当上下文
        if (r.source && (heard && !r.fellBack ? isPlausibleHeard(item.zhFixed, r.source) : isPlausibleCorrection(item.zhFixed, r.source))) {
          item.zh = r.source;
          if (!heard && !r.fellBack && r.provider !== 'manuscript') this._safe('学识别错字', () => this._learnFrom(item, r.source));
        }
        item.status = item.es ? 'ready' : 'empty';
      })
      .catch((err) => {
        item.status = 'failed';
        item.error = err.message;
        item.primaryError = (err.primaryError && err.primaryError.message) || err.message; // 主引擎是怎么说的（控制端看是不是额度用完了）
        item.translatedAt = this.clock.now();
      })
      .finally(() => this._pump());
  }

  /** 翻译引擎每次请求都有超时，正常情况下几秒之内一定有结果。万一没有（stuckMs 以后还没着落）：当作失败，后面的字幕接着走 */
  _settle(promise) {
    if (!(this.stuckMs > 0)) return promise;
    return new Promise((resolve, reject) => {
      const timer = this.clock.setTimeout(() => reject(new Error(`翻译引擎 ${Math.round(this.stuckMs / 1000)} 秒没有回应`)), this.stuckMs);
      promise.then(resolve, reject).finally(() => this.clock.clearTimeout(timer));
    });
  }

  /** 按编号顺序发出；前一段还在翻译时后一段先等着；两段挨得太近时错开 minGapMs */
  _pump() {
    if (this.pumpTimer) {
      this.clock.clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
    while (this.items.has(this.nextEmitId)) {
      const item = this.items.get(this.nextEmitId);
      if (item.status === 'translating') return;
      if (item.status !== 'ready') {
        this.items.delete(this.nextEmitId);
        this.nextEmitId++;
        this._say('caption-skipped', item);
        continue;
      }
      // 和上一条重复：整条都在上一条里说过了 → 不上大屏；开头几个词重复 → 去掉
      const d = this._safe('去掉重复', () => dedupeCaption(this.lastShownEs, item.es), { text: item.es, skip: false });
      if (d.skip) {
        item.status = 'duplicate';
        this.items.delete(this.nextEmitId);
        this.nextEmitId++;
        this._say('caption-skipped', item);
        continue;
      }
      item.es = d.text;
      const now = this.clock.now();
      let backlog = 0;
      for (let k = this.nextEmitId; this.items.get(k)?.status === 'ready'; k++) backlog++;
      const gap = backlog >= 3 ? this.catchUpGapMs : this.minGapMs;
      if (this.lastEmitAt !== null && now < this.lastEmitAt + gap) {
        this.pumpTimer = this.clock.setTimeout(() => this._pump(), this.lastEmitAt + gap - now);
        return;
      }
      item.shownAt = now;
      this.lastEmitAt = now;
      this.lastShownEs = item.es;
      this.items.delete(this.nextEmitId);
      this.nextEmitId++;
      this._say('caption', item);
    }
  }
}

/** 预判的那一段和真正切下来的那一段是不是同一段：不管标点（Azure 的定稿会加上标点） */
function specKey(text) {
  return String(text || '').replace(/[\s，。！？、；：,.!?;:…“”"'‘’]/g, '');
}

/** LLM 顺便纠正过的中文：只在看起来合理时采用（避免模型胡乱改写后影响后面的上下文） */
function isPlausibleCorrection(original, candidate) {
  if (!candidate || !/[㐀-鿿]/.test(candidate)) return false;
  const a = original.length;
  const b = candidate.length;
  return b >= a * 0.5 && b <= a * 1.6 + 4;
}

function clipInfo(audio) {
  return audio ? { ms: audio.ms, startMs: audio.startMs, endMs: audio.endMs } : null;
}

/** 翻译引擎听了声音以后写下的原话（中文 + 西语）：不是空的、也没有长得离谱就采用 */
function isPlausibleHeard(original, heard) {
  const h = String(heard || '').trim();
  if (!h) return false;
  return unitLength(h) <= unitLength(original || '') * 3 + 30;
}

/** 这一段大部分是像外语的字母（中文不到一半） */
function mostlyForeign(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u3400-\u9fff]/g) || []).length;
  const latin = (s.match(/[A-Za-z\u00C0-\u024F]/g) || []).length * 0.3;
  return latin > cjk;
}

module.exports = { Pipeline, MIXED_DEFAULTS };
