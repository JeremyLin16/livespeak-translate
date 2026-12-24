const TranslationProvider = require('./base');
const { buildSystemPrompt, buildUserMessage, parseLlmOutput } = require('./prompt');
const { spanishBible } = require('../lib/spanishBible');
const { fetchWithRetry } = require('../lib/retry');
const { newUsage, addUsage } = require('../lib/usage');

/**
 * Claude（Anthropic API）。优点：懂圣经和神学用语，能根据上下文纠正识别错字，
 * 能照顾"半句话"的翻译，并且按会众用的那本西语圣经用词。
 * 默认用速度快、便宜的 Haiku；想要更高质量可以把 CLAUDE_MODEL 改成 claude-sonnet-5（会慢一些）。
 */
class ClaudeProvider extends TranslationProvider {
  constructor({ apiKey, model, apiUrl, temperature = 0.2, address = 'vosotros', bible = spanishBible(), retry }) {
    super();
    this.retry = retry || {};
    if (!apiKey) throw new Error('缺少 ANTHROPIC_API_KEY，请检查 .env');
    this.apiKey = apiKey;
    this.model = model || 'claude-haiku-4-5-20251001';
    this.apiUrl = apiUrl || 'https://api.anthropic.com/v1/messages';
    this.temperature = temperature;
    this.address = address;
    this.bible = bible; // 会众用哪一本西语圣经（.env 的 SPANISH_BIBLE，见 lib/spanishBible.js）
    this.systemPrompts = new Map();
    this.usage = newUsage(this.model); // 用了多少（控制端显示、估算费用）
  }

  _count(data) {
    const u = (data && data.usage) || {};
    const cached = Number(u.cache_read_input_tokens) || 0;
    addUsage(this.usage, { input: (Number(u.input_tokens) || 0) + cached + (Number(u.cache_creation_input_tokens) || 0), output: u.output_tokens, cached });
  }

  get name() {
    return 'claude';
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
      max_tokens: 500,
      system: this._system(targetLang),
      messages: [{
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
      }],
    };
    if (Number.isFinite(this.temperature)) body.temperature = this.temperature;
    // 429（太频繁）、529（服务器忙）、5xx：稍等自动重试
    const res = await fetchWithRetry(
      () =>
        fetch(this.apiUrl, {
          method: 'POST',
          headers: {
            'x-api-key': this.apiKey,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: options.signal,
        }),
      { ...this.retry, signal: options.signal },
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(describeError(res.status, errText));
    }
    const data = await res.json();
    this._count(data);
    const raw = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    const parsed = parseLlmOutput(raw);
    return { text: parsed.text, source: parsed.source };
  }

  /** 通用的一次问答（讲章预译用）：返回模型回复的文字 */
  async complete({ system, user, maxTokens = 4096, signal } = {}) {
    const body = { model: this.model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] };
    if (Number.isFinite(this.temperature)) body.temperature = this.temperature;
    const res = await fetchWithRetry(
      () =>
        fetch(this.apiUrl, {
          method: 'POST',
          headers: { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal,
        }),
      { ...this.retry, signal },
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(describeError(res.status, errText));
    }
    const data = await res.json();
    this._count(data);
    return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  }
}

/** 额度用完、key 不对说得明白一点（控制端按这几个字显示红条，见 server.js 的 noteEngineTrouble） */
function describeError(status, errText) {
  let msg = '';
  try {
    msg = JSON.parse(errText).error.message || '';
  } catch {
    msg = errText;
  }
  msg = String(msg).slice(0, 300);
  if (/credit balance|purchase credits/i.test(msg)) return `Claude 额度用完了（${status}）：到 Claude Console 的 Billing 页面充值。${msg}`;
  if (status === 401 || status === 403) return `Claude 拒绝访问（${status}）：API key 不对或没有权限。${msg}`;
  if (status === 404) return `Claude 找不到模型（404）：检查 .env 里的 CLAUDE_MODEL。${msg}`;
  return `Claude 接口报错 ${status}: ${msg}`;
}

module.exports = ClaudeProvider;
