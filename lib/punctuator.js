/**
 * （可选）中文标点模型：给没有标点的识别结果加上逗号/句号，帮助断句器找到真正的句子和意群结尾，
 * 翻译引擎拿到带标点的中文也翻得更准。
 *
 * 需要两样东西（都没有也没关系，系统会自动退回"按关键词断句"）：
 *   1. npm 包 sherpa-onnx-node（package.json 里是可选依赖，npm install 时会自动装；装不上也不影响其他功能）
 *   2. 模型文件：运行 npm run setup-punct 自动下载到 models/ 文件夹（约 75MB，只需一次）
 *
 * 在一台普通笔记本上，给一段 40 字左右的文字加标点大约 10–30 毫秒。
 */

const fs = require('fs');
const path = require('path');

const PUNCT_RE = /[，。！？、；：,.!?;:]/;
const DEFAULT_DIR = path.join(__dirname, '..', 'models', 'sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8');

/** 把"加了标点的文字"对回原文，得到 Map<原文位置, 标点>（位置 i 表示第 i 个字之后） */
function marksFromPunctuated(orig, punct) {
  const marks = new Map();
  let i = 0;
  for (const ch of punct) {
    if (i < orig.length && ch === orig[i]) {
      i++;
      continue;
    }
    if (PUNCT_RE.test(ch)) {
      if (i > 0) marks.set(i, toFullWidth(ch));
      continue;
    }
    if (/\s/.test(ch)) continue;
    // 模型改了原文（比如英文大小写）：尽量往后对齐
    if (i < orig.length && ch.toLowerCase() === orig[i].toLowerCase()) i++;
  }
  return marks;
}

function toFullWidth(ch) {
  return { ',': '，', '.': '。', '?': '？', '!': '！', ';': '；', ':': '：' }[ch] || ch;
}

function createPunctuator({ modelDir = process.env.PUNCT_MODEL_DIR || DEFAULT_DIR, log = console } = {}) {
  let sherpa;
  try {
    sherpa = require('sherpa-onnx-node');
  } catch (e) {
    log.log('[标点模型] 没有安装 sherpa-onnx-node，断句使用关键词规则（想启用标点模型见 README）');
    return null;
  }
  const model = ['model.int8.onnx', 'model.onnx'].map((f) => path.join(modelDir, f)).find((f) => fs.existsSync(f));
  if (!model) {
    log.log('[标点模型] 没有找到模型文件，断句使用关键词规则（运行 npm run setup-punct 下载模型）');
    return null;
  }
  let engine;
  try {
    engine = new sherpa.OfflinePunctuation({ model: { ctTransformer: model, numThreads: 1, debug: 0, provider: 'cpu' } });
  } catch (e) {
    log.warn(`[标点模型] 加载失败，断句使用关键词规则: ${e.message}`);
    return null;
  }
  const cache = new Map();
  const stats = { calls: 0, hits: 0, ms: 0 };
  function marks(text) {
    if (!text) return new Map();
    const hit = cache.get(text);
    if (hit) {
      stats.hits++;
      return hit;
    }
    const t0 = Date.now();
    let out;
    try {
      out = engine.addPunct(text);
    } catch {
      return null;
    }
    stats.calls++;
    stats.ms += Date.now() - t0;
    const m = marksFromPunctuated(text, out);
    cache.set(text, m);
    if (cache.size > 64) cache.delete(cache.keys().next().value);
    return m;
  }
  log.log(`[标点模型] 已启用：${path.basename(path.dirname(model))}`);
  return { marks, stats };
}

module.exports = { createPunctuator, marksFromPunctuated };
