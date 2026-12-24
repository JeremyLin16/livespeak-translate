#!/usr/bin/env node
/**
 * 翻译引擎对比：同一场讲道、同样的分段，交给几种翻译方式，结果并排放在一张表里，看哪种翻得好、多快。
 *
 *   node sim/compare.js sim/recordings/ephesians19_asr.jsonl --info sim/recordings/ephesians19_info.txt
 *
 * 默认比较（.env 里有哪个 key 就比较哪几种）：
 *   deepl          DeepL（先去掉"啊、哈、呢、好，"这类口头禅和口吃重复）
 *   gemini         Gemini 3.5 Flash-Lite（需要 GEMINI_API_KEY）
 *   gemini-flash   Gemini 3.6 Flash（需要 GEMINI_API_KEY）
 *   claude         Claude Haiku 4.5（需要 ANTHROPIC_API_KEY）
 *   claude-sonnet  Claude Sonnet 5（需要 ANTHROPIC_API_KEY）
 *   openai         OpenAI 兼容接口（需要 OPENAI_MODEL 等）
 * 另外可以用 --engines 指定：
 *   deepl-raw      DeepL，口语照原样发过去（第 3.0 版的做法）
 *   deepl-new      DeepL 新一代模型（quality_optimized）+ 翻译要求（custom_instructions）
 *   gemini-3.8     Gemini 3.8 Flash（最低只能开到思考级别 low，会慢一些）
 *
 * 其他选项：
 *   --engines deepl,claude   只比较这几种
 *   --limit 150              只比较前 150 段（默认 150，大约是讲道开头 8 分钟；DeepL 每种用掉约 2000 字额度）
 *   --from 300               从第 300 段开始
 *   --at 11:20               从录音第 11 分 20 秒左右的那一段开始（比如从读经的地方开始比较）
 *   --delay 300              两次请求之间至少间隔多少毫秒
 *   --manuscript 讲章.txt     讲章模式对比：每种引擎都翻两遍——不用讲章、用讲章（跟稿、按讲章里的经文纠错、翻译时参考讲章），
 *                            并排放在表里。不指定 --engines 时只比较 gemini。用 LLM 时先把讲章预先翻好（存在讲章旁边的 .es.json）
 *
 * 结果保存为 *_compare.md（和识别记录放在同一个文件夹）。如果旁边有 *_reference.txt（人工校对的讲员原话），
 * 表里会多一列"讲员实际说的"，方便分清是识别错了还是翻译错了。
 */

require('../lib/loadEnv').loadEnv();
const fs = require('fs');
const { createTranslationProvider } = require('../translationProviders');
const { sleep } = require('../lib/retry');
const { segmentRecording, loadManuscript, readReference, referenceForSegments, argValue, ROOT } = require('./recording');
const path = require('path');
const { Glossary, parseSermonTerms } = require('../lib/glossary');
const { glossaryFiles } = require('../lib/spanishBible');
const { PassageMatcher } = require('../lib/passage');
const { Manuscript } = require('../lib/manuscript');

const ENGINE_DEFS = {
  deepl: { label: 'DeepL', base: 'deepl', overrides: { clean: true }, needs: 'DEEPL_API_KEY', byDefault: true },
  'deepl-raw': { label: 'DeepL（口语照原样）', base: 'deepl', overrides: { clean: false, modelType: '', customInstructions: false }, needs: 'DEEPL_API_KEY' },
  'deepl-new': { label: 'DeepL 新一代模型+翻译要求', base: 'deepl', overrides: { clean: true, modelType: 'quality_optimized', customInstructions: true }, needs: 'DEEPL_API_KEY' },
  gemini: { label: 'Gemini 3.5 Flash-Lite（快、便宜）', base: 'gemini', overrides: { model: 'gemini-3.5-flash-lite' }, needs: 'GEMINI_API_KEY', byDefault: true },
  'gemini-flash': { label: 'Gemini 3.6 Flash（更准、贵一点）', base: 'gemini', overrides: { model: 'gemini-3.6-flash' }, needs: 'GEMINI_API_KEY', byDefault: true },
  'gemini-3.8': { label: 'Gemini 3.8 Flash（思考级别 low）', base: 'gemini', overrides: { model: 'gemini-3.8-flash', thinkingLevel: 'low' }, needs: 'GEMINI_API_KEY' },
  claude: { label: 'Claude Haiku 4.5（快、便宜）', base: 'claude', overrides: { model: 'claude-haiku-4-5-20251001' }, needs: 'ANTHROPIC_API_KEY', byDefault: true },
  'claude-sonnet': { label: 'Claude Sonnet 5（更准、慢一点）', base: 'claude', overrides: { model: 'claude-sonnet-5' }, needs: 'ANTHROPIC_API_KEY', byDefault: true },
  openai: { label: `OpenAI 兼容（${process.env.OPENAI_MODEL || ''}）`, base: 'openai', overrides: {}, needs: 'OPENAI_MODEL', byDefault: true },
};

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => a.endsWith('.jsonl'));
  if (!file) {
    console.log('用法：node sim/compare.js 识别记录_asr.jsonl [--info 讲道信息.txt] [--engines deepl,gemini,gemini-flash,claude] [--limit 150] [--from 1] [--delay 300] [--ref 对照稿_reference.txt] [--manuscript 讲章.txt]');
    process.exit(1);
  }
  const src = process.env.SOURCE_LANG || 'ZH';
  const tgt = process.env.TARGET_LANG || 'ES';
  const msFile = argValue(args, '--manuscript');
  const wanted = (argValue(args, '--engines') || (msFile && (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) ? 'gemini' : '')).split(',').map((s) => s.trim()).filter(Boolean);
  const names = (wanted.length ? wanted : Object.keys(ENGINE_DEFS).filter((n) => ENGINE_DEFS[n].byDefault)).filter((n) => {
    const def = ENGINE_DEFS[n];
    if (!def) {
      console.log(`不认识的引擎：${n}（可以用：${Object.keys(ENGINE_DEFS).join(', ')}）`);
      return false;
    }
    if (!process.env[def.needs] && !(def.needs === 'GEMINI_API_KEY' && process.env.GOOGLE_API_KEY)) {
      if (wanted.length) console.log(`跳过 ${n}：.env 里没有 ${def.needs}`);
      return false;
    }
    return true;
  });
  if (!names.length) {
    console.log('没有可以比较的引擎：请在 .env 里填 DEEPL_API_KEY、GEMINI_API_KEY 或 ANTHROPIC_API_KEY。');
    process.exit(1);
  }

  // 讲章模式：先把讲章预先翻好（用第一个 LLM 引擎，和现场一样）
  let ms = null;
  if (msFile) {
    const llm = names.map((n) => ENGINE_DEFS[n]).find((d) => d.base !== 'deepl');
    let prepProvider = null;
    if (llm) {
      try {
        prepProvider = createTranslationProvider(llm.base, { overrides: { ...llm.overrides } });
      } catch {
        prepProvider = null;
      }
    }
    const info = argValue(args, '--info') ? fs.readFileSync(argValue(args, '--info'), 'utf8') : '';
    ms = await loadManuscript(msFile, { provider: prepProvider, sermonInfo: info });
    console.log(`讲章：${ms.stats.chars} 字，${ms.stats.sentences} 句，引号里的经文/引文 ${ms.stats.quotes} 段，预先翻好 ${ms.stats.translated} 句`);
  }

  const { segments: all, sermonInfo, glossary, punctuator, engine: asrEngine } = await segmentRecording({
    file,
    infoFile: argValue(args, '--info'),
    punct: !args.includes('--no-punct'),
    manuscriptFile: msFile,
    manuscriptTranslations: ms ? ms.translations : null,
    manuscriptSolo: ms ? ms.solo : null,
  });
  // 讲章模式对比："不用讲章"的那一栏用同样的分段，只按术语表、纠错表、今日讲道信息纠错
  let msObj = null;
  if (ms) {
    msObj = new Manuscript();
    msObj.setText(ms.text);
    msObj.setTranslations(ms.translations, ms.solo);
    const plainGlossary = Glossary.load(glossaryFiles(path.join(ROOT, 'data')));
    plainGlossary.setExtraEntries(parseSermonTerms(sermonInfo));
    plainGlossary.setTodayText(sermonInfo);
    const plainPassage = new PassageMatcher();
    plainPassage.setText(sermonInfo);
    for (const s of all) {
      const a = plainGlossary.correct(s.zhPunct || s.zhRaw);
      const b = plainPassage.correct(a.text);
      plainPassage.observe(b.text);
      s.zhPlain = b.text;
    }
  }
  let from = Math.max(1, Number(argValue(args, '--from')) || 1);
  const at = argValue(args, '--at');
  if (at) {
    const [mm, ss] = String(at).split(':').map(Number);
    const ms = ((mm || 0) * 60 + (ss || 0)) * 1000;
    const k = all.findIndex((s) => s.committedAt >= ms);
    if (k >= 0) from = k + 1;
  }
  const limit = Number(argValue(args, '--limit')) || 150;
  const segments = all.slice(from - 1, from - 1 + limit);
  const delayMs = argValue(args, '--delay') !== undefined ? Number(argValue(args, '--delay')) : 300;
  const base = file.replace(/_asr\.jsonl$/, '').replace(/\.jsonl$/, '');
  // 对照稿：默认找同名的 *_reference.txt；Azure 等其他引擎的识别记录（xxx_azure_asr.jsonl）也用 xxx_reference.txt
  const refFile = argValue(args, '--ref') || [`${base}_reference.txt`, `${base.replace(/_[^_/\\]+$/, '')}_reference.txt`].find((f) => fs.existsSync(f));
  const refText = from === 1 ? readReference(refFile) : null;
  const said = refText ? referenceForSegments(segments, refText) : null;

  const engines = [];
  for (const n of names) {
    const def = ENGINE_DEFS[n];
    const warnings = [];
    const log = { log: () => {}, warn: (m) => warnings.push(String(m)) };
    const retry = {
      retries: 6,
      baseDelayMs: 1000,
      maxDelayMs: 20000,
      budgetMs: 90000,
      onRetry: (status, waitMs) => console.log(`   （${n}：接口返回 ${status}，等 ${(waitMs / 1000).toFixed(1)} 秒后重试）`),
    };
    const provider = createTranslationProvider(def.base, { glossary, log, retry, overrides: { ...def.overrides, log } });
    try {
      await provider.init({ sourceLang: src, targetLang: tgt });
    } catch (e) {
      warnings.push(`初始化出错：${e.message}`);
    }
    if (ms) {
      engines.push({ name: n, label: `${def.label}，不用讲章`, provider, warnings, history: [], out: [], ms: [], failed: 0, stopped: '', plain: true });
      engines.push({ name: `${n}+讲章`, label: `${def.label}，讲章模式`, provider, warnings, history: [], out: [], ms: [], failed: 0, stopped: '' });
    } else {
      engines.push({ name: n, label: def.label, provider, warnings, history: [], out: [], ms: [], failed: 0, stopped: '' });
    }
  }

  console.log(`比较 ${segments.length} 段（第 ${from}–${from + segments.length - 1} 段），引擎：${engines.map((e) => e.label).join('、')}`);
  for (let k = 0; k < segments.length; k++) {
    const s = segments[k];
    const line = [`[${k + 1}/${segments.length}] ${s.zh}`];
    for (const e of engines) {
      if (e.stopped) {
        e.out.push('（未翻译）');
        e.history.push({ zh: s.zh, es: '' });
        continue;
      }
      if (k > 0 && delayMs > 0) await sleep(delayMs);
      const started = Date.now();
      const zh = e.plain ? s.zhPlain : s.zh;
      // 和现场一样：这一段正好是讲章里完整的句子 → 直接用预先翻好的译文
      const direct = !e.plain && msObj ? msObj.exactTranslation(zh) : '';
      if (direct) {
        e.ms.push(0);
        e.out.push(`${direct}（讲章预译）`);
        e.history.push({ zh, es: direct });
        line.push(`   ${e.name.padEnd(9)}     0ms  ${direct}（讲章预译）`);
        continue;
      }
      try {
        const r = await e.provider.translate(zh, src, tgt, {
          context: { previous: e.history.slice(-3), following: s.lookahead, sermonInfo, manuscript: e.plain ? undefined : s.manuscript, bible: s.bible },
          hints: glossary.findTerms(zh).map((t) => ({ zh: t.zh, es: t.es })),
          doubts: e.plain ? undefined : s.doubts,
        });
        const text = typeof r === 'string' ? r : r.text;
        const took = Date.now() - started;
        e.ms.push(took);
        e.out.push(text);
        e.history.push({ zh, es: text });
        line.push(`   ${e.name.padEnd(9)} ${String(took).padStart(5)}ms  ${text}`);
      } catch (err) {
        e.failed++;
        e.out.push(`⚠ ${err.message}`);
        e.history.push({ zh, es: '' });
        line.push(`   ${e.name.padEnd(9)} ⚠ ${err.message}`);
        if (/\b456\b/.test(err.message)) e.stopped = 'DeepL 本月额度用完';
        else if (/\b402\b/.test(err.message)) e.stopped = 'Gemini 预付费额度用完了（到 AI Studio 的 Billing 页面充值后再比较）';
        else if (/Gemini/.test(err.message) && /429/.test(err.message)) e.stopped = 'Gemini 免费额度用完了（免费版每分钟、每天能发的请求数有限；在 AI Studio 开通付费后再比较）';
        else if (/\b(401|403)\b/.test(err.message)) e.stopped = 'API key 不对或没有权限';
      }
    }
    console.log(line.join('\n'));
  }

  const md = [
    '# 翻译引擎对比',
    '',
    `识别记录：${file}　　时间：${new Date().toLocaleString('zh-CN')}`,
    '',
    `识别：${asrEngine === 'azure' ? 'Azure' : 'Chrome / 本地模拟'}　　标点模型：${punctuator ? '用了' : '没用（没有安装，或者这台电脑上加载失败；运行 npm run setup-punct 检查）'}　　今日讲道信息：${sermonInfo ? `${sermonInfo.length} 字` : '没有'}` +
      `${ms ? `　　讲章：${ms.stats.chars} 字（预先翻好 ${ms.stats.translated}/${ms.stats.sentences} 句）` : ''}`,
    '',
  ];
  md.push('| 引擎 | 成功 | 失败 | 每段耗时（中位 / 九成以内 / 最慢） | 备注 |', '|---|---:|---:|---|---|');
  for (const e of engines) {
    const t = e.ms.slice().sort((a, b) => a - b);
    const q = (p) => (t.length ? t[Math.min(t.length - 1, Math.floor(p * t.length))] : 0);
    const note = [e.stopped, ...new Set(e.warnings.map((w) => w.slice(0, 120)))].filter(Boolean).join('；');
    md.push(`| ${e.label} | ${e.ms.length} | ${e.failed} | ${q(0.5)} / ${q(0.9)} / ${t[t.length - 1] || 0} ms | ${cell(note)} |`);
  }
  md.push('');
  const head = ['#', ...(said ? ['讲员实际说的'] : []), ...(ms ? ['送去翻译的中文（不用讲章）', '送去翻译的中文（讲章模式）'] : ['送去翻译的中文']), ...engines.map((e) => e.label)];
  md.push(`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`);
  segments.forEach((s, k) => {
    const zhCols = ms ? `${cell(s.zhPlain)} | ${s.zhPlain === s.zh ? '（同左）' : cell(s.zh)}` : cell(s.zh);
    md.push(`| ${from + k} | ${said ? `${cell(said[k])} | ` : ''}${zhCols} | ${engines.map((e) => cell(e.out[k])).join(' | ')} |`);
  });
  const outFile = `${base}_compare${ms ? '_manuscript' : ''}.md`;
  fs.writeFileSync(outFile, `${md.join('\n')}\n`);
  console.log('');
  for (const e of engines) {
    const t = e.ms.slice().sort((a, b) => a - b);
    console.log(`${e.label}：成功 ${e.ms.length}，失败 ${e.failed}，中位耗时 ${t.length ? t[Math.floor(t.length / 2)] : 0}ms${e.warnings.length ? `；提示：${[...new Set(e.warnings)].join('；').slice(0, 200)}` : ''}`);
  }
  console.log(`\n结果已保存：${outFile}（把这个文件发给我，或请懂西语的弟兄姊妹对照看）`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
