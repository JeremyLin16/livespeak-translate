/**
 * 翻译调用的外壳：超时、备用引擎、统一返回格式。
 *
 * 直播场景里"晚到的字幕"和"没有字幕"一样没用，所以：
 *  - 主引擎报错或超时 → 立刻改用备用引擎
 *  - 主引擎迟迟不回（超过 hedgeAfterMs，但还没到超时）→ 同时请求备用引擎，谁先回来用谁
 *    （比如主引擎是 LLM 偶尔卡顿，就用 DeepL 顶上，字幕不会因为一次卡顿而全部往后拖）
 *
 * 4.9（中西文混合讲道）：请求里带着这一段的声音（options.audio）时——
 *  - 多给主引擎 audioExtraMs（默认 2 秒）：它要先听完声音
 *  - 不"同时请求备用引擎"：备用引擎（DeepL）听不了声音，只能翻那串识别错的字母，抢先回来反而更糟；
 *    主引擎真的出错 / 超时了才用备用引擎，而且只有文字里大部分是中文时才用（options.noFallback = 这一段不用备用引擎）
 *
 * 4.12：主引擎偶尔把整句的词粘在一起（现场出现过一次"permisodécirnosquéhaceJesúshoy"）→ 马上请它再翻一次；
 *  还是粘着、或者时间不够了就用备用引擎，都不行才用粘着的那一句
 *
 * 4.14：没有备用引擎时，主引擎偶尔的一次出错（服务器内部错误、回复的格式不对）再请它翻一次，不会马上丢掉这一句
 */
const { gluedWord } = require('./textUtils');

/**
 * 再试也没用的错误：额度用完要充值（402）、key 不对或没有权限（401/403、"API key"）、模型已经停用（404 找不到模型）。
 * 主引擎遇到这种错误时，接下来 fatalPauseMs（默认 2 分钟）直接用备用引擎，不再每段都先白等主引擎回一个错误。
 * （429 请求太频繁是另一种：见 isRateLimitError，暂停得短一些）
 */
function isFatalError(err) {
  const m = String((err && err.message) || err || '');
  if (/每天最多/.test(m)) return true; // 免费版今天的次数用完了（也是 429）：等一会儿也不会好
  if (/找不到模型/.test(m)) return true; // 旧的型号到期会停用（4.14）：要在 .env 里换一个
  return /\b(401|402|403|456)\b|API key|预付费|拒绝访问|额度用完了/i.test(m) && !/\b429\b/.test(m);
}

/** 请求太频繁 / 免费额度每分钟的次数用完（429）：过一会儿就会恢复 */
function isRateLimitError(err) {
  return /\b429\b/.test(String((err && err.message) || err || ''));
}

class Translator {
  constructor({
    primary,
    fallback = null,
    clock,
    timeoutMs = 4000,
    fallbackTimeoutMs = 3000,
    hedgeAfterMs = 2000,
    fatalPauseMs = 120000,
    rateLimitPauseMs = 20000,
    audioExtraMs = 2000,
    sourceLang = 'ZH',
    targetLang = 'ES',
  }) {
    this.primary = primary;
    this.fallback = fallback;
    this.clock = clock;
    this.timeoutMs = timeoutMs;
    this.fallbackTimeoutMs = fallbackTimeoutMs;
    this.hedgeAfterMs = hedgeAfterMs;
    this.fatalPauseMs = fatalPauseMs;
    this.rateLimitPauseMs = rateLimitPauseMs;
    this.audioExtraMs = audioExtraMs;
    this.primaryDown = null; // { until, reason } 主引擎额度用完 / key 不对：暂时直接用备用引擎
    this.sourceLang = sourceLang;
    this.targetLang = targetLang;
  }

  describe() {
    return this.fallback ? `${this.primary.name}（备用 ${this.fallback.name}）` : this.primary.name;
  }

  /** 主引擎能不能听声音（中西文混合讲道时，把这一段的声音和文字一起交给它） */
  supportsAudio() {
    return Boolean(this.primary && this.primary.supportsAudio);
  }

  translate(text, options = {}) {
    const startedAt = this.clock.now();
    const { primary } = this;
    const hasAudio = Boolean(options.audio);
    const fallback = options.noFallback ? null : this.fallback;
    const timeoutMs = this.timeoutMs + (hasAudio ? this.audioExtraMs : 0);
    // 备用引擎拿到的请求不带声音（它听不了）
    const textOnly = hasAudio ? { ...options, audio: undefined, foreign: true } : options;
    // 主引擎刚刚报了"额度用完 / key 不对"：这段时间直接用备用引擎（过了这段时间再试一次主引擎）
    if (fallback && this.primaryDown && startedAt < this.primaryDown.until) {
      const reason = this.primaryDown.reason;
      return this._attempt(fallback, text, textOnly, this.fallbackTimeoutMs).then(
        (r) => ({ ...r, provider: fallback.name, fellBack: true, primaryError: reason, latencyMs: this.clock.now() - startedAt }),
        // 备用引擎也不行（比如 DeepL 也太频繁）：再试一次主引擎，它可能已经恢复了（刚充了值、过了那一分钟）。
        // 后面的字幕在排队，这一段总共不超过 timeoutMs（4 秒）：备用引擎是超时（网络卡住）、或者剩下的时间不够，就不再试
        (e) => {
          const left = Math.min(2500, timeoutMs - (this.clock.now() - startedAt));
          if ((e && e.timeout) || left < 800) {
            const err = new Error(`主引擎: ${reason}；备用引擎: ${e.message}`);
            err.primaryError = new Error(reason);
            throw err;
          }
          return this._attempt(primary, text, options, left).then(
            (r) => {
              this.primaryDown = null;
              return { ...r, provider: primary.name, fellBack: false, latencyMs: this.clock.now() - startedAt };
            },
            (e2) => {
              if (isFatalError(e2)) this.primaryDown = { until: this.clock.now() + this.fatalPauseMs, reason: e2.message };
              const err = new Error(`主引擎: ${e2.message || reason}；备用引擎: ${e.message}`);
              err.primaryError = e2;
              throw err;
            },
          );
        },
      );
    }
    return new Promise((resolve, reject) => {
      let done = false;
      let primaryErr = null;
      let fallbackErr = null;
      let primaryDone = false;
      let fallbackStarted = false;
      let fallbackDone = false;
      let hedgeTimer = null;
      let garbled = null; // 主引擎翻出来的词粘在一起的那一句（没有更好的时才用）
      let retried = false;

      const finish = (r, provider, fellBack) => {
        if (done) return;
        done = true;
        if (hedgeTimer) this.clock.clearTimeout(hedgeTimer);
        resolve({
          ...r,
          provider: provider.name,
          fellBack,
          primaryError: primaryErr ? primaryErr.message : undefined,
          latencyMs: this.clock.now() - startedAt,
        });
      };
      const fail = () => {
        if (done) return;
        if (garbled) return finish(garbled, primary, false);
        done = true;
        const err = new Error(
          fallback
            ? `主引擎: ${primaryErr ? primaryErr.message : '无结果'}；备用引擎: ${fallbackErr ? fallbackErr.message : '无结果'}`
            : primaryErr.message,
        );
        err.primaryError = primaryErr;
        reject(err);
      };
      const startFallback = () => {
        if (!fallback || fallbackStarted || done) return;
        fallbackStarted = true;
        this._attempt(fallback, text, textOnly, this.fallbackTimeoutMs).then(
          (r) => finish(r, fallback, true),
          (e) => {
            fallbackErr = e;
            fallbackDone = true;
            if (primaryDone) fail();
          },
        );
      };

      if (fallback && !hasAudio && this.hedgeAfterMs > 0 && this.hedgeAfterMs < timeoutMs) {
        hedgeTimer = this.clock.setTimeout(startFallback, this.hedgeAfterMs);
      }
      const onPrimary = (r, again) => {
        this.primaryDown = null;
        primaryErr = null; // 第一次出错、再翻一次好了
        if (done || !gluedWord(r.text)) return finish(r, primary, false);
        garbled = r;
        const left = timeoutMs - (this.clock.now() - startedAt);
        if (!again && left >= 800) {
          this._attempt(primary, text, options, left).then((r2) => onPrimary(r2, true), onError);
          return;
        }
        onError(new Error(`${primary.name} 的译文词都粘在一起`));
      };
      const onError = (e) => {
        primaryErr = e;
        primaryDone = true;
        // 额度用完 / key 不对：两分钟内直接用备用引擎；太频繁（429）：20 秒内直接用备用引擎（免得每段都先白等主引擎重试、报错）
        if (isFatalError(e)) this.primaryDown = { until: this.clock.now() + this.fatalPauseMs, reason: e.message };
        else if (isRateLimitError(e) && this.rateLimitPauseMs > 0) this.primaryDown = { until: this.clock.now() + this.rateLimitPauseMs, reason: e.message };
        if (!fallback) {
          const left = timeoutMs - (this.clock.now() - startedAt);
          if (retried || garbled || e.timeout || left < 1000 || isFatalError(e) || isRateLimitError(e)) return fail();
          retried = true;
          this._attempt(primary, text, options, left).then((r) => onPrimary(r, true), onError);
          return;
        }
        if (!fallbackStarted) startFallback();
        else if (fallbackDone) fail();
      };
      this._attempt(primary, text, options, timeoutMs).then((r) => onPrimary(r, false), onError);
    });
  }

  _attempt(provider, text, options, timeoutMs) {
    const controller = new AbortController();
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = this.clock.setTimeout(() => {
        if (settled) return;
        settled = true;
        controller.abort();
        const err = new Error(`${provider.name} 超过 ${timeoutMs}ms 没有返回`);
        err.timeout = true;
        reject(err);
      }, timeoutMs);
      Promise.resolve()
        .then(() => provider.translate(text, this.sourceLang, this.targetLang, { ...options, signal: controller.signal }))
        .then((out) => {
          if (settled) return;
          settled = true;
          this.clock.clearTimeout(timer);
          const result = typeof out === 'string' ? { text: out } : { text: out?.text ?? '', source: out?.source };
          if (out && typeof out === 'object' && out.tier) result.tier = out.tier;
          result.text = String(result.text || '').trim();
          resolve(result);
        })
        .catch((err) => {
          if (settled) return;
          settled = true;
          this.clock.clearTimeout(timer);
          reject(err);
        });
    });
  }
}

module.exports = { Translator, isFatalError, isRateLimitError };
