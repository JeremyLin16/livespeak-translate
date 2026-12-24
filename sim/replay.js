#!/usr/bin/env node
/**
 * 重放一场真实讲道的识别记录（logs/*_asr.jsonl），不需要讲员再讲一遍：
 *
 *   node sim/replay.js logs/2026-09-28_10-30-00_asr.jsonl
 *       按记录的时间重新断句、纠错，打印每一段中文（几秒钟跑完）
 *
 *   node sim/replay.js logs/xxx_asr.jsonl --translate deepl
 *   node sim/replay.js logs/xxx_asr.jsonl --translate claude
 *       断句后再用真实的翻译引擎逐段翻译（需要 .env 里的 key），用来比较不同引擎在真实讲道上的效果
 *
 *   调断句参数：--stable 800 --target 20 --hardmax 30 --maxwait 5000
 *
 *   --info 某个文件.txt   用这个文件里的内容作为"今日讲道信息"（默认用 data/sermon-info.txt，即控制端最后保存的）
 *   --manuscript 讲章.txt 讲章模式（跟稿、按讲章里的经文纠错、翻译时参考讲章；用 LLM 翻译时先把讲章预先翻好）
 *   --no-punct            不用标点模型（默认：装了就用，和服务器一样）
 *   --limit 100           只翻译前 100 段（快速试一下）
 *   --delay 300           两次翻译请求之间至少间隔多少毫秒（默认 300；太快了 DeepL 会拒绝，报 429）
 *
 * 结果同时保存为同名的 *_replay.txt（用了翻译引擎时是 *_replay_deepl.txt、*_replay_claude.txt）。
 */

require('../lib/loadEnv').loadEnv();
const fs = require('fs');
const { createTranslationProvider } = require('../translationProviders');
const { sleep } = require('../lib/retry');
const { segmentRecording, loadManuscript, argValue } = require('./recording');

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => a.endsWith('.jsonl'));
  if (!file) {
    console.log('用法：node sim/replay.js logs/某次讲道_asr.jsonl [--translate deepl|claude|openai] [--info 讲道信息.txt] [--no-punct] [--limit 100] [--delay 300] [--stable 800] [--target 20] [--hardmax 30] [--maxwait 5000]');
    process.exit(1);
  }
  const segCfg = {};
  const map = { '--stable': 'stableMs', '--target': 'targetChars', '--hardmax': 'hardMaxChars', '--maxwait': 'maxWaitMs' };
  for (const [flag, key] of Object.entries(map)) {
    const v = argValue(args, flag);
    if (v !== undefined) segCfg[key] = Number(v);
  }

  const engine = argValue(args, '--translate');
  // 讲章模式：用 LLM 翻译时，先把讲章预先翻好（和现场一样）
  const msFile = argValue(args, '--manuscript');
  let ms = null;
  if (msFile) {
    let prepProvider = null;
    if (engine) {
      try {
        prepProvider = createTranslationProvider(engine, {});
      } catch {
        prepProvider = null;
      }
    }
    const info = argValue(args, '--info') ? fs.readFileSync(argValue(args, '--info'), 'utf8') : '';
    ms = await loadManuscript(msFile, { provider: prepProvider, sermonInfo: info });
    console.log(`讲章：${ms.stats.chars} 字，${ms.stats.sentences} 句，引文 ${ms.stats.quotes} 段，预译 ${ms.stats.translated} 句`);
  }

  // 1) 用虚拟时钟按原来的时间重放，得到断句结果
  const { segments, sermonInfo, glossary, punctuator, pipeline } = await segmentRecording({
    file,
    infoFile: argValue(args, '--info'),
    punct: !args.includes('--no-punct'),
    segmenterConfig: segCfg,
    manuscriptFile: msFile,
    manuscriptTranslations: ms ? ms.translations : null,
    manuscriptSolo: ms ? ms.solo : null,
  });

  // 2) 可选：用真实引擎逐段翻译
  const limit = Number(argValue(args, '--limit')) || segments.length;
  const delayMs = argValue(args, '--delay') !== undefined ? Number(argValue(args, '--delay')) : 300;
  let provider = null;
  if (engine) {
    // 不赶时间：接口说"太频繁"(429)或临时出错时，多等一会儿、多试几次
    const retry = {
      retries: 6,
      baseDelayMs: 1000,
      maxDelayMs: 20000,
      budgetMs: 90000,
      onRetry: (status, waitMs) => console.log(`      （接口返回 ${status}，等 ${(waitMs / 1000).toFixed(1)} 秒后重试）`),
    };
    provider = createTranslationProvider(engine, { glossary, retry });
    await provider.init({ sourceLang: process.env.SOURCE_LANG || 'ZH', targetLang: process.env.TARGET_LANG || 'ES' });
  }
  const out = [];
  const history = [];
  const times = [];
  let failed = 0;
  let stopReason = '';
  for (const s of segments.slice(0, limit)) {
    const fixes = s.corrections.length ? `   （纠正：${s.corrections.map((c) => `${c.from}→${c.to}`).join('，')}）` : '';
    // 大屏上的字幕其实是按时间一段一段出来的；这里为了对比方便，一次列出全部
    const lines = [`#${s.id} [${(s.committedAt / 1000).toFixed(1)}s ${s.reason}] ${s.zh}${fixes}`];
    if (provider && !stopReason) {
      if (history.length && delayMs > 0) await sleep(delayMs);
      const started = Date.now();
      try {
        const r = await provider.translate(s.zh, process.env.SOURCE_LANG || 'ZH', process.env.TARGET_LANG || 'ES', {
          context: { previous: history.slice(-3), following: s.lookahead, sermonInfo, manuscript: s.manuscript, bible: s.bible },
          hints: glossary.findTerms(s.zh).map((t) => ({ zh: t.zh, es: t.es })),
          doubts: s.doubts,
        });
        const text = typeof r === 'string' ? r : r.text;
        const ms = Date.now() - started;
        times.push(ms);
        lines.push(`      → ${text}   (${ms}ms)`);
        history.push({ zh: s.zh, es: text });
      } catch (e) {
        failed++;
        lines.push(`      ⚠ ${e.message}`);
        history.push({ zh: s.zh, es: '' });
        if (/\b456\b/.test(e.message)) stopReason = 'DeepL 本月额度用完，后面的段落没有翻译';
        else if (/\b402\b/.test(e.message)) stopReason = 'Gemini 预付费额度用完了，后面的段落没有翻译（到 AI Studio 的 Billing 页面充值后再试）';
        else if (/Gemini/.test(e.message) && /429/.test(e.message)) stopReason = 'Gemini 免费额度用完了，后面的段落没有翻译（在 AI Studio 开通付费后再试）';
        else if (/\b(401|403)\b/.test(e.message)) stopReason = 'API key 不对或没有权限，后面的段落没有翻译';
      }
    }
    out.push(lines.join('\n'));
    console.log(`[${s.id}/${Math.min(limit, segments.length)}] ${lines.join('\n')}`);
  }
  const lens = segments.map((s) => s.zhRaw.length);
  let summary = `\n共 ${segments.length} 段，平均每段 ${(lens.reduce((a, b) => a + b, 0) / Math.max(1, lens.length)).toFixed(1)} 字；标点模型：${punctuator ? '用了' : '没用'}；断句参数：${JSON.stringify(pipeline.segmenter.cfg)}`;
  if (provider) {
    const sorted = times.slice().sort((a, b) => a - b);
    const q = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0);
    summary += `\n翻译引擎：${engine}；翻译成功 ${times.length} 段，失败 ${failed} 段；每段翻译耗时 中位 ${q(0.5)}ms，九成在 ${q(0.9)}ms 以内，最慢 ${sorted[sorted.length - 1] || 0}ms`;
    if (stopReason) summary += `\n⚠ ${stopReason}`;
  }
  console.log(summary);
  const outFile = `${file.replace(/_asr\.jsonl$/, '').replace(/\.jsonl$/, '')}_replay${engine ? `_${engine}` : ''}${msFile ? '_manuscript' : ''}.txt`;
  fs.writeFileSync(outFile, `${out.join('\n')}\n${summary}\n`);
  console.log(`已保存：${outFile}`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
