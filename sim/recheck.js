#!/usr/bin/env node
/**
 * 新旧对照（4.12）：拿现场的讲道记录，看这个版本会不会翻得更好——讲道以前就能知道，不用等到星期天。
 *
 *   npm run recheck                              logs/ 里最近两场（字幕 100 条以上的）
 *   node sim/recheck.js logs/2026-12-20_14-13-50_asr.jsonl     指定某一场（可以写好几个；后面的选项也这样写，
 *                                                 不要用 npm run … --：Windows 的 PowerShell 有时会把后面的参数弄丢）
 *
 * 做法：把那一场的识别记录按原来的时间重新走一遍现在的断句和纠错，和当时的记录比较，挑出不一样的句子
 * （多提醒了一个"可能听错的词"、纠错改了字、换了地方断句），再加上一些没有变的作对照，
 * 用 .env 里的翻译引擎真的翻一遍，和当时大屏上的字幕并排放在一个网页里。
 * 会花一点钱（两场大约 150 句，用 Gemini Flash-Lite 大约 0.1 美元）；不会动 logs/ 里的记录，也不影响正在运行的服务器。
 *
 *   --limit 80     每一场最多翻几句（默认 80）
 *   --control 20   每一场挑几句没有变的作对照（默认 20）
 *   --info 某个文件.txt   那一场的讲道信息（默认当作没有填）
 *   --all          整场每一句都翻（一场大约 0.4–0.6 美元）
 *   --dry          只列出会翻哪些句子，不翻、不花钱
 *   --no-open      翻完不自动打开网页
 *   --no-cache-test   不做最后那个"提示词长一点能不能省钱"的小测试（大约 0.02 美元）
 *
 * 结果：sim/output/recheck.html（翻完自动打开；没打开就双击它）和 recheck.json（发给帮你改程序的人）
 */

require('../lib/loadEnv').loadEnv();
const fs = require('fs');
const path = require('path');
const { openUrl } = require('../lib/openUrl');
const { segmentRecording, argValue, ROOT } = require('./recording');
const { createTranslationProvider } = require('../translationProviders');
const { Translator } = require('../lib/translator');
const { realClock } = require('../lib/clock');
const { tidyCaption } = require('../lib/textUtils');
const { usageText } = require('../lib/usage');

const OUT = path.join(ROOT, 'sim', 'output');
const strip = (s) => String(s || '').replace(/[^㐀-鿿A-Za-z0-9À-ɏ]/g, '');
const noHesitation = (s) => strip(s).replace(/[呃嗯]/g, '');
const quiet = { log() {}, warn() {} };

/** 两段文字最长的相同片段有几个字 */
function longestCommon(a, b) {
  let best = 0;
  let prev = new Uint16Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Uint16Array(b.length + 1);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      }
    }
    prev = cur;
  }
  return best;
}

/**
 * 现在切出来的每一段，对应当时的哪几条字幕：时间差不多（前后 6 秒）、文字有一半以上一样。
 * segments 的 committedAt 是从 0 开始的模拟时间，startedAt = 识别记录的第一条是什么时候
 */
function matchOld(segments, old, startedAt) {
  let from = 0;
  return segments.map((s) => {
    const at = startedAt + s.committedAt;
    const raw = strip(s.zhRaw);
    while (from < old.length && old[from].at < at - 20000) from++;
    const near = [];
    for (let k = from; k < old.length && old[k].at <= at + 6000; k++) if (old[k].at >= at - 6000) near.push(old[k]);
    // 一字不差的：就是那一条（讲员连着说两遍一样的话时，取时间最近的）
    const exact = near.filter((o) => o.key === raw).sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at));
    if (exact.length) return [exact[0]];
    return near.filter((o) => {
      const n = longestCommon(raw, o.key);
      return n >= 2 && n >= Math.min(raw.length, o.key.length) * 0.5;
    });
  });
}

/** 当时的字幕记录（*_segments.jsonl）；没上大屏的（重复、空的）也留着，用来对时间 */
function readOld(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .filter((r) => r.zhRaw)
    .map((r) => ({ ...r, at: r.committedAt || r.t, key: strip(r.zhRaw) }))
    .sort((a, b) => a.at - b.at);
}

/** 挑句子：和当时不一样的（提醒 > 断句 > 纠错），加上隔一阵挑一句没有变的 */
function pick(segments, olds, { limit, control, all }) {
  const rows = segments.map((s, i) => {
    const o = olds[i];
    const why = [];
    if (s.status === 'noise') return { i, why: [] };
    if (s.doubts && s.doubts.length) why.push(`提醒：${s.doubts.map((d) => `${d.from}→${d.to.join('/')}`).join('，')}`);
    if (o.length !== 1 || o[0].key !== strip(s.zhRaw)) why.push('断句');
    else {
      const was = noHesitation(o[0].zhFixed || o[0].zhRaw);
      if (was !== noHesitation(s.zhFixed)) why.push('纠错');
    }
    return { i, why };
  });
  if (all) return rows.map((r) => ({ ...r, why: r.why.length ? r.why : ['对照'] })).filter((r) => segments[r.i].status !== 'noise');
  const weight = (r) => (r.why.some((w) => w.startsWith('提醒')) ? 3 : 0) + (r.why.includes('纠错') ? 2 : 0) + (r.why.includes('断句') ? 1 : 0);
  // 提醒、纠错的先挑；还有空位时，断句变了的整场里均匀地挑
  const room = Math.max(0, limit - control);
  const diff = rows.filter((r) => r.why.length && olds[r.i].length);
  const strong = diff.filter((r) => weight(r) >= 2).sort((a, b) => weight(b) - weight(a) || a.i - b.i).slice(0, room);
  const cuts = spread(diff.filter((r) => weight(r) < 2), room - strong.length);
  const same = spread(rows.filter((r) => !r.why.length && olds[r.i].length === 1 && olds[r.i][0].es && strip(segments[r.i].zhRaw).length >= 8), control).map((r) => ({ ...r, why: ['对照'] }));
  return [...strong, ...cuts, ...same].sort((a, b) => a.i - b.i);
}

/** 从一串里均匀地挑 n 个 */
function spread(list, n) {
  if (n <= 0) return [];
  if (list.length <= n) return list;
  return Array.from({ length: n }, (_, k) => list[Math.floor(((k + 0.5) * list.length) / n)]);
}

/** 重放时每一段用当时的译文（和翻译引擎当时改对的中文）占位：上下文、"这一场改对过的词"都和现场一样 */
function pastProvider(old) {
  const byText = new Map();
  for (const r of old) if (r.es) for (const k of [r.zhFixed, r.zhRaw]) if (k) byText.set(strip(k), r);
  return (clock) => ({
    name: 'gemini',
    translate: (text) =>
      new Promise((resolve) =>
        clock.setTimeout(() => {
          const r = byText.get(strip(text));
          resolve({ text: r ? r.es : '…', source: r && r.provider !== 'deepl' ? r.zh : undefined });
        }, 600),
      ),
  });
}

const cell = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function html(sermons, info) {
  const rows = sermons
    .map(
      (s) => `<h2>${cell(s.name)}</h2>
<p>${cell(s.summary)}</p>
<table><thead><tr><th>时间</th><th>讲员说的（识别出来的）</th><th>当时大屏上的</th><th>现在翻的</th><th>为什么挑它</th></tr></thead><tbody>
${s.rows
  .map(
    (r) => `<tr class="${r.why[0] === '对照' ? 'same' : 'diff'}"><td class="t">${cell(r.time)}</td><td>${cell(r.zhRaw)}${r.zhFixed !== r.zhRaw ? `<small>纠错后：${cell(r.zhFixed)}</small>` : ''}${r.zh && strip(r.zh) !== strip(r.zhFixed) ? `<small>翻译引擎改成：${cell(r.zh)}</small>` : ''}</td><td>${r.old.map(cell).join('<br>') || '<i>（没有）</i>'}</td><td>${r.error ? `<b class="bad">${cell(r.error)}</b>` : cell(r.es) || '<i>（空的，不上大屏）</i>'}</td><td class="why">${r.why.map(cell).join('<br>')}</td></tr>`,
  )
  .join('\n')}
</tbody></table>`,
    )
    .join('\n');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>新旧字幕对照</title>
<style>
body{font:16px/1.5 system-ui,"Microsoft YaHei",sans-serif;margin:24px auto;max-width:1280px;padding:0 16px;color:#1d2433;background:#fff}
h1{font-size:22px}h2{font-size:18px;margin-top:32px}
table{border-collapse:collapse;width:100%}th,td{border-top:1px solid #d8dde6;padding:8px 10px;text-align:left;vertical-align:top}
th{font-size:14px;color:#55607a;position:sticky;top:0;background:#fff}td.t{white-space:nowrap;color:#55607a}td.why{font-size:14px;color:#55607a;min-width:110px}
small{display:block;color:#55607a}tr.same{color:#6b7488;background:#f7f8fa}.bad{color:#b3261e}
@media (prefers-color-scheme:dark){body,th{background:#14171f;color:#e8ebf2}th,td.t,td.why,small{color:#a3adc2}th,td{border-color:#333a4a}tr.same{background:#1a1e28;color:#a3adc2}}
</style>
<h1>新旧字幕对照</h1>
<p>${cell(info)}</p>
<p>白底的是这个版本处理得不一样的句子，灰底的是没有变的（对照：看有没有反而变差）。请懂西语的人看一遍，或者把 recheck.json 发给帮你改程序的人。</p>
${rows}
</html>`;
}

/** logs/ 里最近的几场：字幕 100 条以上，识别记录和字幕记录都在 */
function recentSermons(dir, n) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('_segments.jsonl') && fs.existsSync(path.join(dir, f.replace('_segments', '_asr'))))
    .filter((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter((l) => l.includes('"es"')).length >= 100)
    .sort()
    .slice(-n)
    .map((f) => path.join(dir, f.replace('_segments', '_asr')));
}

async function recheck({ files, provider, info = '', limit = 80, control = 20, all = false, dry = false, delayMs = 150, log = console }) {
  const sermons = [];
  for (const file of files) {
    const oldFile = file.replace(/_asr\.jsonl$/, '_segments.jsonl');
    if (!fs.existsSync(oldFile)) throw new Error(`找不到当时的字幕记录：${oldFile}（要和识别记录放在同一个文件夹）`);
    const old = readOld(oldFile);
    log.log(`\n${path.basename(file)}：重新断句、纠错……`);
    const { segments, sermonInfo, pipeline, startedAt } = await segmentRecording({ file, infoText: info, primary: pastProvider(old), log: quiet });
    const olds = matchOld(segments, old, startedAt);
    const picked = pick(segments, olds, { limit, control, all });
    const changed = picked.filter((r) => r.why[0] !== '对照').length;
    const summary = `当时 ${old.filter((r) => r.es).length} 条字幕，现在切成 ${segments.length} 段；挑了 ${picked.length} 句：${changed} 句处理得不一样，${picked.length - changed} 句没有变（对照）`;
    log.log(`  ${summary}`);
    const rows = [];
    const translator = provider ? new Translator({ primary: provider, clock: realClock, timeoutMs: 20000 }) : null;
    const fresh = new Map(); // 重新翻过的段 → 译文：后面的段拿它当上文
    let stopped = '';
    for (const p of picked) {
      const s = segments[p.i];
      const row = {
        id: s.id, time: new Date(startedAt + s.committedAt).toTimeString().slice(0, 8), zhRaw: s.zhRaw, zhFixed: s.zhFixed, why: p.why,
        old: olds[p.i].map((o) => o.es || '').filter(Boolean), oldIds: olds[p.i].map((o) => o.id), zh: '', es: '', ms: null,
      };
      rows.push(row);
      if (dry || stopped) continue;
      const previous = segments.slice(Math.max(0, p.i - 3), p.i).filter((x) => x.status !== 'noise').map((x) => {
        const k = segments.indexOf(x);
        return { zh: x.zh, es: fresh.has(k) ? fresh.get(k) : olds[k].map((o) => o.es || '').filter(Boolean).join(' ') };
      });
      try {
        const r = await translator.translate(s.zhFixed, {
          context: { previous, following: s.lookahead || '', sermonInfo, bible: s.bible, manuscript: s.manuscript },
          hints: pipeline._hints(s.zhFixed),
          doubts: s.doubts,
        });
        row.es = tidyCaption(r.text);
        row.zh = r.source || '';
        row.ms = r.latencyMs;
        fresh.set(p.i, row.es);
      } catch (e) {
        row.error = e.message;
        if (/\b(401|402|403)\b|API key/.test(e.message)) stopped = e.message;
      }
      if (rows.length % 20 === 0) log.log(`  翻了 ${rows.length}/${picked.length} 句`);
      if (delayMs) await new Promise((done) => setTimeout(done, delayMs));
    }
    if (stopped) log.log(`  ⚠ 停在这里：${stopped}`);
    sermons.push({ name: path.basename(file).replace('_asr.jsonl', ''), summary, rows });
  }
  return sermons;
}

/**
 * 顺便试一下（只有 Gemini，大约 0.02 美元）：每次请求里九成是一模一样的说明（系统提示词）。Google 对重复的开头有缓存价（便宜九成），
 * 但开头要够长才有；官网没有写 Flash-Lite 要多长。这里用三种长度各发几次，看回复里说有多少 token 是从缓存读的——
 * 如果长一点就能用上缓存，以后的版本可以把术语表也放进去：又便宜，翻译引擎又能看到全部术语。
 */
async function cacheProbe({ make, glossary, usage = null, rounds = 5, log = console }) {
  const terms = glossary.entries.filter((e) => e.zh.length >= 2 && !e.flags.has('nodeepl')).map((e) => `${e.zh} = ${e.es}`);
  const lines = ['我们今天一起来祷告。', '你们要彼此相爱。', '神的恩典够我们用。', '请大家翻开圣经。', '愿神祝福你们。'];
  const out = [];
  for (const extra of [0, 170, 480]) {
    const p = make();
    if (extra) p.systemPrompts.set('ES', `${p._system('ES')}\n\nReference term list (Chinese = Spanish):\n${terms.slice(0, extra).join('\n')}`);
    const ms = [];
    const cached = [];
    try {
      for (let k = 0; k < rounds; k++) {
        const before = p.usage.cachedTokens;
        const t = Date.now();
        await p.translate(lines[k % lines.length], 'ZH', 'ES', { context: {}, hints: [] });
        ms.push(Date.now() - t);
        cached.push(p.usage.cachedTokens - before);
        await new Promise((done) => setTimeout(done, 200));
      }
    } catch (e) {
      out.push({ extra, error: e.message });
      break;
    }
    out.push({ extra, input: Math.round(p.usage.inputTokens / rounds), cached, ms });
    if (usage) for (const k of ['requests', 'inputTokens', 'outputTokens', 'cachedTokens']) usage[k] += p.usage[k]; // 一起算进花了多少
  }
  for (const r of out) log.log(r.error ? `  没试成：${r.error}` : `  每次输入 ${r.input} token：从缓存读的 ${r.cached.join('、')}；用时 ${r.ms.map((x) => (x / 1000).toFixed(1)).join('、')} 秒`);
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  let files = args.filter((a) => a.endsWith('.jsonl')).map((a) => a.replace(/_segments\.jsonl$/, '_asr.jsonl'));
  if (!files.length) files = recentSermons(path.join(ROOT, 'logs'), 2);
  if (!files.length) {
    console.log('logs/ 里没有找到讲道记录（字幕 100 条以上的）。可以自己指定：node sim/recheck.js 某个文件夹/某一场_asr.jsonl');
    process.exit(1);
  }
  const num = (name, dflt) => (argValue(args, name) !== undefined ? Number(argValue(args, name)) : dflt);
  let provider = null;
  const name = process.env.TRANSLATION_PROVIDER || 'gemini';
  const make = () => createTranslationProvider(name, { log: quiet, retry: { retries: 5, baseDelayMs: 1000, maxDelayMs: 15000, budgetMs: 60000 } });
  if (!dry) {
    provider = make();
    if (provider.init) await provider.init({ sourceLang: 'ZH', targetLang: 'ES' });
    console.log(`用 ${provider.name}${provider.model ? `（${provider.model}）` : ''} 重新翻译，大约要几分钟。`);
  }
  // data/sermon-info.txt 是现在填的，不一定是那一场的：不拿来用（要用就 --info 文件）
  const info = argValue(args, '--info') ? fs.readFileSync(argValue(args, '--info'), 'utf8') : '';
  const sermons = await recheck({ files, provider, info, limit: num('--limit', 80), control: num('--control', 20), all: args.includes('--all'), dry });
  let cache = null;
  if (provider && provider.systemPrompts && /gemini|google/i.test(name) && !args.includes('--no-cache-test')) {
    console.log('\n顺便试一下：说明（提示词）长一点，能不能用上 Google 的缓存价……');
    const { Glossary } = require('../lib/glossary');
    const { glossaryFiles } = require('../lib/spanishBible');
    cache = await cacheProbe({ make, usage: provider.usage, glossary: Glossary.load(glossaryFiles(path.join(ROOT, 'data'))) });
  }
  const used = provider && provider.usage ? usageText(provider.name, provider.usage).replace('（这次开机以来）', '') : '';
  const ms = sermons.flatMap((s) => s.rows.map((r) => r.ms)).filter((x) => x !== null).sort((a, b) => a - b);
  const summary = `版本 ${require('../package.json').version}，${new Date().toLocaleString('zh-CN')}${ms.length ? `；每句翻译中位 ${(ms[Math.floor(ms.length / 2)] / 1000).toFixed(1)} 秒、九成在 ${(ms[Math.floor(ms.length * 0.9)] / 1000).toFixed(1)} 秒以内` : ''}${used ? `；${used}` : ''}`;
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'recheck.json'), JSON.stringify({ info: summary, model: provider ? provider.model : null, cache, sermons }, null, 1));
  fs.writeFileSync(path.join(OUT, 'recheck.html'), html(sermons, summary));
  console.log(`\n${summary}`);
  console.log(`结果：${path.join('sim', 'output', 'recheck.html')}（没有自动打开的话双击它）和 recheck.json`);
  if (!dry && !args.includes('--no-open')) openUrl(path.join(OUT, 'recheck.html'));
  if (dry) for (const s of sermons) for (const r of s.rows) console.log(`  ${r.time} ${r.zhRaw}   [${r.why.join('；')}]`);
}

module.exports = { recheck, cacheProbe, matchOld, pick, readOld, longestCommon, html };

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}
