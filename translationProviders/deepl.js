const crypto = require('crypto');
const TranslationProvider = require('./base');
const { fetchWithRetry } = require('../lib/retry');
const { cleanSpokenChinese } = require('../lib/textUtils');
const { spanishBible } = require('../lib/spanishBible');

/**
 * DeepL。和以前相比多了三样东西（都不需要你手动操作）：
 *  1. context：把前面几段中文和后面正在说的话一起发给 DeepL 作为上下文（这部分不计费、也不会被翻译），
 *     半句话、代词、省略主语的句子会翻得更准
 *  2. glossary：启动时自动把 data/glossary.tsv 里的圣经书卷/人名/术语上传成 DeepL 术语表，
 *     翻译时强制使用（例如 耶和华 → Señor、法利赛人 → fariseos），内容变了会自动重新上传
 *  3. （可选）custom_instructions：用自然语言要求 DeepL 按会众用的那本西语圣经的用词翻译。
 *     默认关闭，因为可能增加延迟、不一定所有账号都支持；可以用 node sim/compare.js 实测后再决定
 *  4. 口语清理：去掉"啊、哈、呢、好，"这类语气词和"你你、这个这个"这类重复再交给 DeepL
 *     （DeepL 会把它们直译成"¿vale?""muy bien"之类）。DEEPL_CLEAN=off 可以关掉
 *  5. 接口说"请求太频繁"（429）或临时出错（5xx）时，稍等一下自动重试
 */
class DeepLProvider extends TranslationProvider {
  constructor({ apiKey, apiUrl, glossary, useGlossary = true, formality, modelType, customInstructions, address = 'vosotros', bible = spanishBible(), clean = true, retry, log = console }) {
    super();
    this.clean = clean;
    this.retry = retry || {};
    if (!apiKey) throw new Error('缺少 DEEPL_API_KEY，请检查 .env');
    this.apiKey = apiKey;
    this.apiUrl = apiUrl || 'https://api-free.deepl.com/v2/translate';
    this.baseUrl = this.apiUrl.replace(/\/v2\/translate\/?$/, '');
    this.glossary = glossary;
    this.useGlossary = useGlossary && Boolean(glossary);
    this.formality = formality || '';
    this.modelType = modelType || '';
    this.customInstructions = customInstructions ? buildCustomInstructions(address, bible) : null;
    this.log = log;
    this.glossaryId = null;
    this.glossaryHash = null;
    this.glossaryPair = null;
    this._syncing = null;
  }

  get name() {
    return 'deepl';
  }

  async init({ sourceLang = 'ZH', targetLang = 'ES' } = {}) {
    if (this.useGlossary) await this.syncGlossary(sourceLang, targetLang).catch((e) => this.log.warn(`[DeepL] 术语表同步失败，先不用术语表: ${e.message}`));
  }

  _headers(json = true) {
    const h = { Authorization: `DeepL-Auth-Key ${this.apiKey}` };
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }

  /**
   * 把本地术语表同步成 DeepL 的 glossary（内容没变就直接复用已有的）。
   * 一个 DeepL 账号能放的术语表有上限：以前自动上传、已经过时的先删掉再上传新的；
   * 还是"Too many glossaries"的话，把这个程序上传过的全部删掉再试一次（别的程序建的不动）
   */
  async syncGlossary(sourceLang = 'ZH', targetLang = 'ES') {
    if (!this.useGlossary) return;
    if (this._syncing) return this._syncing;
    this._syncing = (async () => {
      const entries = this.glossary.deeplEntries();
      if (!entries.length) return;
      const src = sourceLang.toLowerCase().slice(0, 2);
      const tgt = targetLang.toLowerCase().slice(0, 2);
      const tsv = entries.map(([a, b]) => `${a}\t${b}`).join('\n');
      const hash = crypto.createHash('sha1').update(`${src}>${tgt}\n${tsv}`).digest('hex').slice(0, 12);
      if (hash === this.glossaryHash && this.glossaryId) return;
      const name = `sermon-${src}-${tgt}-${hash}`;

      const glossaries = await this.listGlossaries();
      let found = glossaries.find((g) => g.name === name);
      const ours = glossaries.filter((g) => g.name !== name && AUTO_NAME_RE.test(g.name));
      const stale = ours.filter((g) => g.name.startsWith(`sermon-${src}-${tgt}-`));
      if (!found) {
        await this.deleteGlossaries(stale);
        let res = await this._createGlossary({ name, src, tgt, tsv });
        if (!res.ok) {
          let errText = await res.text().catch(() => '');
          if (res.status === 456 || /too many glossaries/i.test(errText)) {
            const rest = ours.filter((g) => !stale.includes(g));
            const n = await this.deleteGlossaries(rest);
            if (n) {
              res = await this._createGlossary({ name, src, tgt, tsv });
              if (!res.ok) errText = await res.text().catch(() => '');
            }
            if (!res.ok) {
              const others = glossaries.length - ours.length;
              throw new Error(`DeepL 账号里的术语表满了（${glossaries.length} 个，其中 ${others} 个不是这个程序上传的，不能替你删）。这次不带术语表，翻译照常：${errText.slice(0, 120)}`);
            }
          } else {
            throw new Error(`创建术语表失败 ${res.status}: ${errText.slice(0, 200)}`);
          }
        }
        found = await res.json();
        this.log.log(`[DeepL] 已上传术语表 ${name}（${found.entry_count ?? entries.length} 条）`);
      } else {
        this.log.log(`[DeepL] 复用已有术语表 ${name}（${found.entry_count} 条）`);
        await this.deleteGlossaries(stale);
      }
      this.glossaryId = found.glossary_id;
      this.glossaryHash = hash;
      this.glossaryPair = `${src}>${tgt}`;
    })().finally(() => {
      this._syncing = null;
    });
    return this._syncing;
  }

  /** 账号里所有的术语表：[{ glossary_id, name, source_lang, target_lang, creation_time, entry_count }] */
  async listGlossaries() {
    const list = await fetch(`${this.baseUrl}/v2/glossaries`, { headers: this._headers(false) });
    if (!list.ok) throw new Error(`列出术语表失败 ${list.status}: ${await list.text().catch(() => '')}`);
    const { glossaries = [] } = await list.json();
    return glossaries;
  }

  /** 删掉这些术语表（每次 5 个一起删），返回删掉了几个 */
  async deleteGlossaries(list) {
    let ok = 0;
    let failed = null;
    for (let i = 0; i < list.length; i += 5) {
      const rs = await Promise.allSettled(
        list.slice(i, i + 5).map((g) => fetch(`${this.baseUrl}/v2/glossaries/${encodeURIComponent(g.glossary_id)}`, { method: 'DELETE', headers: this._headers(false) })),
      );
      for (const r of rs) {
        if (r.status === 'fulfilled' && (r.value.ok || r.value.status === 404)) ok++;
        else if (!failed) failed = r.status === 'fulfilled' ? `${r.value.status}` : String(r.reason && r.reason.message);
      }
    }
    if (ok) this.log.log(`[DeepL] 删掉了 ${ok} 个以前上传的旧术语表`);
    if (failed) this.log.warn(`[DeepL] 有旧术语表删不掉（${failed}）`);
    return ok;
  }

  _createGlossary({ name, src, tgt, tsv }) {
    return fetch(`${this.baseUrl}/v2/glossaries`, {
      method: 'POST',
      headers: this._headers(true),
      body: JSON.stringify({ name, source_lang: src, target_lang: tgt, entries: tsv, entries_format: 'tsv' }),
    });
  }

  async translate(text, sourceLang, targetLang, options = {}) {
    const src = this.clean ? cleanSpokenChinese(text) : text;
    const body = { text: [src], source_lang: sourceLang, target_lang: targetLang };
    const ctx = buildContext(options.context, this.clean);
    if (ctx) body.context = ctx;
    const pair = `${String(sourceLang).toLowerCase().slice(0, 2)}>${String(targetLang).toLowerCase().slice(0, 2)}`;
    if (this.glossaryId && this.glossaryPair === pair) body.glossary_id = this.glossaryId;
    if (this.formality) body.formality = this.formality;
    if (this.modelType) body.model_type = this.modelType;
    if (this.customInstructions) body.custom_instructions = this.customInstructions;

    let res = await this._post(body, options.signal);
    // 某个可选参数不被当前账号/语言支持时：去掉它重试，并在本次运行中不再使用（每次只去掉报错里提到的那一个）
    for (let attempt = 0; attempt < 3; attempt++) {
      if (res.status === 456) throw new Error('DeepL 接口报错 456: 本月的翻译额度已经用完（DeepL 账户页面可以查看用量）');
      if (res.ok || res.status < 400 || res.status >= 500 || res.status === 429) break;
      const errText = await res.text().catch(() => '');
      let dropped = '';
      if (body.model_type && /model[_ ]?type|quality_optimized|latency_optimized|\bmodel\b/i.test(errText)) {
        this.modelType = '';
        delete body.model_type;
        dropped = 'model_type';
      } else if (body.custom_instructions && /custom|instruction/i.test(errText)) {
        this.customInstructions = null;
        delete body.custom_instructions;
        dropped = 'custom_instructions';
      } else if (body.glossary_id && /glossar/i.test(errText)) {
        this.glossaryId = null;
        delete body.glossary_id;
        dropped = 'glossary';
      } else if (body.formality && /formality/i.test(errText)) {
        this.formality = '';
        delete body.formality;
        dropped = 'formality';
      }
      if (!dropped) throw new Error(`DeepL 接口报错 ${res.status}: ${errText.slice(0, 300)}`);
      this.log.warn(`[DeepL] ${dropped} 不可用，已关闭: ${errText.slice(0, 160)}`);
      res = await this._post(body, options.signal);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      if (res.status === 456) throw new Error('DeepL 接口报错 456: 本月的翻译额度已经用完（DeepL 账户页面可以查看用量）');
      if (res.status === 429) throw new Error('DeepL 接口报错 429: 请求太频繁，DeepL 暂时拒绝（已自动重试过）');
      throw new Error(`DeepL 接口报错 ${res.status}: ${errText.slice(0, 300)}`);
    }
    const data = await res.json();
    return data.translations?.[0]?.text ?? '';
  }

  _post(body, signal) {
    return fetchWithRetry(
      () => fetch(this.apiUrl, { method: 'POST', headers: this._headers(true), body: JSON.stringify(body), signal }),
      { ...this.retry, signal },
    );
  }
}

/** DeepL 的 context 就是一段普通文字：前面两三段中文 + 后面正在说的话 */
function buildContext(context = {}, clean = false) {
  const tidy = clean ? cleanSpokenChinese : (x) => x;
  const prev = (context.previous || []).slice(-3).map((p) => tidy(p.zh)).join('');
  const following = context.following ? tidy(context.following) : '';
  const out = `${prev}${following ? `……${following}` : ''}`;
  return out.slice(-600);
}

function buildCustomInstructions(address, bible) {
  return [
    'This is a live transcript of a Chinese Protestant sermon. Translate faithfully and concisely for on-screen subtitles.',
    `Use the vocabulary of the ${bible.name} Bible for biblical names, book titles, quotations and theological terms (e.g. 耶和华 = ${bible.id === 'RVR1960' ? 'Jehová' : 'el Señor'}, gracia, justificación).`,
    address === 'ustedes'
      ? 'Address the congregation with "ustedes".'
      : 'Address the congregation with "vosotros" (Spain).',
    'Write Bible references with numbers, e.g. Romanos 8:28.',
    'The text is spoken Chinese cut into short pieces: omit filler particles and hesitations, and translate an unfinished piece as an unfinished phrase.',
  ];
}

// 这个程序自动上传的术语表的名字："sermon-zh-es-" + 内容的哈希（12 位）
const AUTO_NAME_RE = /^sermon-[a-z]{2}-[a-z]{2}-[0-9a-f]{12}$/;

module.exports = DeepLProvider;
module.exports.buildContext = buildContext;
module.exports.AUTO_NAME_RE = AUTO_NAME_RE;
