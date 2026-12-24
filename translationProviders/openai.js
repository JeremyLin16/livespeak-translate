const TranslationProvider = require('./base');
const { buildSystemPrompt, buildUserMessage, parseLlmOutput } = require('./prompt');
const { spanishBible } = require('../lib/spanishBible');
const { fetchWithRetry } = require('../lib/retry');
const { newUsage, addUsage } = require('../lib/usage');

/**
 * 任何"OpenAI 兼容"的对话接口：OpenAI、Google Gemini（OpenAI 兼容地址）、DeepSeek、
 * 通义千问（DashScope 兼容模式）、本地 Ollama 等。只要在 .env 里填好
 * OPENAI_BASE_URL / OPENAI_API_KEY / OPENAI_MODEL 三项。
 */
class OpenAICompatibleProvider extends TranslationProvider {
  constructor({ apiKey, baseUrl, model, temperature = 0.2, address = 'vosotros', bible = spanishBible(), label = 'openai', retry }) {
    super();
    this.retry = retry || {};
    if (!model) throw new Error('缺少 OPENAI_MODEL，请在 .env 里填写要用的模型名');
    this.apiKey = apiKey || '';
    this.baseUrl = (baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.model = model;
    this.temperature = temperature;
    this.sendTemperature = temperature !== null && temperature !== undefined && !Number.isNaN(temperature);
    this.address = address;
    this.bible = bible; // 会众用哪一本西语圣经（.env 的 SPANISH_BIBLE，见 lib/spanishBible.js）
    this.label = label;
    this.systemPrompts = new Map();
    this.usage = newUsage(this.model); // 用了多少（控制端显示、估算费用）
  }

  _count(data) {
    const u = (data && data.usage) || {};
    addUsage(this.usage, { input: u.prompt_tokens, output: u.completion_tokens, cached: u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens });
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

  async translate(text, sourceLang, targetLang, options = {}) {
    const ctx = options.context || {};
    const body = {
      model: this.model,
      messages: [
        { role: 'system', content: this._system(targetLang) },
        {
          role: 'user',
          content: buildUserMessage({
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
            // 文字里有一串像外语的字母（讲员夹着说了西班牙语）：告诉模型那是识别引擎记下的读音（这个引擎听不了声音）
            foreign: Boolean(options.foreign || options.audio),
          }),
        },
      ],
    };
    if (this.sendTemperature) body.temperature = this.temperature;

    let res = await this._post(body, options.signal);
    if (!res.ok && res.status === 400 && body.temperature !== undefined) {
      const errText = await res.text().catch(() => '');
      // 有些新模型（推理类）不接受自定义 temperature：去掉后重试，并在本次运行中不再发送
      if (/temperature/i.test(errText)) {
        this.sendTemperature = false;
        delete body.temperature;
        res = await this._post(body, options.signal);
      } else {
        throw new Error(describeError(this.label, 400, errText));
      }
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(describeError(this.label, res.status, errText));
    }
    const data = await res.json();
    this._count(data);
    const raw = data.choices?.[0]?.message?.content ?? '';
    const parsed = parseLlmOutput(Array.isArray(raw) ? raw.map((p) => p.text || '').join('') : raw);
    return { text: parsed.text, source: parsed.source };
  }

  /** 通用的一次问答（讲章预译用）：返回模型回复的文字 */
  async complete({ system, user, signal } = {}) {
    const body = { model: this.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] };
    if (this.sendTemperature) body.temperature = this.temperature;
    let res = await this._post(body, signal);
    if (!res.ok && res.status === 400 && body.temperature !== undefined) {
      const errText = await res.text().catch(() => '');
      if (!/temperature/i.test(errText)) throw new Error(describeError(this.label, 400, errText));
      this.sendTemperature = false;
      delete body.temperature;
      res = await this._post(body, signal);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(describeError(this.label, res.status, errText));
    }
    const data = await res.json();
    this._count(data);
    const raw = data.choices?.[0]?.message?.content ?? '';
    return Array.isArray(raw) ? raw.map((p) => p.text || '').join('') : String(raw);
  }

  _post(body, signal) {
    const headers = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    return fetchWithRetry(
      () => fetch(`${this.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal }),
      { ...this.retry, signal },
    );
  }
}

/** 额度用完、key 不对说得明白一点（控制端按这几个字显示红条，见 server.js 的 noteEngineTrouble） */
function describeError(label, status, errText) {
  let msg = '';
  let code = '';
  try {
    const e = JSON.parse(errText).error || {};
    msg = e.message || '';
    code = e.code || e.type || '';
  } catch {
    msg = errText;
  }
  msg = String(msg).slice(0, 300);
  // 额度用完时 OpenAI 回的也是 429：等一会儿不会好，和"太频繁"分开说
  if (/insufficient_quota|billing_hard_limit/i.test(`${code} ${msg}`) || status === 402) return `${label} 额度用完了，要充值：${msg}`;
  if (status === 401 || status === 403) return `${label} 拒绝访问（${status}）：API key 不对或没有权限。${msg}`;
  if (status === 404 && /model/i.test(`${code} ${msg}`)) return `${label} 找不到模型（404）：检查 .env 里的 OPENAI_MODEL。${msg}`;
  return `${label} 接口报错 ${status}: ${msg}`;
}

module.exports = OpenAICompatibleProvider;
