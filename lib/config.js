/**
 * 从 .env 读取配置。所有新增的配置项都有默认值——旧的 .env 不用改也能直接运行。
 */

const path = require('path');

function num(v, dflt) {
  if (v === undefined || v === null || String(v).trim() === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

const isOff = (v) => /^(0|false|no|off)$/i.test(String(v));

/**
 * 提前翻译（.env 的 TRANSLATE_AHEAD，4.13：把以前的 SPECULATE、SEG_EAGER_PREVIEW、SEG_EAGER_MIN 三个设置合成一个）。
 * 讲员还没说完，就先把已经说出来的半句拿去翻译；猜对了字幕早出来，猜错的那次就白翻了。用两场现场的记录比较：
 *            每条字幕的请求    识别出字 → 译好（中位 / 九成）
 *   max        3.0 次           1.2 秒 / 2.3 秒      （4.11 以前）
 *   normal     2.2 次           1.2 秒 / 2.3 秒      （默认）
 *   less       1.6 次           1.3 秒 / 2.4 秒
 *   off        1.0 次           1.7 秒 / 3.1 秒
 */
const AHEAD = {
  max: { speculate: true, eagerPreview: true, eagerMinChance: 0 },
  normal: { speculate: true, eagerPreview: true, eagerMinChance: 25 },
  less: { speculate: true, eagerPreview: false, eagerMinChance: 25 },
  off: { speculate: false, eagerPreview: false, eagerMinChance: 25 },
};

function translateAhead(env) {
  const want = String(env.TRANSLATE_AHEAD || 'normal').trim().toLowerCase();
  const name = Object.prototype.hasOwnProperty.call(AHEAD, want) ? want : isOff(want) ? 'off' : 'normal';
  const a = { name, ...AHEAD[name] };
  // 以前的三个设置还认：写了的以它们为准
  if (env.SPECULATE !== undefined && env.SPECULATE !== '') a.speculate = !isOff(env.SPECULATE);
  if (env.SEG_EAGER_PREVIEW !== undefined && env.SEG_EAGER_PREVIEW !== '') a.eagerPreview = !isOff(env.SEG_EAGER_PREVIEW);
  a.eagerMinChance = Math.max(0, Math.min(100, num(env.SEG_EAGER_MIN, a.eagerMinChance)));
  return a;
}

function loadConfig(env = process.env) {
  const provider = (env.TRANSLATION_PROVIDER || 'deepl').toLowerCase();
  let fallback = (env.TRANSLATION_FALLBACK || '').toLowerCase();
  if (!fallback) {
    // 没有明确设置备用引擎时：主引擎是 LLM、又填了 DeepL key → 自动用 DeepL 作为备用
    fallback = ['claude', 'anthropic', 'gemini', 'google', 'openai', 'llm'].includes(provider) && env.DEEPL_API_KEY ? 'deepl' : 'none';
  }
  if (fallback === provider) fallback = 'none';

  const root = path.join(__dirname, '..');
  const ahead = translateAhead(env);
  return {
    port: num(env.PORT, 3000),
    // 只有服务器这台电脑能用控制端（见 lib/access.js）
    controlLocalOnly: /^(1|true|yes|on)$/i.test(String(env.CONTROL_LOCAL_ONLY || '').trim()),
    sourceLang: env.SOURCE_LANG || 'ZH',
    targetLang: env.TARGET_LANG || 'ES',
    provider,
    fallback,
    timeoutMs: num(env.TRANSLATE_TIMEOUT_MS, 4000),
    fallbackTimeoutMs: num(env.FALLBACK_TIMEOUT_MS, 3000),
    hedgeAfterMs: num(env.TRANSLATE_HEDGE_MS, 2000),
    // 大屏（4.2 版起）自己控制出字节奏：字幕翻译好就发，不再在服务器上排队错开
    minGapMs: num(env.CAPTION_MIN_GAP_MS, 0),
    catchUpGapMs: num(env.CAPTION_CATCHUP_GAP_MS, 0),
    // 提前翻译：见上面的 AHEAD
    ahead: ahead.name,
    speculate: ahead.speculate,
    segmenter: {
      stableMs: num(env.SEG_STABLE_MS, undefined),
      targetChars: num(env.SEG_TARGET_CHARS, undefined),
      hardMaxChars: num(env.SEG_HARD_MAX_CHARS, undefined),
      maxWaitMs: num(env.SEG_MAX_WAIT_MS, undefined),
      silenceFlushMs: num(env.SEG_SILENCE_FLUSH_MS, undefined),
      tailGuard: num(env.SEG_TAIL_GUARD, undefined),
    },
    // 语音识别：azure（推荐，需要 AZURE_SPEECH_KEY）或 chrome（浏览器自带，免费）。控制端页面上也可以临时切换
    asr: {
      engine: (env.ASR_ENGINE || (env.AZURE_SPEECH_KEY ? 'azure' : 'chrome')).toLowerCase() === 'azure' ? 'azure' : 'chrome',
      azure: {
        key: env.AZURE_SPEECH_KEY || '',
        region: (env.AZURE_SPEECH_REGION || 'westeurope').trim(),
        tokenUrl: env.AZURE_SPEECH_TOKEN_URL || '',
        language: env.AZURE_SPEECH_LANG || 'zh-CN',
        segmentation: env.AZURE_SEGMENTATION || '',
        postProcessing: env.AZURE_POSTPROCESSING || '',
        stablePartial: num(env.AZURE_STABLE_PARTIAL, 0),
        phraseWeight: num(env.AZURE_PHRASE_WEIGHT, 0),
        // 自定义语音模型（Custom Speech，用圣经全文训练过的模型）的 endpoint ID；不填 = 用 Azure 的标准模型
        endpointId: String(env.AZURE_SPEECH_ENDPOINT_ID || '').trim(),
        phrases: !/^(0|false|no|off)$/i.test(String(env.AZURE_PHRASES || 'on')),
        // 热词最多几个（Azure 上限 2000；越多识别可能越慢，觉得识别变慢可以调小，比如 800）
        phraseMax: Math.max(0, Math.min(2000, num(env.AZURE_PHRASE_MAX, 1500))),
      },
    },
    // 不同识别引擎的断句参数（.env 里的 SEG_* 优先）：Azure 的中间结果比 Chrome 稳定，可以等得短一些
    segmenterProfiles: {
      // 4.5：实测 Azure 中间结果里，活过 0.4 秒的字之后再被改的几乎没有（和 0.6 秒一样），所以只等 0.4 秒
      // 4.7：讲员一停顿（0.3 秒没有新字）就把整句先拿去翻译：Azure 的定稿平均还要再过约 0.5 秒才来，
      //      一半左右的字幕是"一句话说完"才切的，这样能早约 0.3 秒；预判门槛放宽一点，提前翻译开始得更早
      // 4.8：用 5 场讲道的 Azure 记录（含现场）比较过：
      //      - 断点后面有 2 个字（以前 3 个）、字稳定 0.3 秒（以前 0.4）、断点后面不用再多等一个稳定的字、门槛降得快一点
      //        → 断句等待中位 0.9 → 0.7 秒，切出来的段落和断点位置几乎一样好（识别错字率 5.24% → 5.28%）
      //      - "马上翻"（eagerPreview）：识别结果一更新就把到这里为止的整段先拿去翻译（九成的字幕最后正好切在某一次识别结果的结尾）
      //        → 识别出字到字幕上大屏 中位 1.4 → 1.1 秒；Gemini 请求多约七成。TRANSLATE_AHEAD=less 可以关掉省钱
      // 4.12："马上翻"只在结尾的字有 25% 以上的机会正好是一段的结尾时才翻（见 endings.js）。5 场讲道逐句比较：
      //      Gemini 请求从每句 3.0 次降到 2.3 次（少约四分之一），95% 的字幕一样快，其余的晚约 0.3 秒（平均每句晚 0.02 秒）
      azure: {
        stableMs: 300,
        tailGuard: 0,
        markRightContext: 2,
        rampStart: 75,
        rampPerChar: 5.5,
        pausePreviewMs: num(env.SEG_PAUSE_PREVIEW_MS, 300),
        previewBonus: 15,
        eagerPreview: ahead.eagerPreview,
        eagerMinChance: ahead.eagerMinChance,
      },
      chrome: {},
    },
    // 中西文混合讲道（4.9）：讲员夹着说西班牙语时，把每一段的声音和文字一起交给翻译引擎听。
    //   MIXED_SPEECH=off（默认，只说中文）| auto（识别结果里出现一串外文字母时才听）| always（每一段都听）
    // 这是控制端"讲员的语言"的默认值；控制端选过以后以控制端为准
    mixed: {
      mode: ['auto', 'always'].includes(String(env.MIXED_SPEECH || '').trim().toLowerCase()) ? String(env.MIXED_SPEECH).trim().toLowerCase() : 'off',
      // 带着声音的请求，多给翻译引擎几毫秒（它要先听完）
      audioExtraMs: num(env.MIXED_AUDIO_EXTRA_MS, 2000),
      clip: {
        padBeforeMs: num(env.MIXED_PAD_BEFORE_MS, undefined),
        padAfterMs: num(env.MIXED_PAD_AFTER_MS, undefined),
        maxGapMs: num(env.MIXED_MAX_GAP_MS, undefined),
        maxClipMs: num(env.MIXED_MAX_CLIP_MS, undefined),
      },
    },
    // 可能听错的词（4.12，data/mishearings.txt 和自动学到的）：翻译时提醒翻译引擎；MISHEARINGS=off 可以关掉
    mishearings: !/^(0|false|no|off)$/i.test(String(env.MISHEARINGS || 'on')),
    // 整本和合本（data/bible-cuv.txt）：讲员念到任何一节经文都能认出来、按原文纠错；BIBLE=off 可以关掉
    bible: !/^(0|false|no|off)$/i.test(String(env.BIBLE || 'on')),
    // 标点模型（可选，见 README）：装好了就自动启用；PUNCTUATION=off 可以关掉
    punctuation: !/^(0|false|no|off)$/i.test(String(env.PUNCTUATION || 'auto')),
    punctModelDir: env.PUNCT_MODEL_DIR ? path.resolve(env.PUNCT_MODEL_DIR) : undefined,
    dataDir: env.DATA_DIR ? path.resolve(env.DATA_DIR) : path.join(root, 'data'),
    logDir: env.LOG_DIR ? path.resolve(env.LOG_DIR) : path.join(root, 'logs'),
    logAsr: !/^(0|false|no|off)$/i.test(String(env.LOG_ASR || 'on')),
  };
}

/** 去掉没有设置的项（undefined），这样断句器会用自己的默认值 */
function definedOnly(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

module.exports = { loadConfig, translateAhead, definedOnly, AHEAD };
