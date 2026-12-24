/**
 * 所有翻译提供商都实现这一个方法：
 *
 *   translate(text, sourceLang, targetLang, options) -> Promise<string | { text, source }>
 *
 * options（都可以不用，旧的 provider 只看前三个参数也照样能工作）：
 *   - context.previous   前面几段 [{ zh, es }]，帮助翻译保持连贯
 *   - context.following  这段后面讲员正在说、还没定稿的文字（只作参考，不翻译）
 *   - context.sermonInfo 控制端填写的"今日讲道信息"（题目、经文、人名等）
 *   - hints              这段话里出现的术语 [{ zh, es }]
 *   - doubts             这段话里可能听错的词 [{ from, to: [] }]（4.12，见 lib/mishearing.js）
 *   - signal             AbortSignal，超时时用来取消请求
 *
 * 返回字符串（译文），或者 { text: 译文, source: 纠正过错字的中文 }（LLM 会顺便纠错）。
 * server.js 只依赖这个接口，不关心背后是 DeepL、Claude 还是别的。
 */
class TranslationProvider {
  get name() {
    return 'unknown';
  }

  /** 启动时调用一次（比如 DeepL 在这里同步术语表），可以不实现 */
  async init() {}

  // eslint-disable-next-line no-unused-vars
  async translate(text, sourceLang, targetLang, options = {}) {
    throw new Error('translate() 未实现');
  }
}

module.exports = TranslationProvider;
