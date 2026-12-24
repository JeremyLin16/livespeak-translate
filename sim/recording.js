/**
 * 重放工具共用的部分：把一场讲道的识别记录（*_asr.jsonl）按原来的时间重新走一遍
 * "断句 → 纠错"，得到和现场完全一样的中文分段（sim/replay.js 和 sim/compare.js 都用它）。
 */
const fs = require('fs');
const path = require('path');
const { VirtualClock } = require('../lib/clock');
const { Glossary } = require('../lib/glossary');
const { Pipeline } = require('../lib/pipeline');
const { Translator } = require('../lib/translator');
const MockProvider = require('../translationProviders/mock');
const { createPunctuator } = require('../lib/punctuator');
const { loadConfig } = require('../lib/config');
const { Manuscript } = require('../lib/manuscript');
const { ManuscriptPrep } = require('../lib/manuscriptPrep');
const { loadBible } = require('../lib/bible');
const { loadMishearing } = require('../lib/mishearing');
const { glossaryFiles } = require('../lib/spanishBible');
const { continuesPending } = require('../public/azure-asr');

const ROOT = path.join(__dirname, '..');

function argValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/**
 * 读一份识别记录（*_asr.jsonl）。4.11.1 以前的控制端有时把刚开口的头一个字当成"丢了定稿"的一句（"上""上帝……"→ 上上帝），
 * 记录里也留着；这里用现在的规则接回去，重放旧记录时和用现在的版本录的一样。
 */
function readAsrRows(file) {
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  if (!rows.some((r) => r.reason === 'lost-final')) return rows;
  const out = [];
  const shift = new Map(); // 接回去一句，后面的句子编号都要往前挪一个
  rows.forEach((r, k) => {
    const next = rows[k + 1];
    const prev = rows[k - 1];
    if (r.reason === 'lost-final' && next && prev && next.sessionId === r.sessionId && continuesPending(r.text, next.text, next.t - prev.t)) {
      shift.set(r.sessionId, (shift.get(r.sessionId) || 0) + 1);
      return;
    }
    out.push(shift.get(r.sessionId) ? { ...r, utteranceId: r.utteranceId - shift.get(r.sessionId) } : r);
  });
  return out;
}

/**
 * @param {object} o
 * @param {string} o.file        识别记录 *_asr.jsonl
 * @param {string} [o.infoFile]  今日讲道信息（默认 data/sermon-info.txt）
 * @param {string} [o.infoText]  直接给讲道信息的文字（给了就不读文件；'' = 当作没有填）
 * @param {object} [o.passage]   控制端选的今天的经文 { book: '士师记', spec: '6:1-16' }（4.13）
 * @param {boolean} [o.punct]    是否用标点模型（默认：装了就用）
 * @param {object} [o.segmenterConfig]
 * @param {string} [o.manuscriptFile] 讲章（讲章模式）
 * @param {object} [o.manuscriptTranslations] 讲章预先翻好的西语（loadManuscript 的结果）
 * @param {function} [o.primary]  (clock) => 翻译引擎：重放时每一段交给谁翻（默认：模拟翻译占位；sim/recheck.js 用当时的译文）
 * @param {object} [o.log]
 */
async function segmentRecording({ file, infoFile, infoText, passage = null, punct = true, segmenterConfig = {}, manuscriptFile, manuscriptTranslations = null, manuscriptSolo = null, bible = loadConfig().bible, dataDir = path.join(ROOT, 'data'), primary = null, log = console }) {
  const rows = readAsrRows(file);
  if (!rows.length) throw new Error('识别记录是空的');
  // dataDir：术语表、纠错表、和合本在哪个文件夹（测试集比较两种设置时用；平时就是 data/）
  const glossary = Glossary.load(glossaryFiles(dataDir));
  let sermonInfo = infoText || '';
  const infoPath = infoFile || path.join(ROOT, 'data', 'sermon-info.txt');
  if (infoText === undefined) {
    try {
      sermonInfo = fs.readFileSync(infoPath, 'utf8');
      log.log(`今日讲道信息：${infoPath}`);
    } catch {
      if (infoFile) throw new Error(`读不到 ${infoFile}`);
    }
  }
  const punctuator = punct ? createPunctuator({ log: { log: (m) => log.log(m), warn: (m) => log.warn(m) } }) : null;

  // 用虚拟时钟按原来的时间重放（翻译用"模拟翻译"占位，这里只要断句和纠错的结果）
  const clock = new VirtualClock(0);
  const translator = new Translator({ primary: primary ? primary(clock) : new MockProvider({ clock, latencyMs: 0, jitterMs: 0, glossary }), clock });
  const pipeline = new Pipeline({
    clock,
    glossary,
    translator,
    segmenterConfig,
    speculate: loadConfig().speculate, // 和现场一样提前翻译：认经文、纠错都看得到还没说完的半句（4.12）
    sermonInfo,
    passage,
    manuscript: manuscriptFile ? fs.readFileSync(manuscriptFile, 'utf8') : '',
    manuscriptTranslations,
    manuscriptSolo,
    punctuate: punctuator ? (t) => punctuator.marks(t) : null,
    // 和现场一样用整本和合本认经文（模拟时当场载入，第一次约 3 秒）
    bible: bible ? loadBible({ dataDir: fs.existsSync(path.join(dataDir, 'bible-cuv.txt')) ? dataDir : path.join(ROOT, 'data'), sync: true, log }) : null,
    // 提醒翻译引擎"可能听错的词"（4.12）：和现场一样
    mishearing: loadConfig().mishearings ? loadMishearing({ dataDir, glossary, clock }) : null,
  });
  // 和现场一样：Azure 的识别记录用 Azure 的断句参数
  const engine = (rows.find((r) => r.engine) || {}).engine || (rows[0].sessionId === 'azure' ? 'azure' : 'chrome');
  pipeline.setAsrEngine(engine, loadConfig().segmenterProfiles);
  const segments = [];
  pipeline.on('segment', (s) => segments.push(s));
  const t0 = rows[0].t;
  for (const r of rows) {
    clock.setTimeout(() => pipeline.handleAsr({ sessionId: r.sessionId, utteranceId: r.utteranceId, text: r.text, final: r.final }), r.t - t0);
  }
  const tick = clock.setInterval(() => pipeline.tick(), 150);
  await clock.runUntil(rows[rows.length - 1].t - t0 + 10000);
  clock.clearInterval(tick);
  pipeline.flush('end');
  await clock.runUntil(clock.now() + 1000);
  return { segments, sermonInfo, glossary, punctuator, pipeline, engine, startedAt: t0 };
}

/**
 * 讲章模式的测试工具共用：读讲章；给了翻译引擎（Gemini / Claude）时先把讲章预先翻好（和现场保存讲章后一样），
 * 译文存在讲章旁边的 <讲章>.es.json，下次直接用。返回 { text, translations, stats }
 */
async function loadManuscript(file, { provider = null, sermonInfo = '', log = console } = {}) {
  const text = fs.readFileSync(file, 'utf8');
  const ms = new Manuscript();
  ms.setText(text);
  const cache = `${file.replace(/\.[^./\\]+$/, '')}.es.json`;
  const prep = new ManuscriptPrep({ provider, file: cache, log: { warn: (m) => log.warn(m) }, bible: loadConfig().bible ? loadBible({ dataDir: path.join(ROOT, 'data'), sync: true, log }) : null });
  if (prep.available && ms.active) {
    const missing = ms.sentences.filter((s) => !prep.lines[s.key]).length;
    if (missing) {
      log.log(`讲章预译：${missing} 句还没有西语，先用 ${provider.name} 翻好（和现场保存讲章以后一样，大约一两分钟）…`);
      let shown = 0;
      prep.on('progress', (st) => {
        if (st.done - shown >= 40 || (st.done === st.total && st.done !== shown)) {
          shown = st.done;
          log.log(`  ${st.done}/${st.total} 句`);
        }
      });
      const st = await prep.start(ms, { sermonInfo });
      if (st.error) log.warn(`  讲章预译：${st.error}`);
    }
  }
  ms.setTranslations(prep.lines, prep.solo);
  return { text, translations: prep.lines, solo: [...prep.solo], stats: ms.stats(), cache };
}

/** 对照稿（人工校对的讲员原话，"分:秒  文字"一行一段）→ 连成一整段文字 */
function readReference(file) {
  if (!file || !fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
  const timed = lines.map((l) => /^\d+:\d+\s+(.+)$/.exec(l)).filter(Boolean).map((m) => m[1]);
  // 每行前面有时间（"12:30 讲员说的话"）时只取有时间的行；没有写时间的就是全文
  return (timed.length ? timed : lines).join('');
}

const stripPunct = (s) => String(s || '').replace(/[\s，。！？、；：,.!?;:“”"'‘’（）()《》—…·]/g, '');

/**
 * 把前面若干段识别文字和对照稿逐字对齐，找出每一段"讲员实际说的是什么"。
 * @returns {string[]} 和 segments 一一对应
 */
function referenceForSegments(segments, refText) {
  const hyp = segments.map((s) => stripPunct(s.zhRaw));
  const hypText = hyp.join('');
  if (!refText || hypText.length > 4000) return null; // 太长了逐字对齐太慢（对比工具默认只比较前面一部分）
  const a = refText.slice(0, Math.min(refText.length, Math.round(hypText.length * 1.3) + 200));
  const b = hypText;
  const n = a.length;
  const m = b.length;
  const D = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    D[i] = new Uint16Array(m + 1);
    D[i][0] = i;
  }
  for (let j = 0; j <= m; j++) D[0][j] = j;
  for (let i = 1; i <= n; i++) {
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= m; j++) {
      let v = D[i - 1][j - 1] + (ca === b.charCodeAt(j - 1) ? 0 : 1);
      if (D[i - 1][j] + 1 < v) v = D[i - 1][j] + 1;
      if (D[i][j - 1] + 1 < v) v = D[i][j - 1] + 1;
      D[i][j] = v;
    }
  }
  // 对照稿后面多出来的部分（识别记录只翻译了前面一段）不算差异：从最后一列里找最好的结束位置
  let bestI = n;
  for (let i = 0; i <= n; i++) if (D[i][m] < D[bestI][m]) bestI = i;
  const h2r = new Int32Array(m + 1);
  let i = bestI;
  let j = m;
  h2r[m] = bestI;
  while (j > 0) {
    if (i > 0 && D[i][j] === D[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) {
      i--;
      j--;
      h2r[j] = i;
    } else if (i === 0 || D[i][j] === D[i][j - 1] + 1) {
      j--;
      h2r[j] = i;
    } else {
      i--;
    }
  }
  const out = [];
  let pos = 0;
  for (const h of hyp) {
    out.push(a.slice(h2r[pos], h2r[pos + h.length]));
    pos += h.length;
  }
  return out;
}

module.exports = { loadManuscript, segmentRecording, readAsrRows, readReference, referenceForSegments, argValue, stripPunct, ROOT };
