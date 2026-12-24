#!/usr/bin/env node
/**
 * 延迟模拟：拿一场真实讲道的识别记录（按原来的时间），走一遍和现场一样的流水线
 * （断句 → 纠错 → 提前翻译 → 翻译 → 按顺序上大屏），翻译用"模拟的 Gemini / DeepL"，
 * 每次请求要多久按实测的时间来（可以用某次实测的字幕记录里 Gemini 真正花的时间）。
 * 比较几种设置下"识别出字 → 字幕上大屏"要多久、断句质量有没有变差。不联网、不花钱。
 *
 *   node sim/latency-sim.js sim/recordings/eph16_azure-manuscript_asr.jsonl \
 *        --info sim/recordings/eph16_info.txt --manuscript sim/recordings/eph16_manuscript.txt \
 *        --gemini 某次_captions.jsonl      Gemini 每次请求的时间按这份记录（同一时刻的快慢也一样）
 *        --gemini 900                      或者：Gemini 中位 0.9 秒（上下浮动）
 *        --ref 对照稿.txt                   顺便算识别错字率（断句切得太早、识别还没改好就切走，错字会变多）
 *        --variants v47,v48,...            只跑这几种设置（默认全部）
 *        --minutes 20                      只跑前 20 分钟
 *
 * 报告：sim/output/latency-sim.md
 */
const fs = require('fs');
const path = require('path');
const { VirtualClock } = require('../lib/clock');
const { Glossary } = require('../lib/glossary');
const { glossaryFiles } = require('../lib/spanishBible');
const { Pipeline } = require('../lib/pipeline');
const { Translator } = require('../lib/translator');
const TranslationProvider = require('../translationProviders/base');
const { createPunctuator } = require('../lib/punctuator');
const { loadConfig } = require('../lib/config');
const { loadBible } = require('../lib/bible');
const { analyzeLatency, pctl } = require('./latency');
const { argValue, readReference, readAsrRows } = require('./recording');
const { alignTexts } = require('./align');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'sim', 'output');

/** 可以重复的随机数（同一组设置每次结果一样） */
function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 模拟的翻译引擎：每次请求花多久由 latencyFn(现在的时间) 决定；会响应中途取消 */
class TimedProvider extends TranslationProvider {
  constructor({ name, clock, latencyFn }) {
    super();
    this._name = name;
    this.clock = clock;
    this.latencyFn = latencyFn;
    this.calls = 0;
  }

  get name() {
    return this._name;
  }

  translate(text, sourceLang, targetLang, options = {}) {
    this.calls++;
    const ms = Math.max(50, Math.round(this.latencyFn(this.clock.now())));
    return new Promise((resolve, reject) => {
      const id = this.clock.setTimeout(() => resolve({ text: `[${this._name}] ${text}` }), ms);
      if (options.signal) {
        options.signal.addEventListener('abort', () => {
          this.clock.clearTimeout(id);
          reject(new Error('aborted'));
        });
      }
    });
  }
}

/**
 * Gemini 每次请求要多久：
 *  - 数字：中位这么多毫秒，大约 ±25% 浮动，偶尔（3%）慢一倍
 *  - 字幕记录文件（某次实测）：按那次同一时刻 Gemini 真正花的时间（快的时段快、慢的时段慢）；
 *    那次被 DeepL 顶掉的段，说明 Gemini 比"等待时间 + DeepL"还慢，按再慢 0.3–1.5 秒算
 */
function geminiModel(spec, { t0, rng }) {
  if (/^\d+$/.test(String(spec))) {
    const med = Number(spec);
    return () => (rng() < 0.03 ? med * (1.8 + rng()) : med * (0.75 + rng() * 0.5));
  }
  const caps = fs
    .readFileSync(spec, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    // 录音测试的 *_captions.jsonl（status: ready），或者现场的 logs/*_segments.jsonl（翻译好的段没有 status）
    .filter((c) => (c.status === 'ready' || (c.status === undefined && c.es)) && Number.isFinite(c.requestedAt) && Number.isFinite(c.translatedAt) && c.provider !== 'manuscript');
  const pts = caps.map((c) => ({ at: c.requestedAt, ms: c.translatedAt - c.requestedAt, censored: Boolean(c.fellBack) })).sort((a, b) => a.at - b.at);
  if (!pts.length) throw new Error(`${spec} 里没有翻译时间`);
  const base = pts[0].at;
  const rel = pts.map((p) => ({ ...p, at: p.at - base }));
  return (now) => {
    const v = now - t0;
    // 时间最接近的 5 次请求里随便挑一次
    let lo = 0;
    let hi = rel.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rel[mid].at < v) lo = mid + 1;
      else hi = mid;
    }
    const k = Math.min(rel.length - 1, Math.max(0, lo - 2 + Math.floor(rng() * 5)));
    const p = rel[k];
    return p.censored ? p.ms + 300 + rng() * 1200 : p.ms;
  };
}

// 要比较的几种设置（seg = 断句参数，覆盖 Azure 的默认值；hedge = Gemini 多久没回来就同时请求 DeepL；specMax = 最多同时提前翻译几段）
const VARIANTS = {
  // 4.7.1 的 Azure 断句参数（对照）
  v47: { label: '4.7.1（断点后面要 3 个字、字稳定 0.4 秒）', seg: { stableMs: 400, tailGuard: 1, markRightContext: 3, rampStart: 85, rampPerChar: 4.5, eagerPreview: false }, hedge: 2000 },
  // 4.8 起：断点后面 2 个字、字稳定 0.3 秒、马上翻
  v48: { label: '4.8–4.11（识别结果每更新一次就马上翻）', seg: { eagerMinChance: 0 }, hedge: 2000 },
  v412: { label: '4.12（现在的设置：多半还没说完的先不翻）', seg: {}, hedge: 2000 },
  cheap: { label: '4.12，再省一点（SEG_EAGER_MIN=28）', seg: { eagerMinChance: 28 }, hedge: 2000 },
  noeager: { label: '关掉"马上翻"（SEG_EAGER_PREVIEW=off，最省）', seg: { eagerPreview: false }, hedge: 2000 },
  hedge1500: { label: '4.12 + DeepL 顶上提前到 1.5 秒', seg: {}, hedge: 1500 },
  nospec: { label: '不提前翻译（对照）', seg: {}, hedge: 2000, speculate: false },
};

const STRIP_RE = /[^㐀-鿿A-Za-z0-9]/g;

async function runVariant({ rows, variant, sermonInfo, manuscriptText, gemini, punctuator, bible, dataDir, refText, seed = 7 }) {
  const clock = new VirtualClock(0);
  const rng = seeded(seed);
  const glossary = Glossary.load(glossaryFiles(dataDir));
  const cfg = loadConfig({});
  const primary = new TimedProvider({ name: 'gemini', clock, latencyFn: geminiModel(gemini, { t0: 0, rng }) });
  const fallback = new TimedProvider({ name: 'deepl', clock, latencyFn: () => 250 + rng() * 250 });
  const translator = new Translator({ primary, fallback, clock, timeoutMs: cfg.timeoutMs, fallbackTimeoutMs: cfg.fallbackTimeoutMs, hedgeAfterMs: variant.hedge ?? cfg.hedgeAfterMs });
  const pipeline = new Pipeline({
    clock,
    glossary,
    translator,
    segmenterConfig: variant.seg || {},
    speculate: variant.speculate ?? true,
    sermonInfo,
    manuscript: manuscriptText,
    punctuate: punctuator ? (t) => punctuator.marks(t) : null,
    bible,
    // 字幕之间的最小间隔和服务器一样（.env 的 CAPTION_MIN_GAP_MS，没设时是 0）
    minGapMs: cfg.minGapMs,
    catchUpGapMs: cfg.catchUpGapMs,
  });
  if (variant.specMax) pipeline.specMax = variant.specMax;
  pipeline.setAsrEngine('azure', cfg.segmenterProfiles);
  const items = [];
  pipeline.on('segment', (s) => items.push(s));
  const t0 = rows[0].t;
  for (const r of rows) clock.setTimeout(() => pipeline.handleAsr({ sessionId: r.sessionId, utteranceId: r.utteranceId, text: r.text, final: r.final }), r.t - t0);
  const tick = clock.setInterval(() => pipeline.tick(), 150);
  await clock.runUntil(rows[rows.length - 1].t - t0 + 8000);
  clock.clearInterval(tick);
  pipeline.flush('end');
  await clock.runUntil(clock.now() + 6000);

  const asrRows = rows.map((r) => ({ ...r, t: r.t - t0 }));
  const a = analyzeLatency({ captions: items, asrRows });
  const lens = items.map((s) => s.zhRaw.replace(STRIP_RE, '').length);
  const shown = items.filter((s) => s.shownAt != null);
  const out = {
    segments: items.length,
    medianChars: pctl(lens, 0.5),
    fragments: lens.filter((n) => n <= 3).length,
    revisions: pipeline.segmenter.stats.revisionsAfterCommit,
    specCalls: pipeline.specStats.calls,
    specHits: pipeline.specStats.hits,
    deepl: shown.filter((s) => s.provider === 'deepl').length / Math.max(1, shown.length),
    requests: primary.calls,
    seg50: pctl(a.stage.segment, 0.5),
    seg90: pctl(a.stage.segment, 0.9),
    tr50: pctl(a.stage.translate, 0.5),
    tr90: pctl(a.stage.translate, 0.9),
    tot50: pctl(a.stage.total, 0.5),
    tot90: pctl(a.stage.total, 0.9),
    tot99: pctl(a.stage.total, 0.99),
  };
  if (refText) {
    const hyp = items.map((s) => s.zhRaw).join('').replace(STRIP_RE, '');
    out.cer = alignTexts(hyp, refText).cer;
  }
  return out;
}

const sec = (ms) => (ms == null ? '—' : (ms / 1000).toFixed(2));

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
  if (!file) {
    console.log('用法：node sim/latency-sim.js 识别记录_asr.jsonl [--info 讲道信息.txt] [--manuscript 讲章.txt] [--gemini 900|某次_captions.jsonl] [--ref 对照稿.txt] [--variants base,combo] [--minutes 20]');
    process.exit(1);
  }
  let rows = readAsrRows(file);
  const minutes = Number(argValue(args, '--minutes')) || 0;
  if (minutes) rows = rows.filter((r) => r.t - rows[0].t <= minutes * 60000);
  const info = argValue(args, '--info');
  const sermonInfo = info ? fs.readFileSync(info, 'utf8') : '';
  const ms = argValue(args, '--manuscript');
  const manuscriptText = ms ? fs.readFileSync(ms, 'utf8') : '';
  const gemini = argValue(args, '--gemini') || '900';
  const ref = argValue(args, '--ref');
  const refRaw = ref ? readReference(ref) : null;
  // 对照稿和识别结果用同样的写法比较（数字、他她它、的地得……和测试集一样）
  const { strip } = require('./benchmark');
  const refText = refRaw ? strip(refRaw) : null;
  const dataDir = path.join(ROOT, 'data');
  const punctuator = createPunctuator({ log: { log() {}, warn() {} } });
  const bible = loadBible({ dataDir, sync: true, log: { log() {}, warn() {} } });
  const names = (argValue(args, '--variants') || Object.keys(VARIANTS).join(',')).split(',').filter((n) => VARIANTS[n]);
  const results = [];
  for (const n of names) {
    process.stdout.write(`${VARIANTS[n].label} … `);
    const t = Date.now();
    const r = await runVariant({ rows, variant: VARIANTS[n], sermonInfo, manuscriptText, gemini, punctuator, bible, dataDir, refText });
    results.push({ name: n, label: VARIANTS[n].label, ...r });
    console.log(`识别出字 → 上大屏 中位 ${sec(r.tot50)} 秒 / 九成 ${sec(r.tot90)} 秒（${((Date.now() - t) / 1000).toFixed(0)}s）`);
  }
  const L = [
    '# 延迟模拟',
    '',
    `识别记录：${path.basename(file)}${minutes ? `（前 ${minutes} 分钟）` : ''}；Gemini 请求时间：${/^\d+$/.test(gemini) ? `中位 ${gemini} 毫秒` : `按 ${path.basename(gemini)} 实测`}；DeepL 0.25–0.5 秒。`,
    '时间都是"识别出这些字 → 字幕到大屏"（再加 Azure 识别本身约 0.4 秒、大屏逐词出齐约 0.5 秒）。',
    '',
    '| 设置 | 合计 中位 / 九成 / 99% | 断句等待 中位 / 九成 | 切下来 → 翻译好 中位 / 九成 | DeepL 顶上 | 段数 · 每段字数 · 碎片 | 识别改了已切走的字 | 提前翻译 用上 / 发出 | Gemini 请求数 | 识别错字率 |',
    '|---|---|---|---|---:|---|---:|---|---:|---:|',
  ];
  for (const r of results) {
    L.push(`| ${r.label} | **${sec(r.tot50)}** / ${sec(r.tot90)} / ${sec(r.tot99)} | ${sec(r.seg50)} / ${sec(r.seg90)} | ${sec(r.tr50)} / ${sec(r.tr90)} | ${(r.deepl * 100).toFixed(0)}% | ${r.segments} · ${r.medianChars} · ${r.fragments} | ${r.revisions} | ${r.specHits} / ${r.specCalls} | ${r.requests} | ${r.cer != null ? `${(r.cer * 100).toFixed(2)}%` : '—'} |`);
  }
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'latency-sim.md'), `${L.join('\n')}\n`);
  console.log(`\n报告：${path.relative(process.cwd(), path.join(OUT, 'latency-sim.md'))}`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = { runVariant, VARIANTS, TimedProvider, geminiModel };
