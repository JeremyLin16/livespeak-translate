/**
 * Azure 语音识别（Microsoft Speech SDK）→ 和 Chrome 识别一样的消息格式发给服务器：
 *   { utteranceId, text, final }   text 是这句话到目前为止的完整文字（中间结果会不断变长、偶尔回头改字）
 *
 * 为什么比 Chrome 自带的识别好：
 *  - 可以把术语表、今天的经文当作"热词"交给它（以弗所书、悖逆之子这类词认得更准）
 *  - 可以指定用哪个麦克风/声卡，不用改系统默认输入
 *  - 讲员停顿 0.5 秒左右就出"定稿"，比 Chrome 快
 *
 * 浏览器里 capture.html 用它（sdk = window.SpeechSDK）；自动测试和录音测试工具在 Node 里用同一份代码。
 * API key 不会出现在浏览器里：服务器用 key 换一个 10 分钟有效的临时令牌（token）给这一页，我们每 4 分钟换一次。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AzureAsr = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const TOKEN_REFRESH_MS = 4 * 60 * 1000; // 服务器给的令牌至少还有 7 分钟有效（10 分钟有效期），所以用着的令牌至少还剩 3 分钟
  const TOKEN_RETRY_MS = 30 * 1000; // 换令牌没换成（网络断了一下）：半分钟后再试，不等下一个 4 分钟
  const MAX_RESTART_DELAY_MS = 15000;
  const NETWORK_RESTART_MS = 3000; // 网络断了：最多隔 3 秒就再试一次，网一通马上接上（以前最多要等 15 秒）
  const CONNECT_TIMEOUT_MS = 15000;
  // 4.14：一直有声音、Azure 却这么久什么都没回，就重新连接；没有用的话（多半是在唱诗、放音乐）下一次等得更久
  const STALL_WAIT_MS = [20000, 60000, 120000, 240000];

  /**
   * 把"识别设置"写进 SpeechConfig。浏览器和录音测试工具共用，保证两边的设置完全一样。
   * settings: { language, segmentation: ''|'semantic'|毫秒数, postProcessing: ''|'TrueText'|'PostRefinement', stablePartial: 0|N, endpointId?: 自定义模型 }
   */
  function applySettings(sdk, speechConfig, settings = {}) {
    speechConfig.speechRecognitionLanguage = settings.language || 'zh-CN';
    // 自定义语音模型（Custom Speech）：用圣经全文、讲章训练过的模型，同音字认得更准
    if (settings.endpointId) speechConfig.endpointId = String(settings.endpointId);
    // 默认会把"不雅"的词打成 ***；讲道里讲到罪（淫乱、奸淫……）的时候不能被遮掉
    if (sdk.ProfanityOption && typeof speechConfig.setProfanity === 'function') speechConfig.setProfanity(sdk.ProfanityOption.Raw);
    const P = sdk.PropertyId;
    const seg = String(settings.segmentation ?? '').trim().toLowerCase();
    if (/^\d+$/.test(seg)) {
      // 讲员停顿多久算"一句话说完"（毫秒，100–5000；Azure 默认大约 500）
      speechConfig.setProperty(P.Speech_SegmentationSilenceTimeoutMs, String(Math.min(5000, Math.max(100, Number(seg)))));
    } else if (seg === 'semantic') {
      // 按意思断句（在句号问号处出定稿）；注意：不能同时设置停顿时长，否则 SDK 会改回按停顿断句
      speechConfig.setProperty(P.Speech_SegmentationStrategy, 'Semantic');
    }
    const post = String(settings.postProcessing || '').trim();
    if (post && !/^(none|off|0|false)$/i.test(post)) speechConfig.setProperty(P.SpeechServiceResponse_PostProcessingOption, post);
    const stable = Number(settings.stablePartial) || 0;
    if (stable > 0) speechConfig.setProperty(P.SpeechServiceResponse_StablePartialResultThreshold, String(stable));
    // 录音测试工具用：每个词的时间戳（用来精确计算延迟）；现场识别不需要
    if (settings.wordTimestamps && typeof speechConfig.requestWordLevelTimestamps === 'function') {
      speechConfig.requestWordLevelTimestamps();
      if (sdk.OutputFormat) speechConfig.outputFormat = sdk.OutputFormat.Detailed;
    }
    return speechConfig;
  }

  function applyPhrases(sdk, recognizer, phrases = [], weight) {
    const list = [...new Set((phrases || []).map((p) => String(p || '').trim()).filter(Boolean))].slice(0, 2000);
    if (!list.length) return null;
    const grammar = sdk.PhraseListGrammar.fromRecognizer(recognizer);
    grammar.addPhrases(list);
    const w = Number(weight);
    if (Number.isFinite(w) && w > 0 && typeof grammar.setWeight === 'function') grammar.setWeight(Math.min(2, w));
    return grammar;
  }

  class AzureAsrEngine {
    /**
     * @param {object} o
     * @param {object} o.sdk             Microsoft Speech SDK
     * @param {function} o.getToken      async () => ({ token, region })
     * @param {function} o.getAudioConfig async (sdk) => AudioConfig
     * @param {function} o.send          ({ utteranceId, text, final, reason? }) => void
     * @param {function} [o.onStatus]    (kind, detail, why) => void   kind: connecting | listening | speech | reconnecting | stalled | error | stopped
     *                                   why（error 时）：重连也没用、要人去处理的原因：'quota' 免费时间用完了 | 'key' | 'settings'（见 refusal）
     * @param {function} [o.onUnrecognized] ({ audioStartMs, audioEndMs, why }) => void  有人说话、但一个字都没认出来（多半说的不是中文，4.9）
     * @param {object} [o.settings]      { language, phrases, phraseWeight, segmentation, postProcessing, stablePartial }
     * @param {number} [o.startUtteranceId]
     * @param {object} [o.timers]        测试用：{ setTimeout, clearTimeout, setInterval, clearInterval, now }
     */
    constructor({ sdk, getToken, getAudioConfig, send, onStatus, onUnrecognized, settings = {}, startUtteranceId = 1, timers, stallWaitMs = STALL_WAIT_MS }) {
      this.sdk = sdk;
      this.getToken = getToken;
      this.getAudioConfig = getAudioConfig;
      this.send = send;
      this.onStatus = onStatus || (() => {});
      this.onUnrecognized = onUnrecognized || null;
      this.settings = { ...settings };
      this.utteranceId = startUtteranceId;
      this.t = timers || {
        setTimeout: (f, ms) => setTimeout(f, ms),
        clearTimeout: (h) => clearTimeout(h),
        setInterval: (f, ms) => setInterval(f, ms),
        clearInterval: (h) => clearInterval(h),
        now: () => Date.now(),
      };
      this.running = false;
      this.recognizer = null;
      this.grammar = null;
      this.pending = ''; // 当前这句话最新的中间结果（还没定稿）
      this.pendingEnd = null; // 这句中间结果对应的声音到哪里结束（单位 100 纳秒）
      this.pendingAt = 0; // 这句中间结果是什么时候来的
      this.phrasesWaiting = null; // 改了、还没发给 Azure 的热词 { count, at }
      this.restartDelay = 1000;
      this.connectedAt = null;
      this.restartTimer = null;
      this.refreshTimer = null;
      this.connectTimer = null;
      this.generation = 0; // 每次重建识别器 +1，旧识别器迟到的事件直接忽略
      this.stallWaitMs = stallWaitMs;
      this.sound = []; // 最近的声音 [什么时候, 有没有像说话那么大]（见 noteSound）
      this.heardAt = 0; // Azure 最后一次有回应（中间结果、定稿、没听清）是什么时候
      this.stallTries = 0; // 连着几次因为"有声音没回应"重新连接
      this.stats = { partials: 0, finals: 0, restarts: 0, errors: 0, unrecognized: 0, stalls: 0 };
    }

    async start() {
      if (this.running) return;
      this.running = true;
      this.restartDelay = 1000;
      await this._connect('start');
    }

    /** 停止识别：正在说的那句话（还没定稿）当作完整的一句发出去，不丢 */
    async stop() {
      this.running = false;
      this._clearTimers();
      const rec = this.recognizer;
      this.recognizer = null;
      // 先停识别器、再作废它的事件：停的时候 Azure 会把正在说的那句话定稿，这个定稿要发出去
      if (rec) await stopRecognizer(rec);
      this.generation++;
      this._flushPending('stop');
      this.onStatus('stopped');
    }

    /**
     * 4.14：控制端每半秒报一次现在有没有像说话那么大的声音。
     * 微软的 SDK 自己不管"连着、但对方再也不回应"（网络半断不断、服务那边卡住）：以前会一直没有字幕，直到有人发现、
     * 重新点「开始识别」。现在：声音一直有、Azure 却 20 秒什么都没回 → 自己重新连接。
     */
    noteSound(loud) {
      const now = this.t.now();
      this.sound.push([now, Boolean(loud)]);
      while (this.sound.length && now - this.sound[0][0] > this.stallWaitMs[0]) this.sound.shift(); // 只看最近二十秒的声音
      if (!this.running || this.connectedAt == null) return;
      const silentMs = now - Math.max(this.heardAt, this.connectedAt);
      if (silentMs < this.stallWaitMs[Math.min(this.stallTries, this.stallWaitMs.length - 1)]) return;
      // 二十秒里大半时间都有声音才算（讲员停下来、默祷的时候 Azure 不回应是正常的）
      if (this.sound.length < 15 || this.sound.filter((x) => x[1]).length < this.sound.length * 0.6) return;
      this.stallTries++;
      this.stats.stalls++;
      this.onStatus('stalled', { silentMs, tries: this.stallTries });
      this._scheduleRestart('没有回应', 0);
    }

    /** 讲道信息改了（今天的术语、经文）→ 更新热词，下一句开始生效 */
    updatePhrases(phrases) {
      this.settings.phrases = phrases || [];
      if (!this.recognizer) return;
      this.phrasesWaiting = { count: this.settings.phrases.length, at: this.t.now() };
      try {
        if (this.grammar) this.grammar.clear();
        this.grammar = applyPhrases(this.sdk, this.recognizer, this.settings.phrases, this.settings.phraseWeight);
      } catch (e) {
        this.onStatus('error', `更新热词失败：${e.message || e}`);
      }
    }

    /**
     * 4.12：讲道当中改的热词（认出了今天的经文、保存了今日讲道信息），SDK 要等 Azure 开始新的一轮（或者重连）才发过去。
     * 发出去的那一刻告诉外面（onStatus 'phrases'），记进讲道记录：以后看得出中途加的热词是不是真的用上了、等了多久
     */
    _watchPhrases(sdk, rec, gen) {
      try {
        if (!sdk.Connection || typeof sdk.Connection.fromRecognizer !== 'function') return;
        const conn = sdk.Connection.fromRecognizer(rec);
        conn.messageSent = (e) => {
          if (gen !== this.generation || !this.phrasesWaiting || !e || !e.message || e.message.path !== 'speech.context') return;
          const w = this.phrasesWaiting;
          this.phrasesWaiting = null;
          this.onStatus('phrases', { count: w.count, waitedMs: this.t.now() - w.at });
        };
      } catch (e) {
        /* 只是记录用，拿不到就算了 */
      }
    }

    async _connect(why) {
      const gen = ++this.generation;
      this.onStatus(why === 'start' ? 'connecting' : 'reconnecting', why);
      let rec;
      try {
        const { token, region } = await this.getToken();
        if (!this.running || gen !== this.generation) return;
        const sdk = this.sdk;
        const speechConfig = applySettings(sdk, sdk.SpeechConfig.fromAuthorizationToken(token, region), this.settings);
        const audioConfig = await this.getAudioConfig(sdk);
        if (!this.running || gen !== this.generation) return;
        rec = new sdk.SpeechRecognizer(speechConfig, audioConfig);
        this.grammar = applyPhrases(sdk, rec, this.settings.phrases, this.settings.phraseWeight);
      } catch (e) {
        if (rec) stopRecognizer(rec); // 建好了识别器但加热词出错：关掉，不留着占连接
        this.stats.errors++;
        const why = refusal('', describe(e));
        this.onStatus('error', describe(e), why);
        this._scheduleRestart('连接失败', undefined, !why);
        return;
      }
      this.recognizer = rec;
      this._watchPhrases(this.sdk, rec, gen);
      rec.recognizing = (s, e) => gen === this.generation && this._onRecognizing(e);
      rec.recognized = (s, e) => gen === this.generation && this._onRecognized(e);
      rec.canceled = (s, e) => gen === this.generation && this._onCanceled(e);
      // 会话自己结束了：正常工作了一段时间 → 马上重连；刚连上就结束 → 按越来越长的间隔重连，不会狂连
      rec.sessionStopped = () => {
        if (gen !== this.generation || !this.running) return;
        const healthy = this.connectedAt != null && this.t.now() - this.connectedAt >= 10000;
        this._scheduleRestart('会话结束', healthy ? 0 : undefined);
      };
      // 网络不通时 SDK 可能一直既不成功也不报错：15 秒还没连上就当作失败，重新连
      this.t.clearTimeout(this.connectTimer);
      this.connectTimer = this.t.setTimeout(() => {
        if (gen !== this.generation || this.connectedAt != null || !this.running) return;
        this.stats.errors++;
        this.onStatus('error', '连接 Azure 语音服务超时（15 秒没有回应）：检查这台电脑能不能上网，正在重试…');
        this._scheduleRestart('连接超时', undefined, true);
      }, CONNECT_TIMEOUT_MS);
      rec.startContinuousRecognitionAsync(
        () => {
          if (gen !== this.generation) return;
          this.t.clearTimeout(this.connectTimer);
          this.connectedAt = this.t.now();
          this.onStatus('listening');
        },
        (err) => {
          if (gen !== this.generation) return;
          this.stats.errors++;
          this.onStatus('error', describe(err));
          this._scheduleRestart('启动失败');
        },
      );
      // 临时令牌 10 分钟过期：每 4 分钟换一个新的（识别器断线重连时用的是最新的令牌）
      this.t.clearInterval(this.refreshTimer);
      this.refreshTimer = this.t.setInterval(() => this._refreshToken(gen), TOKEN_REFRESH_MS);
    }

    async _refreshToken(gen) {
      if (gen !== this.generation || !this.running) return;
      try {
        const { token } = await this.getToken();
        if (gen === this.generation && this.recognizer) this.recognizer.authorizationToken = token;
      } catch (e) {
        if (gen !== this.generation || !this.running) return;
        this.onStatus('error', `更新 Azure 令牌失败：${describe(e)}（稍后会再试）`);
        this.t.clearTimeout(this.tokenTimer);
        this.tokenTimer = this.t.setTimeout(() => this._refreshToken(gen), TOKEN_RETRY_MS);
      }
    }

    _heard() {
      this.heardAt = this.t.now();
      this.stallTries = 0;
    }

    _onRecognizing(e) {
      this._heard();
      const r = e && e.result;
      const text = r && r.text;
      if (!text) return;
      // 注意：同一句话的中间结果，Azure 也会调整它的起点（offset），所以不能拿 offset 变了来判断"换了一句"
      // （第 4.0 版这样做了，结果同一句话的开头被当成单独的一句发了出去，字幕里出现"其实其实……"这样的重复）。
      // 只有新结果的起点已经在上一句中间结果的结尾之后，才说明上一句的定稿真的丢了。
      // 4.12：一句话刚开口的头一个字，Azure 的下一条中间结果常常把起点挪到这个字后面（"上"→"上帝先让……"），看起来像换了一句，
      // 其实还是同一句（10 场记录里 173 次"丢了定稿"有 121 次是这样误判的，开头的字因此重复：上上帝、约约书亚）。
      // 新结果就是接着原来的字往下写的、或者只差一两个字紧跟着改过来的，都算同一句
      if (this.pending && this.pendingEnd != null && typeof r.offset === 'number' && r.offset >= this.pendingEnd && !continuesPending(this.pending, text, this.t.now() - this.pendingAt)) this._flushPending('lost-final');
      this.pending = text;
      this.pendingAt = this.t.now();
      this.pendingEnd = typeof r.offset === 'number' && typeof r.duration === 'number' ? r.offset + r.duration : this.pendingEnd;
      this.stats.partials++;
      this.send({ utteranceId: this.utteranceId, text, final: false, ...audioMeta(r) });
      this.onStatus('speech');
    }

    _onRecognized(e) {
      this._heard();
      const r = e && e.result;
      const sdk = this.sdk;
      if (r && r.reason === sdk.ResultReason.RecognizedSpeech && r.text && r.text.trim()) {
        this.stats.finals++;
        this.send({ utteranceId: this.utteranceId, text: r.text, final: true, ...audioMeta(r, this.settings.wordTimestamps) });
        this.utteranceId++;
        this.pending = '';
        this.pendingEnd = null;
      } else {
        // 没识别出内容（NoMatch），但之前有中间结果：按中间结果定稿
        const hadPending = Boolean(this.pending && this.pending.trim());
        this._flushPending('nomatch');
        // 4.9：Azure 听到有人说话、但一个字都没认出来（NoMatch 的原因是 NotRecognized：多半说的不是中文，比如讲员说了一句西班牙语）。
        // 告诉外面这段声音在哪里——中西文混合讲道时，服务器会把这几秒声音直接交给翻译引擎听。
        // 一直没人说话（InitialSilenceTimeout）、只有杂音（InitialBabbleTimeout）不算。
        if (!hadPending && this.onUnrecognized && r && r.reason === sdk.ResultReason.NoMatch) {
          const why = noMatchReason(sdk, r);
          if (!/Silence|Babble/i.test(why)) {
            this.stats.unrecognized++;
            this.onUnrecognized({ ...audioMeta(r), why });
          }
        }
      }
    }

    _onCanceled(e) {
      const sdk = this.sdk;
      if (e && e.reason === sdk.CancellationReason.EndOfStream) {
        // 声音到头了（录音测试放完了；现场是声卡被拔掉或者断开了）：重连也没用，停下来
        this._flushPending('end-of-stream');
        this.running = false;
        this._clearTimers();
        this.onStatus('ended');
        return;
      }
      this.stats.errors++;
      const code = e && e.errorCode !== undefined ? (sdk.CancellationErrorCode ? sdk.CancellationErrorCode[e.errorCode] || e.errorCode : e.errorCode) : '';
      this.onStatus('error', explainCancel(code, e && e.errorDetails), refusal(code, e && e.errorDetails));
      this._flushPending('canceled');
      this._scheduleRestart('出错', undefined, isNetworkDown(code, e && e.errorDetails));
    }

    _flushPending(reason) {
      const text = this.pending;
      this.pending = '';
      this.pendingEnd = null;
      if (text && text.trim()) {
        this.send({ utteranceId: this.utteranceId, text, final: true, reason });
        this.utteranceId++;
      }
    }

    _scheduleRestart(why, delayOverride, network = false) {
      if (!this.running) return;
      this.t.clearTimeout(this.restartTimer);
      this.t.clearTimeout(this.connectTimer);
      // 正在说的那句话按现有文字定稿：新识别器的句子编号接着往下，不会把这句覆盖掉
      this._flushPending('restart');
      // 上一次连上以后正常工作了一段时间 → 重连间隔从头算；一连上就断（比如令牌被拒）→ 间隔越来越长，不会狂连
      if (this.connectedAt != null && this.t.now() - this.connectedAt >= 10000) this.restartDelay = 1000;
      this.connectedAt = null;
      const delay = delayOverride !== undefined ? delayOverride : network ? Math.min(this.restartDelay, NETWORK_RESTART_MS) : this.restartDelay;
      this.restartDelay = Math.min(this.restartDelay * 2, MAX_RESTART_DELAY_MS);
      const old = this.recognizer;
      this.recognizer = null;
      this.generation++;
      if (old) stopRecognizer(old);
      this.stats.restarts++;
      this.onStatus('reconnecting', why);
      this.restartTimer = this.t.setTimeout(() => {
        if (this.running) this._connect(why);
      }, delay);
    }

    _clearTimers() {
      this.t.clearTimeout(this.restartTimer);
      this.t.clearTimeout(this.connectTimer);
      this.t.clearInterval(this.refreshTimer);
      this.t.clearTimeout(this.tokenTimer);
      this.restartTimer = null;
      this.refreshTimer = null;
    }
  }

  /**
   * 新来的中间结果 next 是不是还在说 pending 那一句（4.12）：
   *  - next 就是从 pending 的字开头往下写的（"约" → "约书亚……"、"ok" → "OK 所以"）
   *  - pending 只有一两个字（刚开口），不到 0.7 秒就被改成了别的（"到" → "道成肉身"、"嗯" → "呃"）
   */
  function continuesPending(pending, next, gapMs) {
    const norm = (s) => String(s || '').replace(/[\s，。！？、；：,.!?;:…'’"“”-]/g, '').toLowerCase();
    const a = norm(pending);
    const b = norm(next);
    if (!a || b.startsWith(a)) return true;
    const short = /[\u3400-\u9fff]/.test(a) ? a.length <= 2 : a.length <= 4;
    return short && gapMs <= 700;
  }

  /** 这段识别结果对应的音频到第几毫秒（offset、duration 的单位是 100 纳秒）；可选：每个词的时间 */
  function audioMeta(r, withWords) {
    const out = {};
    if (typeof r.offset === 'number' && typeof r.duration === 'number') {
      out.audioStartMs = Math.round(r.offset / 1e4);
      out.audioEndMs = Math.round((r.offset + r.duration) / 1e4);
    }
    if (withWords && r.json) {
      try {
        const best = (JSON.parse(r.json).NBest || [])[0];
        if (best && Array.isArray(best.Words)) out.words = best.Words.map((w) => [w.Word, Math.round(w.Offset / 1e4), Math.round(w.Duration / 1e4)]);
      } catch (e) {
        /* 没有词时间戳 */
      }
    }
    return out;
  }

  /** NoMatch 的原因：NotRecognized（有人说话但没认出来）/ InitialSilenceTimeout / InitialBabbleTimeout……；查不到返回 '' */
  function noMatchReason(sdk, r) {
    try {
      const d = sdk.NoMatchDetails && sdk.NoMatchDetails.fromResult(r);
      if (!d || d.reason === undefined) return '';
      return (sdk.NoMatchReason && sdk.NoMatchReason[d.reason]) || String(d.reason);
    } catch (e) {
      return '';
    }
  }

  function stopRecognizer(rec) {
    return new Promise((resolve) => {
      let done = false;
      let guard = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (guard) clearTimeout(guard);
        try {
          rec.close();
        } catch (e) {
          /* 已经关掉了 */
        }
        resolve();
      };
      guard = setTimeout(finish, 3000); // 网络断了时 stop 可能一直不回调
      try {
        rec.stopContinuousRecognitionAsync(finish, finish);
      } catch (e) {
        finish();
      }
    });
  }

  function describe(e) {
    if (!e) return '未知错误';
    if (typeof e === 'string') return e;
    return e.message || String(e);
  }

  /**
   * Azure 是不是"不让用了"（4.14）：重新连接也没用，要人去处理。
   * 免费层每月 5 小时用完以后，浏览器版 SDK 给的是 BadRequestParameters + "Quota exceeded … websocket error code: 1007"，不是 Forbidden
   */
  function refusal(code, details) {
    const c = String(code || '');
    const d = String(details || '');
    if (c === 'Forbidden' || /quota exceeded|out of (call volume )?quota|用量超过了/i.test(d)) return 'quota';
    if (c === 'AuthenticationFailure' || /不接受这个 key|没有设置 Azure/.test(d)) return 'key';
    if (/^BadRequest/.test(c)) return 'settings';
    return '';
  }

  /** 是不是网络断了。真的 SDK 断线时给的代码不一定是 ConnectionFailure：第一次常常是 RuntimeError（4.14 用真的 SDK 试出来的） */
  function isNetworkDown(code, details) {
    return String(code) === 'ConnectionFailure' || /unable to contact server|disconnected state/i.test(String(details || ''));
  }

  /** 把 Azure 的错误代码翻译成现场能看懂、知道怎么办的话 */
  function explainCancel(code, details) {
    const d = String(details || '');
    if (isNetworkDown(code, d)) return '连不上 Azure 语音服务（网络断了），正在自动重连…';
    if (refusal(code, d) === 'quota') return `Azure 说用量超过了：这个月的免费 5 小时用完了，或者同一个 key 在别的地方也正在识别。${d}`;
    switch (String(code)) {
      case 'AuthenticationFailure':
        return `Azure 拒绝了令牌（key 或区域不对）：检查 .env 里的 AZURE_SPEECH_KEY 和 AZURE_SPEECH_REGION。${d}`;
      case 'TooManyRequests':
        return `Azure 请求太多（免费版同一时间只能有一路识别，检查是不是还有别的页面在识别）。${d}`;
      case 'ServiceUnavailable':
        return `Azure 语音服务暂时不能用，正在自动重连… ${d}`;
      case 'ServiceTimeout':
        return `Azure 语音服务超时，正在自动重连… ${d}`;
      case 'BadRequest':
      case 'BadRequestParameters':
        return `Azure 不接受当前的识别设置（${d}）。可以先把 .env 里的 AZURE_POSTPROCESSING、AZURE_SEGMENTATION 删掉再试。`;
      default:
        return `Azure 识别出错（${code || '未知'}）：${d}`;
    }
  }

  return { AzureAsrEngine, applySettings, applyPhrases, explainCancel, refusal, isNetworkDown, continuesPending };
});
