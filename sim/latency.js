#!/usr/bin/env node
/**
 * 延迟分析：一段字幕从"识别出这些字"到"出现在大屏上"，时间都花在哪一步。
 *
 *   node sim/latency.js                     分析 logs/ 里最近一场（现场或排练）的记录
 *   node sim/latency.js logs/2026-09-28_19-30-00_segments.jsonl
 *
 * 结果打印出来，并保存成同名的 *_latency.md（没有密钥，可以直接发给别人看）。
 * 录音测试工具 node sim/azure-asr.js 录音.mp3 --translate 也用这里的函数，
 * 它还知道讲员每个字是什么时候说完的，所以多一行"讲员说完 → 识别出字"。
 */
const fs = require('fs');
const path = require('path');
const { normalizeAsrText } = require('../lib/textUtils');

const PUNCT_RE = /[\s，。！？、；：,.!?;:…“”"'‘’（）()《》〈〉「」『』—·\-]/g;
const PUNCT_CHAR = /[\s，。！？、；：,.!?;:…“”"'‘’（）()《》〈〉「」『』—·\-]/;
const strip = (s) => normalizeAsrText(s).replace(PUNCT_RE, '');

/**
 * @param {object} o
 * @param {Array} o.captions  字幕记录：{ id, zhRaw, es, reason, pieces, committedAt, requestedAt, translatedAt, shownAt, provider, fellBack, primaryError, spec, status, error }
 * @param {Array} o.asrRows   识别记录：{ t, sessionId, utteranceId, text, final, words? }
 * @param {number} [o.audioStartWall]  录音测试：音频第 0 毫秒对应的时间（有了它和 words 才能算"讲员说完"的时刻）
 */
function analyzeLatency({ captions, asrRows, audioStartWall = null }) {
  // 每句话（key = sessionId:utteranceId）的识别记录，按时间排好
  const byKey = new Map();
  for (const r of asrRows) {
    const key = `${r.sessionId}:${r.utteranceId}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push({ t: r.t, len: strip(r.text).length, norm: normalizeAsrText(r.text), final: Boolean(r.final), words: r.words });
  }
  for (const rows of byKey.values()) rows.sort((a, b) => a.t - b.t);

  const done = new Map(); // key -> 这句话里已经被前面的字幕用掉了多少个字
  const out = [];
  for (const c of [...captions].sort((a, b) => a.id - b.id)) {
    const pieces = Array.isArray(c.pieces) ? c.pieces : [];
    const last = pieces[pieces.length - 1];
    const rec = {
      id: c.id,
      zh: c.zhRaw || '',
      es: c.es || '',
      reason: c.reason || '',
      provider: c.provider || '',
      fellBack: Boolean(c.fellBack),
      primaryError: c.primaryError || '',
      spec: Boolean(c.spec ?? c.speculative),
      tier: c.tier || '',
      failed: c.status === 'failed' || c.status === 'empty' || (!c.es && !c.shownAt),
      // 不上大屏的原因：failed = 翻译失败；empty = 只是口头禅 / 听不清的几个字（翻译引擎给了空译文）
      status: c.status || '',
      committedAt: c.committedAt,
      requestedAt: c.requestedAt,
      translatedAt: c.translatedAt,
      shownAt: c.shownAt,
      // 翻译接口本身花的时间（发出请求 → 收到译文）
      apiMs: Number.isFinite(c.translatedAt) && Number.isFinite(c.requestedAt) ? c.translatedAt - c.requestedAt : Number.isFinite(c.translateMs) ? c.translateMs : Number.isFinite(c.latencyMs) ? c.latencyMs : null,
      seenAt: null,
      spokenAt: null,
    };
    if (last && last.key) {
      const rows = byKey.get(last.key) || [];
      // 这一段的最后一个字是那句话的第几个字（不算标点、空格）：用切下来那一刻的识别结果数到 piece.end。
      // （那句话前面可能有没上字幕的部分，比如讲员说的几句英文，所以不能从这句话的开头一段一段往后累加）
      const atCommit = Number.isFinite(c.committedAt) && Number.isFinite(last.end) ? [...rows].reverse().find((r) => r.t <= c.committedAt) : null;
      let upto;
      if (atCommit && atCommit.norm.length >= last.end) {
        upto = strip(atCommit.norm.slice(0, last.end)).length;
      } else {
        const own = pieces.length > 1 ? Math.max(1, (last.end || 0) - (last.start || 0)) : strip(rec.zh).length;
        upto = (done.get(last.key) || 0) + own;
      }
      done.set(last.key, upto);
      const seen = rows.find((r) => r.len >= upto);
      if (seen) rec.seenAt = seen.t;
      // 讲员说完这一段最后一个字的时刻：定稿里每个词的时间（只有录音测试才有）
      if (audioStartWall != null) {
        const fin = [...rows].reverse().find((r) => r.final && Array.isArray(r.words));
        if (fin) {
          const ends = [];
          for (const [w, off, dur] of fin.words) for (const ch of String(w)) if (!PUNCT_CHAR.test(ch)) ends.push(off + dur);
          if (ends.length) rec.spokenAt = audioStartWall + ends[Math.min(ends.length - 1, Math.max(0, upto - 1))];
        }
      }
    }
    out.push(rec);
  }

  const shown = out.filter((r) => !r.failed && Number.isFinite(r.shownAt) && Number.isFinite(r.committedAt));
  const stage = {
    speech: shown.filter((r) => r.spokenAt != null && r.seenAt != null).map((r) => r.seenAt - r.spokenAt),
    segment: shown.filter((r) => r.seenAt != null).map((r) => r.committedAt - r.seenAt),
    afterCommit: shown.map((r) => r.shownAt - r.committedAt),
    translate: shown.filter((r) => Number.isFinite(r.translatedAt)).map((r) => r.translatedAt - r.committedAt),
    queue: shown.filter((r) => Number.isFinite(r.translatedAt)).map((r) => r.shownAt - Math.max(r.committedAt, r.translatedAt)),
    api: shown.map((r) => r.apiMs).filter(Number.isFinite),
    total: shown.filter((r) => r.seenAt != null).map((r) => r.shownAt - r.seenAt),
    spokenTotal: shown.filter((r) => r.spokenAt != null).map((r) => r.shownAt - r.spokenAt),
  };
  const byReason = {};
  for (const r of shown) {
    if (r.seenAt == null) continue;
    (byReason[r.reason] = byReason[r.reason] || []).push(r.committedAt - r.seenAt);
  }
  const byProvider = {};
  for (const r of shown) {
    if (!Number.isFinite(r.apiMs)) continue;
    const k = `${r.provider || '?'}${r.fellBack ? '（备用）' : ''}`;
    (byProvider[k] = byProvider[k] || []).push(r.apiMs);
  }
  const errors = {};
  for (const r of out) {
    const e = r.primaryError || (r.status === 'failed' ? '翻译失败' : '');
    if (!e) continue;
    const k = /\b402\b/.test(e) ? '402（Gemini 预付费额度用完，要充值）' : /429/.test(e) ? '429（请求太频繁 / 额度用完）' : /超时|timeout|timed out/i.test(e) ? '超时' : e.slice(0, 60);
    errors[k] = (errors[k] || 0) + 1;
  }
  // 每一段主要慢在哪里
  for (const r of shown) {
    const parts = [
      ['识别', r.spokenAt != null && r.seenAt != null ? r.seenAt - r.spokenAt : 0],
      ['断句', r.seenAt != null ? r.committedAt - r.seenAt : 0],
      ...(Number.isFinite(r.translatedAt)
        ? [['翻译', r.translatedAt - r.committedAt], ['排队', r.shownAt - Math.max(r.committedAt, r.translatedAt)]]
        : [['翻译', r.shownAt - r.committedAt]]),
    ];
    parts.sort((a, b) => b[1] - a[1]);
    r.mainCause = parts[0][0];
    r.total = r.spokenAt != null ? r.shownAt - r.spokenAt : r.seenAt != null ? r.shownAt - r.seenAt : null;
  }
  return { rows: out, shown, stage, byReason, byProvider, errors, specHits: shown.filter((r) => r.spec).length };
}

function pctl(arr, p) {
  const a = arr.filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return null;
  return a[Math.min(a.length - 1, Math.floor(p * a.length))];
}
const sec = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)} 秒`);
const VERSION = (() => {
  try {
    return require('../package.json').version;
  } catch {
    return '?';
  }
})();
const REASON_NAMES = {
  final: '一句话说完', soft: '好断点', hard: '太长强制切', wait: '没有好断点、等太久', silence: '停顿补提交', 'carry-timeout': '短尾巴',
  'final-split': '长句拆分', end: '识别中断补发', 'session-timeout': '会话中断补发', network: '断网补发', 'no-speech': '静音补发',
  superseded: '新句覆盖', flush: '手动提交', manual: '手动提交', restart: '重连补发', 'lost-final': '补发',
};

/** 生成 Markdown 报告（中文） */
function formatLatencyReport(a, { title = '延迟分析', note = '' } = {}) {
  const L = [];
  const row = (name, arr) => `| ${name} | ${sec(pctl(arr, 0.5))} | ${sec(pctl(arr, 0.9))} | ${sec(arr.length ? Math.max(...arr) : null)} |`;
  L.push(`# ${title}`, '');
  if (note) L.push(note, '');
  L.push(`程序版本：${VERSION}`, '');
  const failed = a.rows.filter((r) => r.failed && r.status !== 'empty').length;
  const empty = a.rows.filter((r) => r.status === 'empty').length;
  const dup = a.rows.filter((r) => r.status === 'duplicate').length;
  const notShown = [
    failed ? `${failed} 段翻译失败` : '',
    empty ? `${empty} 段只是口头禅或听不清的几个字（翻译引擎没给译文）` : '',
    dup ? `${dup} 段和上一条重复` : '',
  ].filter(Boolean);
  L.push(`共 ${a.rows.length} 段字幕${notShown.length ? `；没上大屏的：${notShown.join('，')}` : ''}。`, '');
  L.push('| 环节 | 中位 | 九成以内 | 最长 |', '|---|---:|---:|---:|');
  if (a.stage.speech.length) L.push(row('讲员说完 → 识别出这些字', a.stage.speech));
  if (a.stage.segment.length) L.push(row('识别出字 → 切成一段（断句在等什么时候切）', a.stage.segment));
  L.push(row('切成一段 → 字幕发到大屏', a.stage.afterCommit));
  if (a.stage.translate.length) {
    L.push(row('　其中：切成一段 → 翻译好', a.stage.translate));
    L.push(row('　其中：翻译好 → 发出（等前面的字幕先翻译好）', a.stage.queue));
  }
  if (a.stage.api.length) L.push(row('（翻译接口本身：发出请求 → 收到译文）', a.stage.api));
  if (a.stage.spokenTotal.length) L.push(row('**合计：讲员说完 → 字幕到大屏**', a.stage.spokenTotal));
  else L.push(row('**合计：识别出字 → 字幕到大屏**', a.stage.total));
  L.push('');
  // 一句话说完才切的段（要等识别引擎的定稿）和讲员还在说就切的段，分开看
  const totalOf = (r) => (r.spokenAt != null ? r.shownAt - r.spokenAt : r.seenAt != null ? r.shownAt - r.seenAt : null);
  const fin = a.shown.filter((r) => /^final|silence|carry/.test(r.reason)).map(totalOf).filter(Number.isFinite);
  const mid = a.shown.filter((r) => /^(soft|wait|hard)/.test(r.reason)).map(totalOf).filter(Number.isFinite);
  if (fin.length && mid.length) {
    L.push(`按断句方式分开看（合计）：一句话说完才切的 ${fin.length} 段 中位 ${sec(pctl(fin, 0.5))}、九成 ${sec(pctl(fin, 0.9))}；讲员还在说就切的 ${mid.length} 段 中位 ${sec(pctl(mid, 0.5))}、九成 ${sec(pctl(mid, 0.9))}。`, '');
  }
  L.push('大屏收到字幕后，第一个词马上出现，整段逐词出齐大约再花半秒（地址后面加 ?speed=2 可以更快）。', '');

  L.push('**翻译**');
  for (const [k, v] of Object.entries(a.byProvider).sort((x, y) => y[1].length - x[1].length)) {
    if (k === 'manuscript') {
      L.push(`- 讲章预译（这一段正好是讲章里完整的句子，直接用预先翻好的译文，不用等翻译）：${v.length} 段`);
      continue;
    }
    L.push(`- ${k}：${v.length} 段，发出请求到翻译好 中位 ${sec(pctl(v, 0.5))}，九成以内 ${sec(pctl(v, 0.9))}，最慢 ${sec(Math.max(...v))}`);
  }
  const tiers = {};
  for (const r of a.shown) if (r.tier) tiers[r.tier] = (tiers[r.tier] || 0) + 1;
  if (Object.keys(tiers).length) L.push(`- Gemini 处理档位：${Object.entries(tiers).map(([k, n]) => `${k === 'priority' ? '优先（priority）' : k === 'standard' ? '普通（standard）' : k} ${n} 段`).join('，')}${tiers.standard && tiers.priority ? '（设置了优先、但有的被 Google 降成普通：优先处理的额度不够）' : ''}`);
  const errs = Object.entries(a.errors);
  if (errs.length) L.push(`- 主引擎出错：${errs.map(([k, n]) => `${k} ${n} 次`).join('，')}`);
  if (a.shown.length) L.push(`- 提前翻译用上了：${a.specHits} / ${a.shown.length} 段`);
  L.push('');

  L.push('**断句**（识别出字以后，等多久才切成一段）');
  for (const [k, v] of Object.entries(a.byReason).sort((x, y) => y[1].length - x[1].length)) {
    L.push(`- ${REASON_NAMES[k] || k}：${v.length} 段，中位等 ${sec(pctl(v, 0.5))}，九成以内 ${sec(pctl(v, 0.9))}`);
  }
  L.push('');

  const tips = latencyTips(a);
  if (tips.length) {
    L.push('**建议**');
    for (const t of tips) L.push(`- ${t}`);
    L.push('');
  }

  const slow = a.shown.filter((r) => r.total != null).sort((x, y) => y.total - x.total).slice(0, 12);
  if (slow.length) {
    L.push('**最慢的几段**', '', '| # | 合计 | 主要慢在 | 断句 | 翻译 | 中文 |', '|---:|---:|---|---:|---:|---|');
    for (const r of slow) {
      const seg = r.seenAt != null ? r.committedAt - r.seenAt : null;
      const tr = Number.isFinite(r.translatedAt) ? r.translatedAt - r.committedAt : r.shownAt - r.committedAt;
      const why = r.mainCause === '翻译' && (r.fellBack || r.primaryError) ? `翻译（${/\b402\b/.test(r.primaryError) ? '402' : /429/.test(r.primaryError) ? '429' : '主引擎慢'}→${r.provider}）` : r.mainCause === '断句' ? `断句（${REASON_NAMES[r.reason] || r.reason}）` : r.mainCause;
      L.push(`| ${r.id} | ${sec(r.total)} | ${why} | ${sec(seg)} | ${sec(tr)} | ${r.zh.replace(/\|/g, '｜').slice(0, 40)} |`);
    }
    L.push('');
  }
  return `${L.join('\n')}\n`;
}

function latencyTips(a) {
  const tips = [];
  const n = Math.max(1, a.shown.length);
  const e402 = Object.entries(a.errors).filter(([k]) => /402/.test(k)).reduce((s, [, v]) => s + v, 0);
  if (e402) tips.push(`Gemini 有 ${e402} 次"预付费额度用完"（402）：这些段只能用备用引擎翻译。到 AI Studio 的 Billing 页面充值，最好打开自动充值（auto-reload）`);
  const e429 = Object.entries(a.errors).filter(([k]) => /429/.test(k)).reduce((s, [, v]) => s + v, 0);
  if (e429) tips.push(`Gemini 有 ${e429} 次"请求太频繁/额度用完"（429）：这些段要等备用引擎或重试，延迟会多好几秒。在 AI Studio 开通付费（Billing）就不会再有`);
  const fb = a.shown.filter((r) => r.fellBack).length;
  if (fb / n > 0.1) tips.push(`${fb} 段（${Math.round((100 * fb) / n)}%）是主引擎太慢或出错、用备用引擎翻的`);
  const tr = pctl(a.stage.translate, 0.5);
  if (tr != null && tr > 1300) tips.push(`翻译中位要 ${sec(tr)}，比正常（1 秒左右）慢：多半是 Gemini 那边忙（同一个账号不同时段能差一倍）。常常这样的话，可以试试"优先处理"（.env 里写 GEMINI_SERVICE_TIER=priority，贵约八成）`);
  const wait = (a.byReason.wait || []).length;
  if (wait / n > 0.2) tips.push(`有 ${wait} 段是"没有好断点、等太久"才切的：运行 npm run setup-punct 装上标点模型，断句会快、也更准`);
  const q = pctl(a.stage.queue, 0.9);
  if (q != null && q > 1500) tips.push('不少字幕翻译好了还要等前面的先翻译好（排队）：说明有些段翻译特别慢，看上面"最慢的几段"');
  return tips;
}

// ---------------- 命令行：分析 logs/ 里的记录 ----------------

function readJsonl(file) {
  if (!file || !fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/**
 * 4.8：大屏回报的记录（logs/*_display.jsonl）：服务器发出字幕 → 大屏收到（网络）、→ 逐词出齐（网络 + 大屏显示）。
 * 网络卡顿时字幕会憋一阵再一起涌出来，这里能看出来。没有这个文件（4.7 以前、没开大屏）时返回空字符串
 */
function displayReport(rows) {
  if (!rows.length) return '';
  // 每次重连都是一个新编号：按"哪台电脑（地址）上的大屏网页 / 字幕浮窗"合在一起（4.10.1 以前的记录没有地址，就按网页 / 小窗）
  const ipOf = new Map(rows.filter((r) => r.stage === 'open' && r.ip).map((r) => [r.display, r.ip]));
  const byDisplay = new Map();
  for (const r of rows) {
    // 4.10.1 起还有 open / close（连上、断开）和 replay（重连后补发的）：不算进网络延迟。
    // 4.11.1 起还有 hb（心跳来回，没有字幕时也在测）；recv 和 hb 带着 late（大屏自己估计的"发过来这一段晚了多少"）
    if (r.stage !== 'recv' && r.stage !== 'shown' && r.stage !== 'hb') continue;
    const ip = ipOf.get(r.display) || '';
    const k = `${r.overlay ? '字幕浮窗' : '大屏网页'}${ip ? ` ${ip}` : ''}`;
    if (!byDisplay.has(k)) byDisplay.set(k, { conns: new Set(), recv: [], shown: [], hb: [], late: [] });
    const d = byDisplay.get(k);
    d.conns.add(r.display || 1);
    if (r.stage === 'shown') d.shown.push(r.ms);
    else if (r.stage === 'hb') d.hb.push(r.ms);
    else d.recv.push(r.ms);
    if (r.stage !== 'shown' && Number.isFinite(r.late)) d.late.push(r.late);
  }
  const drops = displayDrops(rows);
  if (!byDisplay.size && !drops) return '';
  const L = ['**大屏**（服务器发出字幕以后，大屏多久收到、多久逐词出齐）', ''];
  L.push('| 大屏 | 收到 中位 / 九成 / 最长 | 出齐 中位 / 九成 / 最长 | 晚 1.5 秒以上才收到 |', '|---|---|---|---:|');
  const f = (arr) => `${sec(pctl(arr, 0.5))} / ${sec(pctl(arr, 0.9))} / ${sec(arr.length ? Math.max(...arr) : null)}`;
  for (const [k, d] of byDisplay) {
    if (!d.recv.length && !d.shown.length) continue;
    L.push(`| ${k}${d.conns.size > 1 ? `（连了 ${d.conns.size} 次）` : ''} | ${f(d.recv)} | ${f(d.shown)} | ${d.recv.filter((x) => x >= 1500).length} 次 |`);
  }
  // 4.11.1：网络本身（心跳来回）和"发过去这一段"各晚了多少：分得清是发过去慢还是回来慢；卡了 5 秒以上的次数
  const net = [...byDisplay].filter(([, d]) => d.hb.length || d.late.length);
  if (net.length) {
    L.push('', '| 大屏 | 心跳来回 中位 / 九成 / 最长 | 发过去（大屏估计）中位 / 九成 / 最长 | 发过去卡了 5 秒以上 |', '|---|---|---|---:|');
    for (const [k, d] of net) L.push(`| ${k} | ${f(d.hb)} | ${f(d.late)} | ${d.late.filter((x) => x >= 5000).length} 次 |`);
  }
  const slow = [...byDisplay.values()].some((d) => d.recv.filter((x) => x >= 1500).length >= 3 || d.hb.filter((x) => x >= 1500).length >= 3);
  if (slow) L.push('', '有的字幕过了 1.5 秒以上大屏才收到：大屏那台电脑的网络卡顿（Wi-Fi 信号不好？），字幕会憋一阵再一起涌出来。最好用网线，或者大屏和服务器用同一台电脑。');
  if (drops) L.push('', drops);
  return L.join('\n');
}

/** 4.10.1：大屏断线又连上的记录（大屏网页和小窗同时断的算一次）。没有断过线时返回空字符串 */
function displayDrops(rows) {
  const opens = rows.filter((r) => r.stage === 'open' && Number(r.gapMs) > 0);
  if (!opens.length) return '';
  const events = [];
  for (const r of opens) {
    const from = r.t - r.gapMs;
    const who = r.overlay ? '字幕浮窗' : '大屏网页';
    const same = events.find((e) => Math.abs(e.from - from) < 5000 && !e.who.includes(who));
    if (same) {
      same.who.push(who);
      same.gapMs = Math.max(same.gapMs, r.gapMs);
      same.replayed = Math.max(same.replayed, r.replayed || 0);
    } else events.push({ from, gapMs: r.gapMs, who: [who], replayed: r.replayed || 0 });
  }
  const hm = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour12: false });
  const total = events.reduce((s, e) => s + e.gapMs, 0);
  const L = [`**大屏断线 ${events.length} 次**，一共空白 ${sec(total)}（断线期间的字幕重连后补上了）：`, ''];
  for (const e of events) L.push(`- ${hm(e.from)} 起空白 ${sec(e.gapMs)}（${e.who.join('、')}）${e.replayed ? `，补上 ${e.replayed} 条` : ''}`);
  L.push('', '常常断线多半是接大屏的那台电脑 Wi-Fi 不好：最好插网线。');
  return L.join('\n');
}

function main() {
  const arg = process.argv.slice(2).find((a) => !a.startsWith('--'));
  let segFile = arg;
  if (!segFile) {
    const dir = path.join(__dirname, '..', 'logs');
    const all = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('_segments.jsonl')).sort() : [];
    if (!all.length) {
      console.log('logs/ 里还没有记录。先运行服务器、在控制端开始识别讲一段话，再运行这个命令。');
      process.exit(1);
    }
    segFile = path.join(dir, all[all.length - 1]);
  }
  if (segFile.endsWith('_asr.jsonl')) segFile = segFile.replace(/_asr\.jsonl$/, '_segments.jsonl');
  const asrFile = segFile.replace(/_segments\.jsonl$/, '_asr.jsonl');
  const recs = readJsonl(segFile);
  // 4.2 版以前的记录没有 committedAt：用 waitMs（切成一段 → 发到大屏）倒推
  const captions = recs
    .filter((r) => r.id != null && r.es)
    .map((r) => ({ ...r, shownAt: r.t, committedAt: r.committedAt ?? (Number.isFinite(r.waitMs) ? r.t - r.waitMs : null) }));
  // 没上大屏的：翻译失败 / 只是口头禅（翻译引擎给了空译文）/ 和上一条重复
  const skipped = recs.filter((r) => r.id != null && !r.es && r.status);
  const cnt = (st) => skipped.filter((r) => r.status === st).length;
  const withTiming = captions.filter((c) => c.committedAt != null);
  if (!withTiming.length) {
    console.log(`${path.basename(segFile)}：这份记录里没有时间信息，没法分析。用 4.3 版重新测试一次再分析。`);
    process.exit(1);
  }
  const asrRows = readJsonl(asrFile);
  const a = analyzeLatency({ captions: withTiming, asrRows });
  const skipText = [
    cnt('failed') ? `${cnt('failed')} 段翻译失败` : '',
    cnt('empty') ? `${cnt('empty')} 段只是口头禅或听不清的几个字` : '',
    cnt('duplicate') ? `${cnt('duplicate')} 段和上一条重复` : '',
  ].filter(Boolean).join('，');
  const note = [
    skipped.length ? `另有 ${skipped.length} 段没上大屏：${skipText}。` : '',
    asrRows.length ? '' : '（没有找到同名的 _asr.jsonl 识别记录，所以算不出"断句等待"。）',
  ].filter(Boolean).join('');
  let md = formatLatencyReport(a, { title: `延迟分析：${path.basename(segFile).replace(/_segments\.jsonl$/, '')}`, note });
  const disp = displayReport(readJsonl(segFile.replace(/_segments\.jsonl$/, '_display.jsonl')));
  if (disp) md += `\n${disp}\n`;
  const outFile = segFile.replace(/_segments\.jsonl$/, '_latency.md');
  fs.writeFileSync(outFile, md);
  console.log(md);
  console.log(`已保存：${path.relative(process.cwd(), outFile)}`);
}

if (require.main === module) main();

module.exports = { analyzeLatency, formatLatencyReport, displayReport, pctl };
