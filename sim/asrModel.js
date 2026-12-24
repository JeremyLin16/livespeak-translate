/**
 * 模拟 Chrome 语音识别（Web Speech API）的行为，生成和真实浏览器同样格式的事件序列：
 *
 *  - 边说边出"中间结果"（interim），每 150–300ms 一次，比实际说话慢 0.25–0.55 秒
 *  - 最后几个字经常先认错、过一会儿才改对；偶尔会回头改 1–1.5 秒前的字
 *  - 有些句子里某个字一直认错，直到这句话结束（final）才改对
 *  - 中间结果有时被拆成两段（前面较稳定的一段 + 后面不稳定的一段），这是 Chrome 的真实行为
 *  - 讲员停顿超过约 0.6–0.8 秒才会出"一句话结束"（final）；不停顿就一直不出
 *  - 识别会话会自己断开（onend），重新开始要几百毫秒，这期间说的话会丢
 *  - 安静超过 8 秒会因为 no-speech 断开
 *
 * 所有随机数都来自固定种子，所以每次跑出来的结果完全一样。
 */

const PUNCT_CHARS = '，。！？、；：,.!?;:“”"\'‘’（）()《》—…';
const PUNCT_RE = new RegExp(`[${PUNCT_CHARS.replace(/[-\\\]^]/g, '\\$&')}\\s]`, 'g');
const isPunct = (ch) => PUNCT_CHARS.includes(ch) || /\s/.test(ch);

const NOISE_POOL = '的是了在有他这中大来上个到说们为和地出道也时得就那要下以生会着去过家对可她里后小心多天而能好都然没于起还成事只作当想看文无开手用行方又如前本见经头面公同已从动两长知现分将外但身些与高意进把法此实回理点月明其种声全工己话儿者向情部正名定女问力机给等几很最间新什打便位因重被走电第门相次再平真听世气信少关内加化由却代军产先山太水万市眼体别处总才场师书比住员九笑性通目华报立马命张活难神数件安表原车白应路期叫死常提感金何更反合放做系计或司利受光王果亲界及今京务制解各任至清物台象记边共风战干接它许特觉望直服毛林题建南度统色字请交爱让认算论百吃义科怎元社术结六功指思非流每青管夫连远资队跟带花快条院变联言权往展该领传近留红治决周保达办运武半候七必城父强步完深区即求品士转量空甚众技轻程告江语英基满式李息写呢识极令黄德收脸钱党倒未持取设始版双历越史商千片容研像找友孩站广改议形委早房音火际则首单亚';

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @returns {{ events: Array, records: Array, stream: Array, groups: Array, endAt: number }}
 *   events  : [{ t, type: 'start'|'end'|'result', results?, resultIndex?, error? }]
 *   records : 每一句"识别结果"（final 或会话中断时被冲掉的那句），顺序和控制端分配的 utteranceId 一致
 *             { text, charTimes, lineIdx: [], truth: '' , flushed: bool }
 */
function generateAsrEvents(scenario, overrides = {}) {
  const sc = { ...scenario, ...overrides };
  const rng = mulberry32(sc.seed || 1);
  const rand = (a, b) => a + rng() * (b - a);
  const keepPunct = Boolean(sc.punctuation);

  // ---------- 1. 讲员说话的时间轴（逐字） ----------
  const stream = []; // { ch, truth, t, line, group }
  let t = 1000;
  const lineInfo = [];
  sc.lines.forEach((line, li) => {
    const asrRaw = line.asr ?? line.zh;
    const text = keepPunct ? asrRaw : asrRaw.replace(PUNCT_RE, '');
    const truth = keepPunct ? line.zh : line.zh.replace(PUNCT_RE, '');
    const rate = sc.rate * rand(0.85, 1.15);
    const startIdx = stream.length;
    let tc = t;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (!isPunct(ch)) tc += 1000 / rate;
      stream.push({ ch, truth: truth[i] ?? '', t: tc, line: li, group: -1 });
    }
    let pause = line.pause ?? rand(sc.pause[0], sc.pause[1]);
    if (sc.longPauseEvery && (li + 1) % sc.longPauseEvery === 0) pause = Math.max(pause, rand(750, 1100));
    lineInfo.push({ startIdx, endIdx: stream.length, start: t, end: tc, pause, truth, text });
    t = tc + pause;
  });

  // ---------- 2. 按停顿把话分成 Chrome 眼中的"一句话"（group） ----------
  const groups = [];
  let gStart = 0;
  lineInfo.forEach((li, i) => {
    const endpoint = rand(600, 800);
    const last = i === lineInfo.length - 1;
    if (last || li.pause >= endpoint) {
      groups.push({ startIdx: lineInfo[gStart].startIdx, endIdx: li.endIdx, endT: li.end, finalDelay: rand(350, 800) });
      gStart = i + 1;
    }
  });
  groups.forEach((g, gi) => {
    for (let i = g.startIdx; i < g.endIdx; i++) stream[i].group = gi;
    // 这句话里某个字在中间结果里一直认错，直到 final 才改对
    g.lateFix = null;
    const len = g.endIdx - g.startIdx;
    if (len > 8 && rng() < 0.12) {
      const pos = g.startIdx + Math.floor(rand(1, len - 4));
      if (!isPunct(stream[pos].ch)) g.lateFix = { pos, wrong: NOISE_POOL[Math.floor(rng() * NOISE_POOL.length)] };
    }
    g.lag = rand(250, 550);
  });

  // ---------- 3. 按时间推进，生成识别事件 ----------
  const events = [];
  const records = [];
  const lastSpeechT = stream.length ? stream[stream.length - 1].t : 0;
  const endAt = lastSpeechT + 6000;
  const sessionLen = () => (sc.sessionMaxMs ? rand(sc.sessionMaxMs[0], sc.sessionMaxMs[1]) : Infinity);

  let sessionStart = 500;
  let sessionEnd = sessionStart + sessionLen();
  let finals = []; // 本次会话里已经定稿的结果
  events.push({ t: sessionStart, type: 'start' });
  let gi = 0; // 当前句 group
  let uStart = groups.length ? groups[0].startIdx : 0; // 当前 Chrome 句子从第几个字开始（会话中断后会往后挪）
  let lastInterim = null; // { text, idxs }
  let midRevision = null; // { idx, until, ch }
  let networkGapDone = false;
  let lastActivity = sessionStart;
  let tau = sessionStart;

  const restart = (at, reason, delay) => {
    events.push({ t: at, type: 'end', error: reason });
    if (lastInterim && lastInterim.text) {
      records.push(makeRecord(lastInterim.text, lastInterim.idxs, true));
    }
    lastInterim = null;
    finals = [];
    const back = at + delay;
    // 断开期间说的话丢失：当前句从重新开始后说出的第一个字算起
    if (gi < groups.length) {
      const g = groups[gi];
      let k = Math.max(uStart, g.startIdx);
      while (k < g.endIdx && stream[k].t <= back) k++;
      uStart = k;
      if (uStart >= g.endIdx) {
        gi++;
        while (gi < groups.length && groups[gi].endIdx <= uStart) gi++;
        if (gi < groups.length) uStart = Math.max(groups[gi].startIdx, uStart);
      }
    }
    sessionStart = back;
    sessionEnd = sessionStart + sessionLen();
    events.push({ t: sessionStart, type: 'start' });
    lastActivity = sessionStart;
    return back;
  };

  function makeRecord(text, idxs, flushed) {
    return {
      text,
      charTimes: idxs.map((i) => (i >= 0 ? stream[i].t : null)),
      lines: [...new Set(idxs.filter((i) => i >= 0).map((i) => stream[i].line))],
      truth: idxs.filter((i) => i >= 0).map((i) => stream[i].truth).join(''),
      flushed,
    };
  }

  while (tau < endAt) {
    tau += rand(150, 300);

    if (sc.networkGapAt && !networkGapDone && tau >= sc.networkGapAt) {
      networkGapDone = true;
      tau = restart(tau, 'network', 2000);
      continue;
    }
    if (tau >= sessionEnd) {
      tau = restart(sessionEnd, 'session-timeout', rand(250, 600));
      continue;
    }
    if (gi >= groups.length) {
      if (tau - lastActivity > 8000) tau = restart(tau, 'no-speech', rand(250, 500));
      continue;
    }

    const g = groups[gi];
    // 已识别到第几个字
    let k = uStart;
    while (k < g.endIdx && stream[k].t <= tau - g.lag) k++;
    const finalAt = stream[g.endIdx - 1].t + g.finalDelay;

    if (k >= g.endIdx && tau >= finalAt) {
      // 一句话结束：final（用正确的识别文字，包括 lateFix 修正）
      const idxs = range(uStart, g.endIdx);
      const text = idxs.map((i) => stream[i].ch).join('');
      if (text) {
        finals.push({ isFinal: true, transcript: text });
        events.push({ t: tau, type: 'result', resultIndex: finals.length - 1, results: cloneResults(finals, []) });
        records.push(makeRecord(text, idxs, false));
        lastActivity = tau;
      }
      lastInterim = null;
      gi++;
      uStart = gi < groups.length ? groups[gi].startIdx : uStart;
      continue;
    }
    if (k <= uStart) {
      // 还没识别出这句话的任何字；很久没说话 → no-speech 断开
      if (tau - lastActivity > 8000) tau = restart(tau, 'no-speech', rand(250, 500));
      continue;
    }

    // 中间结果
    const idxs = range(uStart, k);
    const chars = idxs.map((i) => (g.lateFix && g.lateFix.pos === i ? g.lateFix.wrong : stream[i].ch));
    const newest = tau - g.lag;
    for (let j = 0; j < idxs.length; j++) {
      const age = newest - stream[idxs[j]].t;
      if (age < 350 && !isPunct(chars[j]) && rng() < 0.45) chars[j] = NOISE_POOL[Math.floor(rng() * NOISE_POOL.length)];
    }
    // 偶尔回头改 1–1.5 秒前的字（持续一两次更新）
    if (midRevision && midRevision.until > tau && midRevision.idx < idxs.length) {
      chars[midRevision.idx] = midRevision.ch;
    } else if (idxs.length > 8 && rng() < 0.07) {
      const back = Math.floor(rand(4, 8));
      const idx = Math.max(0, idxs.length - back);
      midRevision = { idx, until: tau + rand(250, 600), ch: NOISE_POOL[Math.floor(rng() * NOISE_POOL.length)] };
      if (!isPunct(chars[idx])) chars[idx] = midRevision.ch;
    }
    const text = chars.join('');
    if (lastInterim && lastInterim.text === text) continue;
    lastInterim = { text, idxs };
    lastActivity = tau;
    // Chrome 有时把中间结果拆成两段：前面较稳定 + 后面不稳定
    let parts = [text];
    if (text.length > 6 && rng() < 0.5) {
      const tailLen = Math.floor(rand(2, 6));
      parts = [text.slice(0, text.length - tailLen), text.slice(text.length - tailLen)];
    }
    events.push({
      t: tau,
      type: 'result',
      resultIndex: finals.length,
      results: cloneResults(finals, parts.map((p) => ({ isFinal: false, transcript: p }))),
    });
  }

  return { events, records, stream, groups, endAt, lines: lineInfo };
}

function range(a, b) {
  const out = [];
  for (let i = a; i < b; i++) out.push(i);
  return out;
}

/** 做成和浏览器 SpeechRecognitionResultList 一样的结构：results[i].isFinal、results[i][0].transcript */
function cloneResults(finals, interims) {
  return [...finals, ...interims].map((r) => {
    const obj = { isFinal: r.isFinal, length: 1 };
    obj[0] = { transcript: r.transcript, confidence: r.isFinal ? 0.9 : 0.01 };
    return obj;
  });
}

module.exports = { generateAsrEvents, mulberry32, PUNCT_RE, isPunct };
