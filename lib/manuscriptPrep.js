/**
 * 讲章预译：控制端保存讲章以后，在后台用翻译引擎（Gemini / Claude / OpenAI 兼容接口）把讲章逐句预先翻成西语，
 * 存在 data/manuscript-es.json。讲道时，跟稿找到的"现在讲到的这一句"连同预先翻好的西语一起交给翻译引擎：
 * 读经时字幕用会众那本西语圣经的说法（.env 的 SPANISH_BIBLE，见 lib/spanishBible.js）。
 *
 * 怎么翻才不会错位（第 4.4 版实测发现的问题）：
 *  - 经文/引文（讲章里引号中的句子）一句一句单独翻，前后各给一句作参考：和合本和西语圣经断句不一样，
 *    好几句一起翻时，模型常常把下一句的经文放到这一句里，后面的就整体错开一句
 *  - 讲员自己的话十几句一组翻，但要模型把每一句中文原样抄回来（"zh"），对不上的那一组拆开一句一句重翻
 *
 * 不影响直播字幕：讲道已经开始（正在识别）时一次只发一个请求、每个请求之间歇一会儿；出错了过一会儿再试，
 * 试几次都不行就跳过那几句（讲章模式照样能用，只是那几句没有现成的译文）。额度用完、key 不对时马上停下。
 */

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { isFatalError } = require('./translator');
const { BibleMatcher } = require('./bible');
const { VERSIONS } = require('./spanishBible');

const CJK_G = /[㐀-鿿]/g;
const FORMAT_VERSION = 2; // 第 1 版（4.4.0）存的经文译文可能错位，不再用

function systemPrompt(address = 'vosotros', bible = VERSIONS.NVI) {
  const vos = address === 'ustedes' ? '"ustedes"' : '"vosotros" (Spanish of Spain)';
  return `You prepare Spanish subtitles for a sermon in a Chinese-speaking Protestant church in Spain. You receive numbered lines from the pastor's written manuscript and translate each numbered line into Spanish, separately.

- Natural, faithful Spanish of Spain that is easy to read on a screen, with correct spelling and accents. Address the congregation with ${vos}; one person with "tú".
- Bible quotations (Chinese Union Version, usually between quotation marks): use the wording of the ${bible.name}, but ONLY for the words of that line. A verse is often split over several lines, and the Chinese and Spanish Bibles divide verses differently: each line gets only its own part, never words that belong to the line before or after.
- Names, books and theological terms as in the ${bible.name} (${bible.id === 'RVR1960' ? '耶和华 → Jehová, 安息日 → día de reposo' : bible.id === 'NVI' ? '耶和华 → el Señor, 安息日 → sábado' : '耶和华 as that Bible writes it'}, 以色列的圣者 → el Santo de Israel, 弥赛亚 → el Mesías, 燔祭 → holocaustos). Bible references as in Spanish Bibles (以赛亚书 1:18 → Isaías 1:18).
- Capitalize Dios, Señor, Jesús, Cristo, Espíritu Santo.
- Text marked as context only helps you understand; never translate it.
- One item per numbered line, in the same order: copy the Chinese line exactly into "zh" and put its translation in "es". Never merge, split, skip or add lines, and add no notes.

Reply with JSON only: {"lines": [{"zh": "<Chinese of line 1>", "es": "<Spanish of line 1>"}, ...]}`;
}

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    lines: {
      type: 'ARRAY',
      items: { type: 'OBJECT', properties: { zh: { type: 'STRING' }, es: { type: 'STRING' } }, required: ['zh', 'es'], propertyOrdering: ['zh', 'es'] },
    },
  },
  required: ['lines'],
};

/** 模型回复里取出 [{ zh, es }]（也接受旧格式：只有译文的字符串数组，这时 zh 是 null）；格式不对返回 null */
function parseLines(raw) {
  const s = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    const obj = JSON.parse(s.slice(a, b + 1));
    const lines = Array.isArray(obj.lines) ? obj.lines : Array.isArray(obj.translations) ? obj.translations : null;
    if (!lines) return null;
    const out = [];
    for (const x of lines) {
      if (typeof x === 'string') out.push({ zh: null, es: x.trim() });
      else if (x && typeof x.es === 'string') out.push({ zh: typeof x.zh === 'string' ? x.zh : null, es: x.es.trim() });
      else return null;
    }
    return out;
  } catch {
    return null;
  }
}

const cjkOf = (t) => (String(t || '').match(CJK_G) || []).join('');

/** 模型抄回来的中文和原句是不是同一句（字的二元组重合度） */
function sameLine(a, b) {
  const x = cjkOf(a);
  const y = cjkOf(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const grams = (s) => {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) || 0) + 1);
    return m;
  };
  const gx = grams(x);
  const gy = grams(y);
  let common = 0;
  for (const [k, n] of gx) common += Math.min(n, gy.get(k) || 0);
  const total = Math.max(1, x.length - 1 + y.length - 1);
  return (2 * common) / total >= 0.75;
}

/** 译文长得不正常（多半把前后句的经文也放进来了）：西语一般是汉字数的 2–5 倍 */
function tooLong(zh, es) {
  return String(es || '').length > 8 * cjkOf(zh).length + 40;
}

/**
 * 还没有译文的句子分组：经文/引文一句一组（单独翻）；讲员自己的话按顺序一组最多 maxLines 句、maxChars 个汉字，
 * 换段时如果这一组已经不少了就另起一组。返回 [{ items: [句子], solo }]
 */
function makeGroups(sentences, has, { maxLines = 12, maxChars = 450 } = {}) {
  const groups = [];
  let cur = [];
  let chars = 0;
  const flush = () => {
    if (cur.length) groups.push({ items: cur, solo: false });
    cur = [];
    chars = 0;
  };
  for (const s of sentences) {
    if (has(s)) {
      flush();
      continue;
    }
    if (s.quote) {
      flush();
      groups.push({ items: [s], solo: true });
      continue;
    }
    const c = (s.text.match(CJK_G) || []).length;
    const newPara = cur.length && cur[cur.length - 1].para !== s.para;
    if (cur.length && (cur.length >= maxLines || chars + c > maxChars || (newPara && cur.length >= 6))) flush();
    cur.push(s);
    chars += c;
  }
  flush();
  return groups;
}

class ManuscriptPrep extends EventEmitter {
  /**
   * @param {object} o
   * @param {object} o.provider  有 complete() 的翻译引擎（Gemini / Claude / OpenAI 兼容）；DeepL 不行
   * @param {string} o.file      译文存在哪里（data/manuscript-es.json）
   * @param {function} [o.isBusy] 讲道是不是已经开始了（正在识别）：是的话放慢，不和直播字幕抢额度
   */
  constructor({ provider, file, log = console, isBusy = () => false, sleep, retryDelaysMs = [5000, 20000], busyPauseMs = 2000, timeoutMs = 90000, bible = null } = {}) {
    super();
    this.provider = provider;
    this.file = file;
    // 整本和合本（lib/bible.js）：讲章里引的经文先查出是哪一节，告诉模型（译本的说法更准）
    this.bible = bible;
    this.bibleRefs = new Set(); // 已经带着经文出处翻过的句子
    this.refs = new Map(); // 句子key → { zh, es, text }
    this.log = log;
    this.isBusy = isBusy;
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.retryDelaysMs = retryDelaysMs;
    this.busyPauseMs = busyPauseMs;
    this.timeoutMs = timeoutMs;
    this.runId = 0;
    this.state = { running: false, done: 0, total: 0, failed: 0, error: '' };
    this.solo = new Set(); // 单独翻、核对过的句子（读经时可以直接用这些译文）
    this.lines = this.load();
  }

  get available() {
    return Boolean(this.provider && typeof this.provider.complete === 'function');
  }

  /** 读取已经翻好的译文 { 句子key: 译文 }；旧格式（4.4.0）的经文译文可能错位，不用 */
  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!data || data.version !== FORMAT_VERSION || (data.bible || 'RVR1960') !== this._bible().id || typeof data.lines !== 'object' || !data.lines) return {};
      this.solo = new Set(Array.isArray(data.solo) ? data.solo : []);
      this.bibleRefs = new Set(Array.isArray(data.bibleRefs) ? data.bibleRefs : []);
      return data.lines;
    } catch {
      return {};
    }
  }

  save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const data = {
        version: FORMAT_VERSION,
        bible: this._bible().id, // 换了译本：以前的译文不再用
        model: this.provider?.model || this.provider?.name || '',
        updatedAt: new Date().toISOString(),
        lines: this.lines,
        solo: [...this.solo].filter((k) => this.lines[k]),
        bibleRefs: [...this.bibleRefs].filter((k) => this.lines[k]),
      };
      fs.writeFileSync(this.file, JSON.stringify(data, null, 1), 'utf8');
    } catch (e) {
      this.log.warn(`[讲章预译] 保存失败: ${e.message}`);
    }
  }

  status() {
    return { ...this.state, available: this.available };
  }

  stop() {
    this.runId++;
    if (this.state.running) {
      this.state.running = false;
      this.emit('progress', this.status());
    }
  }

  /**
   * 开始（或重新开始）预译：只翻还没有译文的句子；讲章换了，上一次没翻完的就不再翻。
   * 返回一个 Promise（全部做完时 resolve），一般不用等它。
   */
  start(manuscript, opts = {}) {
    // 和合本还在载入：等它载入好再开始（预译不赶时间）
    if (this.bible && !this.bible.ready && typeof this.bible.load === 'function') {
      const id = ++this.runId;
      return Promise.resolve(this.bible.load()).then(() => (id === this.runId ? this._start(manuscript, opts) : this.status()));
    }
    return this._start(manuscript, opts);
  }

  /** 讲章里的经文/引文各是哪一节（按顺序查：讲章一般接着往下引） */
  _findRefs(sentences) {
    this.refs = new Map();
    if (!this.bible || !this.bible.ready) return;
    const m = new BibleMatcher(this.bible);
    for (const s of sentences) {
      if (!s.quote) continue;
      const ref = m.refFor(s.text);
      m.observe(s.text);
      if (ref) this.refs.set(s.key, ref);
    }
  }

  _start(manuscript, { sermonInfo = '', concurrency = 3 } = {}) {
    const id = ++this.runId;
    const sentences = manuscript.sentences;
    const keep = new Set(sentences.map((s) => s.key));
    // 换了讲章：只留下这篇讲章用得到的译文（同样的句子不用重新翻）
    for (const k of Object.keys(this.lines)) if (!keep.has(k)) delete this.lines[k];
    for (const k of [...this.solo]) if (!keep.has(k)) this.solo.delete(k);
    // 经文查得出是哪一节、但以前翻的时候还不知道（4.4 版）：重新翻这几句
    this._findRefs(sentences);
    for (const [k] of this.refs) {
      if (this.lines[k] && !this.bibleRefs.has(k)) {
        delete this.lines[k];
        this.solo.delete(k);
      }
    }
    const groups = makeGroups(sentences, (s) => Boolean(this.lines[s.key]));
    const total = sentences.length;
    const done = () => sentences.filter((s) => this.lines[s.key]).length;
    this.state = { running: Boolean(groups.length) && this.available, done: done(), total, failed: 0, error: this.available ? '' : '翻译引擎不支持预译（要用 Gemini / Claude）' };
    this.emit('progress', this.status(), this.lines, this.solo);
    if (!groups.length || !this.available) return Promise.resolve(this.status());

    const queue = groups.slice();
    const info = String(sermonInfo || '').trim().slice(0, 800);
    this.fatal = null;
    const worker = async () => {
      while (queue.length && id === this.runId && !this.fatal) {
        const group = queue.shift();
        const out = await this._translateGroup(group, sentences, info, id);
        if (id !== this.runId) return;
        if (this.fatal) {
          // 额度用完、key 不对：后面的不再翻
          this.state.failed += group.items.length + queue.reduce((n, g) => n + g.items.length, 0);
          queue.length = 0;
          break;
        }
        if (out === 'split') {
          // 句数对不上、抄回来的中文对不上：拆成一句一句再翻
          queue.unshift(...group.items.map((s) => ({ items: [s], solo: true })));
          continue;
        }
        if (out) {
          group.items.forEach((s, i) => {
            if (!out[i]) return;
            this.lines[s.key] = out[i].es;
            if (group.solo && out[i].verified) this.solo.add(s.key);
            else this.solo.delete(s.key);
            if (this.refs.has(s.key)) this.bibleRefs.add(s.key);
          });
          this.save();
          if (!this.state.failed) this.state.error = '';
        } else {
          this.state.failed += group.items.length;
        }
        this.state.done = done();
        this.emit('progress', this.status(), this.lines, this.solo);
        if (this.isBusy()) await this.sleep(this.busyPauseMs);
      }
    };
    const n = Math.max(1, Math.min(concurrency, queue.length));
    const workers = [];
    for (let i = 0; i < n; i++) {
      // 讲道已经开始时只用一个
      if (i > 0 && this.isBusy()) break;
      workers.push(worker());
    }
    return Promise.all(workers).then(() => {
      if (id !== this.runId) return this.status();
      this.state.running = false;
      this.state.done = done();
      if (this.state.failed && !this.state.error) this.state.error = `${this.state.failed} 句没有翻成`;
      this.emit('progress', this.status(), this.lines, this.solo);
      return this.status();
    });
  }

  /** 会众用哪一本西语圣经（翻译引擎那边从 .env 读的） */
  _bible() {
    return (this.provider && this.provider.bible) || VERSIONS.NVI;
  }

  _userMessage(group, sentences, info, reminder) {
    const first = group.items[0];
    const parts = [];
    if (info) parts.push(`Sermon information:\n${info}`);
    if (first.heading) parts.push(`Section: ${first.heading}`);
    if (group.solo) {
      const prev = sentences[first.index - 1];
      const next = sentences[first.index + 1];
      if (prev) parts.push(`Context before (do not translate): ${prev.text}`);
      parts.push(`Lines:\n1. ${first.text}`);
      if (next) parts.push(`Context after (do not translate): ${next.text}`);
      const ref = this.refs.get(first.key);
      if (ref) parts.push(`Line 1 quotes ${ref.es} (${ref.zh}). Chinese Union Version of that passage (only for reference): ${String(ref.text).slice(0, 300)}\nUse the ${this._bible().name} wording of ${ref.es}, but only for the words that are in line 1.`);
      if (reminder) parts.push('Translate only line 1 itself: leave out any words of the verse that are in the context lines.');
    } else {
      parts.push(`Lines:\n${group.items.map((s, i) => `${i + 1}. ${s.text}`).join('\n')}`);
    }
    return parts.join('\n\n');
  }

  /**
   * 翻一组句子：成功返回 [{ es, verified }]；句数或抄回来的中文对不上返回 'split'；试了几次都失败返回 null。
   * verified = 单独翻、抄回来的中文对得上、长度正常（读经时可以直接用）
   */
  async _translateGroup(group, sentences, info, id) {
    const system = systemPrompt(this.provider.address, this._bible());
    let reminder = false;
    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt++) {
      if (id !== this.runId) return null;
      // 一个请求最多等 90 秒（网络卡住时不要一直挂着）
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(new Error('等了 90 秒没有回应')), this.timeoutMs) : null;
      try {
        const user = this._userMessage(group, sentences, info, reminder);
        const raw = await this.provider.complete({ system, user, schema: SCHEMA, maxTokens: 8192, signal: ctl ? ctl.signal : undefined });
        const lines = parseLines(raw);
        if (!lines || !lines.length) throw new Error('回复的格式不对');
        if (!group.solo) {
          // 一组：句数要对得上，每一句抄回来的中文也要对得上，否则拆开一句一句翻
          const ok = lines.length === group.items.length && lines.every((l, i) => l.zh && sameLine(l.zh, group.items[i].text));
          return ok ? lines.map((l) => ({ es: l.es, verified: false })) : 'split';
        }
        const s = group.items[0];
        const es = lines.length === 1 ? lines[0].es : lines.map((l) => l.es).join(' ');
        const echoed = lines.length === 1 && (!lines[0].zh || sameLine(lines[0].zh, s.text));
        if (tooLong(s.text, es) && !reminder) {
          // 译文太长：多半把前后句的经文也翻进来了，提醒一次再翻
          reminder = true;
          attempt--;
          continue;
        }
        return [{ es, verified: echoed && lines.length === 1 && !tooLong(s.text, es) }];
      } catch (e) {
        this.state.error = String(e.message || e).slice(0, 200);
        // 额度用完（402）、key 不对：再试也没用，整个预译先停下来（问题解决后再点一次「保存讲章」）
        if (isFatalError(e)) {
          if (!this.fatal) this.log.warn(`[讲章预译] ${this.state.error}`);
          this.fatal = e;
          return null;
        }
        this.log.warn(`[讲章预译] ${this.state.error}`);
        if (attempt < this.retryDelaysMs.length) await this.sleep(this.retryDelaysMs[attempt]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return null;
  }
}

module.exports = { ManuscriptPrep, makeGroups, parseLines, systemPrompt, sameLine, FORMAT_VERSION };
