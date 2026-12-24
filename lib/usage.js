/**
 * 翻译引擎用了多少、大约花了多少钱（4.12）。
 * 控制端一直显示；讲道记录（*_transcript.txt）里每十分钟、停下来以后也各记一笔——讲道后不用去翻账单，看记录就知道。
 *
 * 价钱是官网的标价（美元，每一百万 token），会变；和账单对不上时在 .env 里写 TRANSLATION_PRICE=输入价,输出价 改掉，
 * 例如 TRANSLATION_PRICE=0.30,2.50。查不到价钱的模型只显示用了多少，不估钱。
 */

// 2026 年 10～12 月查到的标价
const PRICES = {
  'gemini-3.5-flash-lite': [0.3, 2.5],
  'gemini-3.1-flash-lite': [0.25, 1.5],
  'gemini-2.5-flash-lite': [0.1, 0.4],
  'gemini-3.6-flash': [0.75, 3.75],
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-haiku-4-5': [1, 5],
  'gpt-6-luna': [0.1, 0.5],
};

function priceOf(model, env = process.env) {
  const own = /^\s*([\d.]+)\s*[,，/ ]\s*([\d.]+)\s*$/.exec(String(env.TRANSLATION_PRICE || ''));
  if (own) return [Number(own[1]), Number(own[2])];
  const m = String(model || '').toLowerCase();
  // 带日期、-latest 的模型名按前面的部分认（claude-haiku-4-5-20251001）
  const key = Object.keys(PRICES).filter((k) => m === k || m.startsWith(`${k}-2`) || m === `${k}-latest`).sort((a, b) => b.length - a.length)[0];
  return key ? PRICES[key] : null;
}

function newUsage(model = '') {
  return { model, requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, audioRequests: 0, since: Date.now() };
}

/** 记一次回复：input / output = token 数；cached = 其中服务商说是缓存里读的（只是显示，估钱时照原价算） */
function addUsage(u, { input = 0, output = 0, cached = 0, audio = false } = {}) {
  u.requests++;
  if (audio) u.audioRequests++;
  u.inputTokens += Number(input) || 0;
  u.outputTokens += Number(output) || 0;
  u.cachedTokens += Number(cached) || 0;
}

/** 大约花了多少美元；不知道价钱时返回 null */
function usageCost(u, env = process.env) {
  if (!u || !u.requests) return null;
  const p = priceOf(u.model, env);
  return p ? (u.inputTokens * p[0] + u.outputTokens * p[1]) / 1e6 : null;
}

const tokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} 百万` : n >= 1e4 ? `${(n / 1e4).toFixed(1)} 万` : String(n));

/** 记录里的那一句："Gemini 用量：1,820 次请求（每条字幕 1.9 次），输入 2.35 百万、输出 10.1 万 token，按标价约 0.96 美元" */
function usageText(name, u, captions = 0, env = process.env) {
  const cost = usageCost(u, env);
  return (
    `${name} 用量（这次开机以来）：${u.requests} 次请求${captions ? `（${captions} 条字幕，每条 ${(u.requests / captions).toFixed(1)} 次）` : ''}` +
    `，输入 ${tokens(u.inputTokens)}、输出 ${tokens(u.outputTokens)} token${cost === null ? '' : `，按官网标价${cost < 0.01 ? '不到 0.01' : `约 ${cost.toFixed(2)}`} 美元`}`
  );
}

module.exports = { newUsage, addUsage, usageCost, usageText, priceOf };
