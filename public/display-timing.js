/**
 * 大屏字幕"逐词出现、一行行往上滚"的节奏。大屏网页（display.html）和测试（sim/displayModel.js）共用这一份，
 * 模拟报告里"显示时间够不够读"算的就是真正大屏上的节奏。
 *
 * 字幕一段一段从服务器来（每段一两行）。整段一下子出现，眼睛要回头找从哪里开始读；
 * 按说话的节奏一个词一个词地出现，读的人跟着走就行，满一行往上滚一行。
 *  - 出字很快（每秒 90 个字母起，一段平均 0.4 秒出齐），积压越多越快
 *  - 一行字最好在屏幕上停留"读完它的时间"再滚出去（窗口只放得下两三行、又连着来了几段长字幕时，稍微等一下再出下一行）。
 *    但从上次全部显示完算起，为了等上一行读完而停下来的时间加起来最多 maxHoldMs（1.2 秒）：
 *    讲员一口气讲很久的时候，宁可滚得快一点，也不能越落越远、等讲员停下来才一下子全涌出来（4.8）
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DisplayTiming = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  const TIMING = {
    baseCps: 90, //      没有积压时每秒显示的字母数（4.7 以前是 60）
    catchup: 0.8, //     每积压 1 个字母，每秒再多显示 0.8 个
    minWordMs: 16,
    maxWordMs: 450,
    dwellCps: 15, //     一行最好停留（这一行的字母数 ÷ 15）秒再滚出去……
    dwellMinMs: 1200, // ……至少 1.2 秒、最多 4.5 秒
    dwellMaxMs: 4500,
    relaxFrom: 100, //   积压超过 100 个字母，停留时间开始缩短；积压到 300 个字母就不再等
    relaxTo: 300,
    maxHoldMs: 1200, //  从上次全部显示完算起，为了让上一行读完而等的时间加起来最多这么久
    lagFastMs: 400, //   字幕比服务器发来的时间晚了这么多以后，出字越来越快（晚 1.2 秒时快 3 倍）
    idleMinMs: 12000, // 讲员停下来（祷告、唱诗）这么久没有新字幕，字幕淡出
    idleExtraMs: 4000,
    readCps: 14, //      估算读完一段要多久（每秒 14 个字母，偏慢的读者）
    staleMs: 5000, //    4.11.1：网络卡了一阵、几条一起到时，比服务器发出晚了 5 秒以上、后面还有更新的：直接整块显示
    lastStaleMs: 20000, // 最新的那一条照常逐词出，除非它自己也晚了 20 秒以上（断线很久以后补上的）
  };

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /**
   * 显示完一个词以后，隔多久显示下一个。backlogChars = 还没显示的字母数（包括后面排队的段）；
   * lagMs = 正在显示的这一段已经比服务器发来的时间晚了多久
   */
  function wordDelayMs(wordChars, backlogChars, speed = 1, lagMs = 0) {
    let cps = (TIMING.baseCps + TIMING.catchup * Math.max(0, backlogChars)) * speed;
    if (lagMs > TIMING.lagFastMs) cps *= Math.min(4, 1 + (lagMs - TIMING.lagFastMs) / 400);
    return clamp(((wordChars + 1) / cps) * 1000, TIMING.minWordMs, TIMING.maxWordMs);
  }

  /** 最上面那一行（lineChars 个字母）最好显示多久，再被滚出可视区域 */
  function lineDwellMs(lineChars, backlogChars) {
    const want = clamp((lineChars / TIMING.dwellCps) * 1000, TIMING.dwellMinMs, TIMING.dwellMaxMs);
    const relax = clamp((TIMING.relaxTo - backlogChars) / (TIMING.relaxTo - TIMING.relaxFrom), 0, 1);
    return want * relax;
  }

  /** 换行之前最多还能等多久：从上次全部显示完算起已经等了 heldMs，加起来不能超过 maxHoldMs */
  function holdBudgetMs(heldMs) {
    return Math.max(0, TIMING.maxHoldMs - Math.max(0, heldMs));
  }

  /** 最后一段显示完以后，没有新字幕的话多久淡出 */
  function idleDelayMs(text) {
    return Math.max(TIMING.idleMinMs, (String(text || '').length / TIMING.readCps) * 1000 + TIMING.idleExtraMs);
  }

  // 4.14：经文出处不拆到两行（"Jueces 6:11"、"1 Corintios 13"、"capítulo 6"）：当作一个词，中间是不换行的空格
  const NBSP = '\u00a0';
  const BOOKS =
    'Génesis Éxodo Levítico Números Deuteronomio Josué Jueces Rut Samuel Reyes Crónicas Esdras Nehemías Ester Job Salmos? Proverbios Eclesiastés Cantares Isaías Jeremías Lamentaciones Ezequiel Daniel Oseas Joel Amós Abdías Jonás Miqueas Nahúm Habacuc Sofonías Hageo Zacarías Malaquías ' +
    'Mateo Marcos Lucas Juan Hechos Romanos Corintios Gálatas Efesios Filipenses Colosenses Tesalonicenses Timoteo Tito Filemón Hebreos Santiago Pedro Judas Apocalipsis';
  const BOOK_RE = new RegExp(`^[(«¿¡"“]*(?:[1-3]${NBSP})?(?:${BOOKS.split(' ').join('|')})$`);
  const BOOK_NO_RE = /^[(«¿¡"“]*[1-3]$/; // 1 Corintios 的 1
  const PART_RE = /^(?:cap[ií]tulos?|vers[ií]culos?)$/i;
  const VERSE_RE = /^\d{1,3}:\d{1,3}(?:[-–]\d{1,3}(?::\d{1,3})?)?[.,;:!?)»”"]*$/; //  6:11-16
  const CHAPTER_RE = /^\d{1,3}(?:[-–]\d{1,3})?[.,;:!?)»”"]*$/; //                        13

  function splitWords(text) {
    const words = String(text || '').trim().split(/\s+/).filter(Boolean);
    const out = [];
    for (let i = 0; i < words.length; i++) {
      let w = words[i];
      const next = () => words[i + 1] || '';
      if (BOOK_NO_RE.test(w) && BOOK_RE.test(next())) w += NBSP + words[++i];
      if (VERSE_RE.test(next()) ? /^[^a-z\d]*\d?.?[A-ZÀ-Þ]/.test(w) || PART_RE.test(w) : CHAPTER_RE.test(next()) && (BOOK_RE.test(w) || PART_RE.test(w))) w += NBSP + words[++i];
      out.push(w);
    }
    return out;
  }

  /**
   * 4.11.1：大屏估计"服务器那边现在几点"（两台电脑的钟不一定对得上）。
   * 服务器发来的每条消息都带着发出的时间 t；到得最快的那条最接近"一发出就到了"，
   * 所以 偏差 = 最大的（t − 收到时本机的时间）。只看最近两分钟的（钟慢慢走偏、服务器对时以后也跟得上），
   * 但至少留 8 条：断线很久、刚连上时，断线以前那几条还是准的。local 用 performance.now()（不会被对时改动）
   */
  function createServerClock({ windowMs = 120000, keep = 64, minKeep = 8 } = {}) {
    const samples = []; // { at: 本机时间, d: t − 本机时间 }
    return {
      note(t, local) {
        if (!Number.isFinite(t) || !Number.isFinite(local)) return;
        samples.push({ at: local, d: t - local });
        while (samples.length > keep || (samples.length > minKeep && local - samples[0].at > windowMs)) samples.shift();
      },
      /** 服务器那边现在大约几点；还没收到过带时间的消息时是 null */
      now(local) {
        if (!samples.length) return null;
        let best = -Infinity;
        for (const s of samples) if (s.d > best) best = s.d;
        return local + best;
      },
      /** 服务器在 at 发出的东西，到现在已经晚了多久（毫秒，不会是负数）；不知道时是 null */
      lateness(at, local) {
        const now = this.now(local);
        if (now === null || !Number.isFinite(at)) return null;
        return Math.max(0, now - at);
      },
      get size() {
        return samples.length;
      },
    };
  }

  /**
   * 4.11.1：网络卡了一阵、几条字幕一起到的时候，前面几条要不要直接整块显示。
   * late = 还在排队的每一段（从前往后）现在比服务器发出时晚了多少毫秒（不知道的是 null）。
   * 返回最前面有几段直接显示：晚了 staleMs 以上、而且后面还有更新的；最新的一条照常逐词出（除非它自己也晚了 lastStaleMs 以上）。
   * 以前这几条都按"积压越多出字越快"的节奏一口气刷出来，看起来就是"一下子涌出来一大片"
   */
  function staleCount(late, { staleMs = TIMING.staleMs, lastStaleMs = TIMING.lastStaleMs } = {}) {
    let n = 0;
    for (let i = 0; i < late.length; i++) {
      const limit = i === late.length - 1 ? lastStaleMs : staleMs;
      if (late[i] === null || late[i] === undefined || !(late[i] > limit)) break;
      n++;
    }
    return n;
  }

  return { TIMING, wordDelayMs, lineDwellMs, holdBudgetMs, idleDelayMs, splitWords, createServerClock, staleCount };
});
