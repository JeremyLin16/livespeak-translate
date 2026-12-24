const TranslationProvider = require('./base');
const { buildSystemPrompt, buildUserMessage, parseLlmOutput } = require('./prompt');
const { spanishBible } = require('../lib/spanishBible');
const { fetchWithRetry } = require('../lib/retry');
const { newUsage, addUsage } = require('../lib/usage');

/**
 * Google Gemini（Gemini API 的 generateContent 接口）。和 Claude 用同一套提示词：
 * 带着前文、讲道信息和术语表翻译，顺便根据上下文纠正识别错字。
 *
 * 直播字幕最怕慢，所以：
 *  - 默认用 gemini-3.5-flash-lite（快、便宜）；想要更好的译文可以换 gemini-3.5-flash
 *  - "思考"开到最低（thinkingLevel = minimal；模型不支持 minimal 时自动改成 low）
 *  - 让模型直接输出 JSON（responseMimeType），省得解析出错
 *  - 讲道内容会谈到罪、暴力、淫乱这类话题，把安全过滤调到不拦截，免得整段被拦下没有字幕
 *  - 中西文混合讲道（4.9）：请求里带着这一段的声音（options.audio = { mimeType, data: base64 }）时，
 *    声音和文字一起交给模型（inlineData），它自己听讲员说的西班牙语。模型不接受声音（400）时自动改回只看文字
 *  - （可选）GEMINI_SERVICE_TIER=priority：Google 的"优先处理"，高峰时段也不排队（贵约八成，要 Tier 2 以上的付费项目；
 *    账号不支持时自动改回普通）。每次回复带着这一次实际用的是哪一档（x-gemini-service-tier），记在字幕记录里
 */

const SAFETY_CATEGORIES = [
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
];

const THINKING_ORDER = ['minimal', 'low', 'medium', 'high'];

class GeminiProvider extends TranslationProvider {
  constructor({ apiKey, model, apiUrl, thinkingLevel, temperature, serviceTier, address = 'vosotros', bible = spanishBible(), retry, label = 'gemini', log = console }) {
    super();
    this.log = log;
    if (!apiKey) throw new Error('缺少 GEMINI_API_KEY，请检查 .env');
    this.apiKey = apiKey;
    this.model = String(model || 'gemini-3.5-flash-lite').replace(/^models\//, '');
    this.apiUrl = (apiUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    // 'minimal' | 'low' | ... ；'off' 或 'none' 表示不发送这一项（用模型的默认值）
    const lvl = String(thinkingLevel || 'minimal').toLowerCase();
    this.thinkingLevel = lvl === 'off' || lvl === 'none' || lvl === 'default' ? null : lvl;
    // Gemini 3 以后的模型官方建议保持默认温度（调低反而可能出现重复、绕圈），所以默认不发送
    this.temperature = temperature === undefined || temperature === null || temperature === '' || Number.isNaN(Number(temperature)) ? null : Number(temperature);
    this.address = address;
    this.bible = bible; // 会众用哪一本西语圣经（.env 的 SPANISH_BIBLE，见 lib/spanishBible.js）
    this.retry = retry || {};
    this.label = label;
    // 'priority' | 'flex' | 'standard'；不填 = 不发送（普通）
    const tier = String(serviceTier || '').trim().toLowerCase();
    this.serviceTier = ['priority', 'flex', 'standard'].includes(tier) ? tier : null;
    this.useSchema = true;
    this.audioOk = true; // 模型能不能听声音（报错说不支持以后改成 false，这次运行不再发声音）
    this.systemPrompts = new Map();
    // 这次开机以来用了多少（4.10，控制端显示；对照 AI Studio 的账单估算每场讲道花多少）：
    // 请求次数、输入 / 输出 token（输出包括"思考"用掉的）。没回来的、被丢掉的提前翻译也算（Google 一样收费）
    this.usage = newUsage(this.model);
  }

  /** 记下一次回复用了多少 token（Gemini 回复里的 usageMetadata） */
  _count(data, { audio = false } = {}) {
    const u = (data && data.usageMetadata) || {};
    addUsage(this.usage, {
      input: u.promptTokenCount,
      output: (Number(u.candidatesTokenCount) || 0) + (Number(u.thoughtsTokenCount) || 0),
      cached: u.cachedContentTokenCount,
      audio,
    });
  }

  /** 能把一段声音和文字一起交给它（中西文混合讲道用） */
  get supportsAudio() {
    return this.audioOk;
  }

  get name() {
    return this.label;
  }

  _system(targetLang) {
    if (!this.systemPrompts.has(targetLang)) {
      this.systemPrompts.set(targetLang, buildSystemPrompt({ targetLang, address: this.address, bible: this.bible }));
    }
    return this.systemPrompts.get(targetLang);
  }

  _body(text, targetLang, options) {
    const ctx = options.context || {};
    const generationConfig = {
      // 思考用掉的 token 也算在里面：留足余量，免得 JSON 被截断
      maxOutputTokens: this.thinkingLevel === 'minimal' ? 800 : 2048,
      responseMimeType: 'application/json',
    };
    if (this.useSchema) {
      generationConfig.responseSchema = {
        type: 'OBJECT',
        properties: { zh: { type: 'STRING' }, translation: { type: 'STRING' } },
        required: ['zh', 'translation'],
        propertyOrdering: ['zh', 'translation'],
      };
    }
    if (this.thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel: this.thinkingLevel };
    if (this.temperature !== null) generationConfig.temperature = this.temperature;
    // 这一段的声音（16 kHz 的 WAV，base64）：放在文字前面
    const audio = this.audioOk && options.audio && options.audio.data ? options.audio : null;
    const parts = [];
    if (audio) parts.push({ inlineData: { mimeType: audio.mimeType || 'audio/wav', data: audio.data } });
    parts.push({
      text: buildUserMessage({
        text,
        targetLang,
        previous: (ctx.previous || []).slice(-3),
        following: ctx.following,
        sermonInfo: ctx.sermonInfo,
        manuscript: ctx.manuscript,
        bible: ctx.bible,
        hints: options.hints || [],
        doubts: options.doubts || [],
        version: this.bible,
        audio: Boolean(audio),
        audioOnly: Boolean(audio && options.audioOnly),
        // 本来要带声音、但这个模型听不了：至少告诉它那串字母是识别引擎记下的读音
        foreign: Boolean(options.foreign || (options.audio && !audio)),
      }),
    });
    const body = {
      systemInstruction: { parts: [{ text: this._system(targetLang) }] },
      contents: [{ role: 'user', parts }],
      generationConfig,
      safetySettings: SAFETY_CATEGORIES.map((category) => ({ category, threshold: 'BLOCK_NONE' })),
    };
    if (this.serviceTier) body.service_tier = this.serviceTier;
    return body;
  }

  async translate(text, sourceLang, targetLang, options = {}) {
    // 400（某个参数这个模型不支持）时去掉那一项重试，并在这次运行里记住，最多调整 3 次
    for (let attempt = 0; ; attempt++) {
      // 只有声音、没有文字的一段：模型听不了声音就没法翻
      if (options.audioOnly && !(this.audioOk && options.audio && options.audio.data)) throw new Error(`${this.model} 不能听声音：这一段没有文字，翻不了`);
      // 记下这一次实际发出去的设置：同时有好几个请求时，别的请求可能已经调整过了
      const sent = { level: this.thinkingLevel, schema: this.useSchema, temperature: this.temperature, tier: this.serviceTier, audio: Boolean(this.audioOk && options.audio && options.audio.data) };
      const body = this._body(text, targetLang, options);
      const res = await fetchWithRetry(
        () =>
          fetch(`${this.apiUrl}/models/${encodeURIComponent(this.model)}:generateContent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
            body: JSON.stringify(body),
            signal: options.signal,
          }),
        { ...this.retry, signal: options.signal },
      );
      if (res.ok) {
        const data = await res.json();
        this._count(data, { audio: sent.audio });
        const out = this._parse(data);
        // 这一次实际用的是哪一档（priority 额度用完时 Google 会自动降级成 standard）
        const tier = res.headers && typeof res.headers.get === 'function' ? res.headers.get('x-gemini-service-tier') : null;
        if (tier) out.tier = String(tier).toLowerCase();
        return out;
      }
      const errText = await res.text().catch(() => '');
      if ((res.status === 400 || res.status === 403) && attempt < 3 && this._adjustFor(errText, sent)) continue;
      throw new Error(describeError(res.status, errText, this.model));
    }
  }

  /**
   * 根据 400 的报错内容，去掉/调整不被支持的那一项；返回 false 表示不是参数问题。
   * sent = 这次请求实际用的设置：别的请求已经调整过的话，这里不再重复调整，直接用现在的设置重试
   */
  _adjustFor(errText, sent) {
    const e = String(errText);
    if (sent.tier && /service[_ ]?tier|priority|flex/i.test(e)) {
      if (this.serviceTier === sent.tier) {
        this.serviceTier = null;
        this.log.warn(`[gemini] 这个账号不能用 ${sent.tier}（"优先处理"要 Tier 2 以上的付费项目），改回普通处理。Google 的说明：${e.slice(0, 160)}`);
      }
      return true;
    }
    if (sent.level && /thinking/i.test(e)) {
      if (this.thinkingLevel === sent.level) {
        // 这个模型不支持 "minimal" → 改成 "low"；还不行（比如根本不能设置思考）→ 不再发送，用模型默认值
        this.thinkingLevel = sent.level === THINKING_ORDER[0] ? THINKING_ORDER[1] : null;
        this.log.warn(`[gemini] ${this.model} 不支持思考级别 "${sent.level}"，改为 ${this.thinkingLevel ? `"${this.thinkingLevel}"` : '模型默认值（可能会慢一些）'}`);
      }
      return true;
    }
    if (sent.schema && /schema|property_?ordering|propertyOrdering/i.test(e)) {
      this.useSchema = false;
      return true;
    }
    if (sent.temperature !== null && /temperature/i.test(e)) {
      this.temperature = null;
      return true;
    }
    // 这个模型不接受声音（或者不认这种格式）：这次运行不再发声音，只看文字翻译
    if (sent.audio && /audio|inline_?data|mime|modalit|media/i.test(e)) {
      if (this.audioOk) {
        this.audioOk = false;
        this.log.warn(`[gemini] ${this.model} 不接受声音，中西文混合的句子改成只看文字翻译（西语的部分会不准）。Google 的说明：${e.slice(0, 200)}`);
      }
      return true;
    }
    return false;
  }

  /**
   * 通用的一次问答（讲章预译用，见 lib/manuscriptPrep.js）：不赶时间，思考级别默认 low，译文更好。
   * schema = 回复的 JSON 结构（Gemini 的 responseSchema 格式），不支持时自动去掉。返回模型回复的文字。
   */
  async complete({ system, user, schema = null, maxTokens = 4096, thinkingLevel = 'low', signal } = {}) {
    for (let attempt = 0; ; attempt++) {
      const level = this.prepThinking === undefined ? thinkingLevel : this.prepThinking;
      const useSchema = schema && this.prepSchema !== false;
      const generationConfig = { maxOutputTokens: maxTokens, responseMimeType: 'application/json' };
      if (useSchema) generationConfig.responseSchema = schema;
      if (level) generationConfig.thinkingConfig = { thinkingLevel: level };
      const body = {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig,
        safetySettings: SAFETY_CATEGORIES.map((category) => ({ category, threshold: 'BLOCK_NONE' })),
      };
      const res = await fetchWithRetry(
        () =>
          fetch(`${this.apiUrl}/models/${encodeURIComponent(this.model)}:generateContent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
            body: JSON.stringify(body),
            signal,
          }),
        { ...this.retry, signal },
      );
      if (res.ok) {
        const data = await res.json();
        this._count(data);
        const cand = data && Array.isArray(data.candidates) ? data.candidates[0] : null;
        const raw = cand ? (cand.content?.parts || []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('') : '';
        if (!raw.trim()) throw new Error(`Gemini 返回了空内容（${cand?.finishReason || data?.promptFeedback?.blockReason || '原因不明'}）`);
        return raw;
      }
      const errText = await res.text().catch(() => '');
      if (res.status === 400 && attempt < 3) {
        if (level && /thinking/i.test(errText)) {
          // 这个模型不支持 "low" → 试 "minimal"；还不行 → 不设置思考级别
          this.prepThinking = level === 'low' ? 'minimal' : null;
          continue;
        }
        if (useSchema && /schema/i.test(errText)) {
          this.prepSchema = false;
          continue;
        }
      }
      throw new Error(describeError(res.status, errText, this.model));
    }
  }

  _parse(data) {
    const cand = data && Array.isArray(data.candidates) ? data.candidates[0] : null;
    if (!cand) {
      const reason = data?.promptFeedback?.blockReason;
      throw new Error(reason ? `Gemini 拦下了这一段（${reason}）` : 'Gemini 没有返回译文');
    }
    // 思考过程（thought: true）不要；只取正式回答
    const raw = (cand.content?.parts || []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
    if (!raw.trim()) {
      throw new Error(`Gemini 返回了空内容（${cand.finishReason || '原因不明'}）`);
    }
    const parsed = parseLlmOutput(raw);
    return { text: parsed.text, source: parsed.source };
  }
}

function describeError(status, errText, model) {
  let msg = '';
  let quota = '';
  try {
    const err = JSON.parse(errText).error || {};
    msg = err.message || '';
    // 429 时 Google 会说明是哪一项额度用完了（每分钟 / 每天多少次）
    const qf = (err.details || []).find((d) => /QuotaFailure/.test(d['@type'] || ''));
    const v = qf && qf.violations && qf.violations[0];
    if (v) quota = `（${/PerDay/i.test(v.quotaId || '') ? '每天' : /PerMinute/i.test(v.quotaId || '') ? '每分钟' : ''}最多 ${v.quotaValue || '?'} 次：${v.quotaId || ''}）`;
  } catch {
    msg = errText;
  }
  msg = String(msg).slice(0, 300);
  if (status === 402) return 'Gemini 预付费额度用完了（402）：这个账号的所有 key 都停了。到 AI Studio 的 Billing 页面充值（可以打开自动充值 auto-reload），付款后几分钟内恢复';
  if (status === 429) return `Gemini 请求太频繁或额度用完（429）${quota}：免费版能发的请求数有限，讲道时建议在 AI Studio 开通付费（Billing）。${msg}`;
  if (status === 400 && /api key/i.test(msg)) return `Gemini API key 不对（400）：请检查 .env 里的 GEMINI_API_KEY`;
  if (status === 401 || status === 403) return `Gemini 拒绝访问（${status}）：API key 不对或没有权限。${msg}`;
  if (status === 404) return `Gemini 找不到模型 ${model}（404）：检查 .env 里的 GEMINI_MODEL。${msg}`;
  return `Gemini 接口报错 ${status}: ${msg}`;
}

module.exports = GeminiProvider;
