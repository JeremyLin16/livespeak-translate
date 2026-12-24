const TranslationProvider = require('./base');

/**
 * 模拟翻译（不联网、不花钱）。两个用途：
 *  - 测试：可以设置延迟、随机失败，检验断句/排序/超时/大屏效果
 *  - 排练：TRANSLATION_PROVIDER=mock 时整套系统照常运行，大屏显示 "[prueba] ..."（术语会换成西班牙语），
 *    用来检查麦克风、断句节奏、大屏位置和字号，而不消耗 DeepL/LLM 额度
 */
class MockProvider extends TranslationProvider {
  constructor({ clock, latencyMs = 400, jitterMs = 300, failRate = 0, hangRate = 0, rng = Math.random, translateFn, glossary, hearsAudio = false } = {}) {
    super();
    // 假装能听声音（中西文混合讲道的模拟测试、排练用）：带着声音的请求，译文前面标上 "[oído 3.2s]"
    this.hearsAudio = Boolean(hearsAudio);
    this.clock = clock || { setTimeout, clearTimeout };
    this.latencyMs = latencyMs;
    this.jitterMs = jitterMs;
    this.failRate = failRate;
    this.hangRate = hangRate;
    this.rng = rng;
    this.translateFn = translateFn;
    this.glossary = glossary;
    this.calls = 0;
  }

  get name() {
    return 'mock';
  }

  get supportsAudio() {
    return this.hearsAudio;
  }

  translate(text, sourceLang, targetLang, options = {}) {
    this.calls++;
    const r = this.rng();
    const delay = this.latencyMs + Math.round(this.rng() * this.jitterMs);
    return new Promise((resolve, reject) => {
      if (r < this.hangRate) return; // 永远不返回：检验超时处理
      const id = this.clock.setTimeout(() => {
        if (r < this.hangRate + this.failRate) return reject(new Error('mock: 模拟的接口错误'));
        try {
          resolve(this.translateFn ? this.translateFn(text, options) : this._pseudo(text, options));
        } catch (e) {
          reject(e);
        }
      }, delay);
      if (options.signal) {
        options.signal.addEventListener('abort', () => {
          this.clock.clearTimeout(id);
          reject(new Error('aborted'));
        });
      }
    });
  }

  /** 讲章预译（排练时也能看到预译的进度）：每句返回 "[prueba] 中文" */
  complete({ user } = {}) {
    const lines = String(user || '').split('\n').filter((l) => /^\d+\. /.test(l)).map((l) => l.replace(/^\d+\. /, ''));
    return new Promise((resolve) => {
      this.clock.setTimeout(() => resolve(JSON.stringify({ lines: lines.map((l) => ({ zh: l, es: this._pseudo(l, {}) })) })), this.latencyMs);
    });
  }

  _pseudo(text, options) {
    let out = text;
    const hints = options.hints || (this.glossary ? this.glossary.findTerms(text) : []);
    for (const h of [...hints].sort((a, b) => b.zh.length - a.zh.length)) out = out.split(h.zh).join(` ${h.es} `);
    const heard = options.audio && this.hearsAudio ? `[oído ${(options.audio.ms / 1000).toFixed(1)}s] ` : '';
    return `[prueba] ${heard}${out.replace(/\s+/g, ' ').trim()}`;
  }
}

module.exports = MockProvider;
