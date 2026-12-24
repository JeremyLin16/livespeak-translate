/**
 * 翻译接口临时拒绝（429 请求太频繁、5xx/529 服务器忙）时自动等一下再试。
 *
 * DeepL 的建议：没有固定的"每秒几次"上限，遇到 429 和 5xx 用"指数退避 + 随机抖动"重试，
 * 响应里有 Retry-After 时按它等（https://developers.deepl.com/docs/best-practices/error-handling）。
 *
 * 现场讲道时时间很紧：默认最多再试 2 次、总共最多多等 1.5 秒，再不行就交给备用引擎；
 * 重放/对比工具不赶时间，可以多等、多试几次。
 *
 * 4.14：连接突然断了（Wi-Fi 抖一下、对方刚好关掉了空闲的连接）也马上再试一次——以前直接算失败：
 * 有备用引擎的那一句变成 DeepL 翻的，没有备用引擎的那一句就没了。
 */

const DEFAULT_RETRY = { retries: 2, baseDelayMs: 350, maxDelayMs: 4000, budgetMs: 1500 };

function isRetryableStatus(status) {
  return status === 429 || status === 408 || status === 529 || (status >= 500 && status <= 599);
}

/** Retry-After 可能是秒数，也可能是日期 */
function parseRetryAfter(value) {
  if (!value) return null;
  const s = Number(value);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const t = Date.parse(value);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : null;
}

/** 网络层面的失败（没有拿到任何回应）：Node 的 fetch 抛 TypeError，真正的原因在 cause 里 */
function networkReason(err) {
  if (!err || err.name === 'AbortError' || err.name === 'TimeoutError') return '';
  const code = (err.cause && (err.cause.code || err.cause.message)) || err.code || '';
  if (err.name !== 'TypeError' && !/^(E[A-Z_]{4,}|UND_ERR_)/.test(String(code))) return '';
  return String(code || err.message || '').slice(0, 80);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason || new Error('aborted'));
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * @param {() => Promise<Response>} doFetch  发一次请求
 * @param {object} [opts]  { retries, baseDelayMs, maxDelayMs, budgetMs, signal, onRetry(status, waitMs, attempt) }
 * @returns {Promise<Response>} 最后一次的响应（成功，或者重试完仍然失败的那个）
 */
async function fetchWithRetry(doFetch, opts = {}) {
  const o = { ...DEFAULT_RETRY, ...opts };
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await doFetch();
    } catch (e) {
      const reason = o.signal?.aborted ? '' : networkReason(e);
      if (!reason) throw e;
      // 第一次几乎马上再试（多半是用着的那条连接刚好断了，新开一条就好）
      const pause = attempt === 0 ? 40 : Math.min(o.maxDelayMs, o.baseDelayMs * 2 ** (attempt - 1));
      if (attempt >= o.retries || Date.now() - started + pause > o.budgetMs) {
        const err = new Error(`网络不通（${reason}）`);
        err.cause = e;
        throw err;
      }
      if (o.onRetry) o.onRetry('network', pause, attempt + 1);
      await sleep(pause, o.signal);
      continue;
    }
    if (res.ok || !isRetryableStatus(res.status) || attempt >= o.retries) return res;
    const hinted = parseRetryAfter(res.headers?.get?.('retry-after'));
    const backoff = Math.min(o.maxDelayMs, o.baseDelayMs * 2 ** attempt) * (0.75 + Math.random() * 0.5);
    const wait = hinted != null ? Math.max(hinted, 100) : backoff;
    if (Date.now() - started + wait > o.budgetMs) return res;
    try {
      await res.text();
    } catch {
      /* 读不到响应内容也没关系 */
    }
    if (o.onRetry) o.onRetry(res.status, Math.round(wait), attempt + 1);
    await sleep(wait, o.signal);
  }
}

module.exports = { fetchWithRetry, isRetryableStatus, networkReason, parseRetryAfter, sleep, DEFAULT_RETRY };
