const DeepLProvider = require('./deepl');
const ClaudeProvider = require('./claude');
const OpenAICompatibleProvider = require('./openai');
const GeminiProvider = require('./gemini');
const MockProvider = require('./mock');
const { spanishBible } = require('../lib/spanishBible');

/**
 * 根据名字创建翻译提供商。名字来自 .env：
 *   TRANSLATION_PROVIDER=gemini | claude | deepl | openai | mock   （主引擎）
 *   TRANSLATION_FALLBACK=deepl | none ...                         （主引擎超时/出错时的备用引擎）
 * 切换供应商只需要改 .env，不用改代码。
 */
function createTranslationProvider(name = process.env.TRANSLATION_PROVIDER || 'deepl', { glossary, log = console, clock, retry, overrides = {} } = {}) {
  const env = process.env;
  const address = (env.SPANISH_ADDRESS || 'vosotros').toLowerCase() === 'ustedes' ? 'ustedes' : 'vosotros';
  const bible = spanishBible(env); // 会众用哪一本西语圣经（SPANISH_BIBLE，默认 NVI）
  const temperature = env.LLM_TEMPERATURE === undefined || env.LLM_TEMPERATURE === '' ? 0.2 : Number(env.LLM_TEMPERATURE);

  switch (String(name).toLowerCase()) {
    case 'deepl':
      return new DeepLProvider({
        apiKey: env.DEEPL_API_KEY,
        apiUrl: env.DEEPL_API_URL,
        glossary,
        useGlossary: !isOff(env.DEEPL_USE_GLOSSARY),
        // 称呼用 vosotros（西班牙习惯）时，让 DeepL 统一用"你们/你"（tú/vosotros），不要一会儿 ustedes 一会儿 vosotros
        formality: env.DEEPL_FORMALITY || (address === 'vosotros' ? 'prefer_less' : 'prefer_more'),
        modelType: env.DEEPL_MODEL_TYPE,
        customInstructions: isOn(env.DEEPL_CUSTOM_INSTRUCTIONS),
        clean: !isOff(env.DEEPL_CLEAN),
        address,
        bible,
        retry,
        log,
        ...overrides,
      });
    case 'claude':
    case 'anthropic':
      return new ClaudeProvider({
        apiKey: env.ANTHROPIC_API_KEY,
        model: env.CLAUDE_MODEL,
        apiUrl: env.CLAUDE_API_URL,
        temperature,
        address,
        bible,
        retry,
        ...overrides,
      });
    case 'gemini':
    case 'google':
      return new GeminiProvider({
        apiKey: env.GEMINI_API_KEY || env.GOOGLE_API_KEY,
        model: env.GEMINI_MODEL,
        apiUrl: env.GEMINI_API_URL,
        thinkingLevel: env.GEMINI_THINKING,
        temperature: env.GEMINI_TEMPERATURE,
        serviceTier: env.GEMINI_SERVICE_TIER,
        address,
        bible,
        retry,
        log,
        ...overrides,
      });
    case 'openai':
    case 'llm':
      return new OpenAICompatibleProvider({
        apiKey: env.OPENAI_API_KEY,
        baseUrl: env.OPENAI_BASE_URL,
        model: env.OPENAI_MODEL,
        temperature: env.LLM_TEMPERATURE === 'none' ? null : temperature,
        address,
        bible,
        retry,
        ...overrides,
      });
    case 'mock': {
      // 测试用：MOCK_SCENARIO=场景id 时，用模拟脚本里的参考译文代替"[prueba] 中文"，大屏效果更接近真实
      let translateFn;
      if (env.MOCK_SCENARIO) {
        const { SCENARIOS } = require('../sim/scenarios');
        const { ReferenceTranslator } = require('../sim/referenceTranslator');
        const sc = SCENARIOS.find((s) => s.id === env.MOCK_SCENARIO);
        if (sc) {
          const ref = new ReferenceTranslator(sc.lines);
          translateFn = (text) => ref.translate(text);
        }
      }
      // MOCK_AUDIO=on：假装能听声音（排练中西文混合时，看得到哪些字幕带了声音）
      return new MockProvider({ clock, glossary, translateFn, latencyMs: Number(env.MOCK_LATENCY_MS || 300), jitterMs: 200, hearsAudio: isOn(env.MOCK_AUDIO) });
    }
    default:
      throw new Error(`未知的翻译提供商: ${name}（请检查 .env 里的 TRANSLATION_PROVIDER / TRANSLATION_FALLBACK）`);
  }
}

function isOn(v) {
  return /^(1|true|yes|on)$/i.test(String(v || '').trim());
}

function isOff(v) {
  return /^(0|false|no|off)$/i.test(String(v || '').trim());
}

module.exports = { createTranslationProvider, isOn, isOff };
