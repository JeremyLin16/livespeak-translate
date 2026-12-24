#!/usr/bin/env node
/**
 * 用 Azure 识别一段讲道录音：结果存成和现场一样的识别记录（*_asr.jsonl），
 * 并和人工校对的对照稿比较，算出识别错字率、圣经术语认对了多少、识别延迟。
 *
 *   node sim/azure-asr.js 讲道录音.mp3 --name ephesians19 --info sim/recordings/ephesians19_info.txt
 *
 * 得到的 sim/recordings/ephesians19_azure_asr.jsonl 可以直接交给别的工具：
 *   node sim/compare.js sim/recordings/ephesians19_azure_asr.jsonl --info sim/recordings/ephesians19_info.txt
 *
 * 选项：
 *   --minutes 10         识别多少分钟（默认 10；一次测试就用掉这么多 Azure 额度，免费版每月 5 小时）
 *   --from 0:00          从录音的第几分几秒开始
 *   --speed 1            1 = 按真实速度送声音（能测延迟，10 分钟就要 10 分钟）；2–4 = 快几倍（不测延迟）
 *   --name ephesians19   输出文件名的前缀（和 *_reference.txt 对照稿同名，就能自动比较错字率）
 *   --info 文件           今日讲道信息（经文、术语会作为热词）
 *   --manuscript 讲章.txt  讲章模式（和现场在控制端贴上讲章一样）：讲章里的经文、书名、强调的词加进热词；
 *                         --translate 时跟稿、按讲章里的经文纠错、翻译时参考讲章（先用翻译引擎把讲章预先翻好）
 *   --variant 名字        给这次的设置起个名字，输出文件名里会带上，方便比较几种设置
 *   --segmentation semantic | 500    断句方式：按意思断句，或者停顿多少毫秒算一句话结束
 *   --post PostRefinement | TrueText 后处理：PostRefinement = 定稿再精修一遍（更准）；TrueText = 中间结果也带标点
 *   --stable 2           中间结果里的字至少出现几次才返回（更稳定，但稍慢）
 *   --weight 1.5         热词权重（0–2，默认 1）
 *   --endpoint ID        用自定义语音模型（Custom Speech）识别，和 .env 里的 AZURE_SPEECH_ENDPOINT_ID 一样
 *   --no-phrases         不用热词（对比热词有没有用）
 *   --channel 1|2|mix    多声道录音用哪一路（默认两路混合）
 *   --ref 对照稿.txt      指定对照稿（默认找 sim/recordings/<name>_reference.txt）
 *   --translate          端到端延迟测试：识别的同时，像现场一样断句、用 .env 里的翻译引擎真的翻译（会用掉少量翻译额度），
 *                        算出"讲员说完 → 字幕到大屏"每一步花了多久，存成 *_latency.md（按真实速度跑）
 *   --mixed always|auto  中西文混合讲道的测试（要和 --translate 一起用，翻译引擎要是 Gemini）：和现场选了"讲员的语言"一样，
 *                        把每一段的声音和文字一起交给翻译引擎听。录一段自己说的中文夹西语（手机录音就行），例如：
 *                          node sim/azure-asr.js 我的录音.m4a --name mixed-test --translate --mixed always --minutes 2
 *                        结果存成 *_mixed.md：每一条字幕的"识别出来的文字 / 翻译引擎听到的原话 / 译文"，把它发给我
 *
 * 其他设置和现场一样，从 .env 读取：AZURE_SPEECH_KEY、AZURE_SPEECH_REGION、AZURE_SPEECH_LANG……
 */

require('../lib/loadEnv').loadEnv();
const fs = require('fs');
const path = require('path');
const { AzureAsrEngine } = require('../public/azure-asr');
const { AzureTokenIssuer, buildPhraseList } = require('../lib/azureSpeech');
const { loadConfig } = require('../lib/config');
const { Glossary, parseSermonTerms } = require('../lib/glossary');
const { glossaryFiles } = require('../lib/spanishBible');
const { PassageMatcher } = require('../lib/passage');
const { loadAudio, parseTime } = require('./audio');
const { argValue, stripPunct, ROOT } = require('./recording');
const { analyzeLatency, formatLatencyReport } = require('./latency');
const { Manuscript } = require('../lib/manuscript');
const { loadManuscript } = require('./recording');

const SAMPLE_RATE = 16000;
const CHUNK = 1600; // 每次送 0.1 秒
const ASSUMED_LATENCY_MS = 300; // 快速模式下没法测延迟：假设结果在这段声音说完 0.3 秒后到达

async function main(args = process.argv.slice(2), inject = {}) {
  const audioFile = args.find((a, i) => !a.startsWith('--') && (i === 0 || !args[i - 1].startsWith('--') || ['--no-phrases'].includes(args[i - 1])));
  if (!audioFile) {
    console.log('用法：node sim/azure-asr.js 讲道录音.mp3 --name ephesians19 --info sim/recordings/ephesians19_info.txt [--minutes 10] [--speed 1]');
    process.exit(1);
  }
  let sdk = inject.sdk;
  if (!sdk) {
    try {
      sdk = require('microsoft-cognitiveservices-speech-sdk');
    } catch {
      throw new Error('没有安装 Azure 语音 SDK：在程序文件夹里运行 npm install');
    }
  }
  const cfg = loadConfig(inject.env || process.env);
  const a = cfg.asr.azure;
  if (!a.key) throw new Error('.env 里没有 AZURE_SPEECH_KEY（和 AZURE_SPEECH_REGION）。先在 Azure 建一个"语音服务"资源，把密钥和区域填进 .env');

  const fromSec = parseTime(argValue(args, '--from'));
  const minutes = Number(argValue(args, '--minutes')) || 10;
  const live = args.includes('--translate');
  const mixedArg = String(argValue(args, '--mixed') || '').toLowerCase();
  const mixed = mixedArg === 'always' || mixedArg === 'auto' ? mixedArg : 'off';
  if (mixedArg && mixed === 'off') throw new Error('--mixed 后面写 always（每一句都听）或者 auto（出现外文字母时才听）');
  if (mixed !== 'off' && !live) throw new Error('--mixed 要和 --translate 一起用（要真的调用翻译引擎才看得出效果）');
  const speed = live ? 1 : Math.max(0.5, Number(argValue(args, '--speed')) || 1); // 测延迟必须按真实速度
  const name = argValue(args, '--name') || 'recording';
  const variant = argValue(args, '--variant') || '';
  const outDir = inject.outDir || path.join(ROOT, 'sim', 'recordings');
  const msFile = argValue(args, '--manuscript');
  const base = path.join(outDir, `${name}_azure${msFile ? '-manuscript' : ''}${variant ? `-${variant.replace(/[^\w-]+/g, '')}` : ''}`);
  const settings = {
    language: argValue(args, '--lang') || a.language,
    segmentation: argValue(args, '--segmentation') ?? a.segmentation,
    postProcessing: argValue(args, '--post') ?? a.postProcessing,
    stablePartial: argValue(args, '--stable') !== undefined ? Number(argValue(args, '--stable')) : a.stablePartial,
    phraseWeight: argValue(args, '--weight') !== undefined ? Number(argValue(args, '--weight')) : a.phraseWeight,
    endpointId: argValue(args, '--endpoint') ?? a.endpointId,
    wordTimestamps: true,
  };

  // 热词：和现场完全一样（术语表 + 纠错表 + 讲道信息里的术语 + 经文短句）
  const glossary = Glossary.load(glossaryFiles(path.join(ROOT, 'data')));
  const infoFile = argValue(args, '--info');
  const info = infoFile ? fs.readFileSync(infoFile, 'utf8') : '';
  glossary.setExtraEntries(parseSermonTerms(info));
  // 讲章模式：讲章里引号中的经文/引文也按标点拆成短句当热词，再加上《书名》和引号里强调的词（和服务器一样）
  const manuscript = new Manuscript();
  if (msFile) manuscript.setText(fs.readFileSync(msFile, 'utf8'));
  const pm = new PassageMatcher();
  pm.setText(manuscript.active ? `${info}\n${manuscript.quoteText()}` : info);
  settings.phrases = args.includes('--no-phrases') || !a.phrases
    ? []
    : buildPhraseList({ glossary, clauses: pm.clauses(), extra: manuscript.active ? manuscript.keyTerms() : [], learned: require('../lib/learn').learnedPhrases(path.join(ROOT, 'data', 'learned-phrases.txt')), max: a.phraseMax });

  console.log(`读取音频：${audioFile}（从 ${fmtTime(fromSec)} 开始，${minutes} 分钟）…`);
  const { pcm, via } = await loadAudio(audioFile, { fromSec, seconds: minutes * 60, channel: argValue(args, '--channel') || 'mix' });
  const audioSec = pcm.length / SAMPLE_RATE;
  console.log(`音频：${fmtTime(audioSec)}（${via === 'wav' ? '直接读取 wav' : '用 ffmpeg 转换'}）`);
  console.log(`程序版本 ${require('../package.json').version}；术语表 ${glossary.baseEntries.length} 个词，纠错表 ${(glossary.corrections.length + (glossary.patterns || []).length)} 条`);
  console.log(`Azure：区域 ${a.region}，${settings.language}，热词 ${settings.phrases.length} 个${settings.phraseWeight ? `（权重 ${settings.phraseWeight}）` : ''}` +
    `${settings.segmentation ? `，断句 ${settings.segmentation}` : ''}${settings.postProcessing ? `，后处理 ${settings.postProcessing}` : ''}${settings.stablePartial ? `，稳定阈值 ${settings.stablePartial}` : ''}` +
    `，${speed === 1 ? '按真实速度（大约要 ' + Math.ceil(audioSec / 60) + ' 分钟）' : `${speed} 倍速（不测延迟）`}`);

  const issuer = inject.issuer || new AzureTokenIssuer(a);
  await issuer.getToken(); // key、区域不对的话现在就报错

  // 讲章模式 + 端到端测试：先把讲章预先翻好（和现场保存讲章以后一样，在开始讲道之前）
  let msData = null;
  if (live && manuscript.active) {
    let prepProvider = inject.prepProvider || null;
    if (!prepProvider && !inject.primary) {
      try {
        prepProvider = require('../translationProviders').createTranslationProvider(cfg.provider, { glossary });
      } catch {
        prepProvider = null;
      }
    }
    msData = await loadManuscript(msFile, { provider: prepProvider, sermonInfo: info });
    console.log(`讲章：${msData.stats.chars} 字，${msData.stats.sentences} 句，引号里的经文/引文 ${msData.stats.quotes} 段，预先翻好 ${msData.stats.translated} 句`);
  }
  // 端到端延迟测试：和现场一样的断句、纠错、翻译（真的调用翻译接口）
  // 中西文混合：送给 Azure 的同一份声音也留一份（和服务器收控制端的声音一样），翻译某一段时把那几秒切出来
  const audioTap = mixed !== 'off' ? new (require('../lib/audioTap').AudioTap)() : null;
  const TAP_STREAM = 1;
  const liveRun = live ? createLivePipeline({ cfg, glossary, info, inject, manuscript: msData, mixed, audioTap }) : null;
  const captions = [];
  if (liveRun) {
    console.log(`翻译：${liveRun.describe}`);
    if (mixed !== 'off' && !liveRun.pipeline.canHear()) console.warn(`  ⚠ 现在的翻译引擎不能听声音（要用 Gemini：.env 里 TRANSLATION_PROVIDER=gemini）。这次只能按文字翻译。`);
    liveRun.pipeline.on('caption', (item) => {
      captions.push({ ...item });
      const t = startWall ? ((item.shownAt - startWall) / 1000).toFixed(0).padStart(4) : '   ?';
      console.log(`  ${t}s  #${item.id} ${item.es}${item.fellBack ? `（${item.provider} 备用）` : ''}${item.clip ? `   [听了 ${(item.clip.ms / 1000).toFixed(1)} 秒声音${item.audioOnly ? '，没有识别出文字' : ''}]` : ''}`);
    });
    liveRun.pipeline.on('caption-skipped', (item) => {
      captions.push({ ...item });
      if (item.status === 'duplicate') console.log(`      #${item.id} 和上一条字幕重复，没有上大屏：${item.es}`);
      else console.warn(`  ⚠ #${item.id} 翻译失败：${item.error || item.status}`);
    });
  }

  const format = sdk.AudioStreamFormat.getWaveFormatPCM(SAMPLE_RATE, 16, 1);
  const push = sdk.AudioInputStream.createPushStream(format);
  const rows = [];
  const noMatches = [];
  let startWall = null;
  let lastT = 0;
  let lastFinal = '';
  let errors = 0;
  let ended = false;
  let listening = false;
  const lat = { partial: [], final: [] };

  const engine = new AzureAsrEngine({
    sdk,
    getToken: () => issuer.getToken(),
    getAudioConfig: async (s) => s.AudioConfig.fromStreamInput(push),
    settings,
    send: (m) => {
      const now = Date.now();
      let t;
      if (speed === 1 || m.audioEndMs == null) t = now;
      else t = startWall + m.audioEndMs + ASSUMED_LATENCY_MS;
      t = Math.max(t, lastT);
      lastT = t;
      if (speed === 1 && m.audioEndMs != null && startWall != null) (m.final ? lat.final : lat.partial).push(now - (startWall + m.audioEndMs));
      rows.push({ t, sessionId: 'azure', utteranceId: m.utteranceId, text: m.text, final: m.final, ...(m.reason ? { reason: m.reason } : {}), ...(m.audioEndMs != null ? { audioMs: m.audioEndMs, audioStartMs: m.audioStartMs } : {}), ...(m.words ? { words: m.words } : {}) });
      if (m.final) lastFinal = m.text;
      if (liveRun) {
        liveRun.pipeline.handleAsr({
          sessionId: 'azure', utteranceId: Number(m.utteranceId) || 0, text: m.text, final: Boolean(m.final),
          ...(m.audioEndMs != null ? { audioStartMs: m.audioStartMs, audioEndMs: m.audioEndMs, stream: audioTap ? TAP_STREAM : undefined } : {}),
        });
      }
    },
    // Azure 听到有人说话、但一个字都没认出来（多半说的不是中文）
    onUnrecognized: (m) => {
      const handled = liveRun && audioTap ? liveRun.pipeline.handleUnrecognized({ stream: TAP_STREAM, startMs: m.audioStartMs, endMs: m.audioEndMs }) : false;
      noMatches.push({ ...m, handled });
      console.log(`      （Azure 没认出文字的一段声音：${m.audioStartMs != null ? `${(m.audioStartMs / 1000).toFixed(1)}–${(m.audioEndMs / 1000).toFixed(1)} 秒` : '位置不详'}${m.why ? `，${m.why}` : ''}${handled ? '，已交给翻译引擎听' : ''}）`);
    },
    onStatus: (kind, detail) => {
      if (kind === 'listening') listening = true;
      else if (kind === 'ended') ended = true;
      else if (kind === 'error') {
        errors++;
        console.warn(`  ⚠ ${detail}`);
      }
    },
  });

  await engine.start();
  const waitStart = Date.now();
  while (!listening && errors < 3 && Date.now() - waitStart < 20000) await sleep(100);
  if (!listening) {
    await engine.stop();
    throw new Error('连不上 Azure 语音识别（看上面的错误信息）');
  }

  // 按设定的速度送声音
  startWall = Date.now();
  let nextReport = 30;
  for (let i = 0; i < pcm.length; i += CHUNK) {
    const due = startWall + ((i / SAMPLE_RATE) * 1000) / speed;
    const wait = due - Date.now();
    if (wait > 0) await sleep(wait);
    const part = pcm.subarray(i, Math.min(pcm.length, i + CHUNK));
    push.write(part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength));
    if (audioTap) audioTap.pushPcm(TAP_STREAM, i, Buffer.from(part.buffer, part.byteOffset, part.byteLength));
    const sec = i / SAMPLE_RATE;
    if (sec >= nextReport) {
      nextReport += 30;
      console.log(`  ${fmtTime(fromSec + sec)}  ${lastFinal.slice(0, 40)}`);
    }
    if (errors >= 6) break;
  }
  push.close();
  const endWait = Date.now();
  while (!ended && Date.now() - endWait < 60000) await sleep(200);
  await engine.stop();
  if (liveRun) {
    liveRun.pipeline.flush('end');
    const waitDone = Date.now();
    while (liveRun.pipeline.items.size && Date.now() - waitDone < 20000) await sleep(200);
    liveRun.stop();
  }

  // 保存识别记录
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = `${base}_asr.jsonl`;
  fs.writeFileSync(outFile, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

  // 和对照稿比较
  const refFile = argValue(args, '--ref') || path.join(outDir, `${name}_reference.txt`);
  const finals = rows.filter((r) => r.final);
  const hyp = stripPunct(finals.map((r) => r.text).join(''));
  const report = [];
  report.push(`# Azure 识别测试：${path.basename(audioFile)}`, '');
  report.push(`- 时间：${new Date().toLocaleString('zh-CN')}；识别了 ${fmtTime(fromSec)}–${fmtTime(fromSec + audioSec)}`);
  report.push(`- 程序版本：${require('../package.json').version}；术语表 ${glossary.baseEntries.length} 个词，纠错表 ${(glossary.corrections.length + (glossary.patterns || []).length)} 条`);
  report.push(`- 设置：区域 ${a.region}，${settings.language}${settings.endpointId ? '（自定义模型）' : ''}，热词 ${settings.phrases.length} 个${settings.phraseWeight ? `（权重 ${settings.phraseWeight}）` : ''}，断句 ${settings.segmentation || '默认'}，后处理 ${settings.postProcessing || '无'}，稳定阈值 ${settings.stablePartial || '无'}，${speed === 1 ? '真实速度' : `${speed} 倍速`}`);
  report.push(`- 结果：${finals.length} 句定稿，${rows.length - finals.length} 次中间结果，${engine.stats.restarts} 次重连，${errors} 次出错`);
  if (lat.partial.length) {
    report.push(`- 识别延迟（这段话说完 → 收到结果）：中间结果 中位 ${pct(lat.partial, 0.5)} 秒 / 九成以内 ${pct(lat.partial, 0.9)} 秒；定稿 中位 ${pct(lat.final, 0.5)} 秒 / 九成以内 ${pct(lat.final, 0.9)} 秒`);
  }
  const refLines = readReferenceLines(refFile);
  if (refLines) {
    // 对照稿里这段时间的内容（前后各多带一行，对齐时两头多出来的部分不算错）
    const inWin = refLines.filter((l) => l.sec >= fromSec - 20 && l.sec < fromSec + audioSec + 5);
    const ref = stripPunct(inWin.map((l) => l.text).join(''));
    const al = alignSemiGlobal(ref, hyp);
    report.push(`- **识别错字率：${(100 * al.dist / Math.max(1, al.refLen)).toFixed(1)}%**（对照稿 ${al.refLen} 字，错 ${al.dist} 处：错字、多字、漏字都算）`);
    const terms = termAccuracy(glossary, ref.slice(al.refStart, al.refEnd), hyp);
    if (terms.total) report.push(`- **圣经人名、书卷、术语认对：${terms.hit} / ${terms.total}**${terms.missed.length ? `（认错的：${terms.missed.slice(0, 12).join('、')}）` : ''}`);
    if (al.pairs) {
      report.push('', '## 最常见的识别错误（对照稿 → 识别结果）', '');
      for (const [k, n] of al.pairs.slice(0, 30)) report.push(`- ${k}${n > 1 ? `（${n} 次）` : ''}`);
    }
  } else {
    report.push(`- 没有找到对照稿（${path.relative(process.cwd(), refFile)}），所以没有算错字率`);
  }
  report.push('', '## 识别出来的文字（定稿）', '');
  for (const r of finals) report.push(`- ${r.audioMs != null ? `${fmtTime(fromSec + r.audioMs / 1000)}  ` : ''}${r.text}`);
  const reportFile = `${base}_report.md`;
  fs.writeFileSync(reportFile, `${report.join('\n')}\n`);

  console.log('');
  console.log(report.slice(2, 8).filter((l) => l.startsWith('-')).join('\n').replace(/\*\*/g, ''));
  console.log('');
  console.log(`识别记录：${path.relative(process.cwd(), outFile)}`);
  console.log(`测试报告：${path.relative(process.cwd(), reportFile)}`);
  let latencyFile = null;
  if (liveRun) {
    const analysis = analyzeLatency({ captions, asrRows: rows, audioStartWall: startWall });
    const md = formatLatencyReport(analysis, {
      title: `端到端延迟测试：${path.basename(audioFile)}`,
      note: `识别了 ${fmtTime(fromSec)}–${fmtTime(fromSec + audioSec)}；${liveRun.describe}；时间：${new Date().toLocaleString('zh-CN')}`,
    });
    latencyFile = `${base}_latency.md`;
    fs.writeFileSync(latencyFile, md);
    fs.writeFileSync(`${base}_captions.jsonl`, `${captions.map((c) => JSON.stringify(pickCaption(c))).join('\n')}\n`);
    console.log('');
    console.log(md.split('\n').filter((l) => l.startsWith('|')).slice(0, 8).join('\n'));
    console.log('');
    console.log(`延迟报告：${path.relative(process.cwd(), latencyFile)}（把它和 ${path.basename(outFile)}、${path.basename(base)}_captions.jsonl 一起发给我）`);
    let mixedFile = null;
    if (mixed !== 'off') {
      mixedFile = `${base}_mixed.md`;
      fs.writeFileSync(mixedFile, mixedReport({ audioFile, captions, noMatches, mixed, describe: liveRun.describe, stats: liveRun.pipeline.mixedStats, fromSec }));
      console.log(`中西文混合的结果：${path.relative(process.cwd(), mixedFile)}（每一条字幕：识别出来的文字 / 翻译引擎听到的原话 / 译文。也发给我）`);
    }
    return { outFile, reportFile, latencyFile, mixedFile, rows, report, captions, noMatches };
  }
  console.log('');
  console.log('下一步：用 Azure 的识别结果比较几种翻译：');
  console.log(`  node sim/compare.js ${path.relative(process.cwd(), outFile)}${infoFile ? ` --info ${infoFile}` : ''}`);
  return { outFile, reportFile, rows, report };
}

/** 中西文混合测试的结果：每一条字幕识别出来的是什么、翻译引擎听到的是什么、译文是什么 */
function mixedReport({ audioFile, captions, noMatches, mixed, describe, stats, fromSec }) {
  const lines = [`# 中西文混合测试：${path.basename(audioFile)}`, ''];
  lines.push(`- 时间：${new Date().toLocaleString('zh-CN')}；程序版本 ${require('../package.json').version}`);
  lines.push(`- 讲员的语言：${mixed === 'always' ? '每一句都听声音（always）' : '出现外文字母时才听声音（auto）'}；${describe}`);
  const heard = captions.filter((c) => c.clip);
  const lat = (list) => {
    const v = list.map((c) => c.latencyMs).filter((x) => typeof x === 'number').sort((a, b) => a - b);
    return v.length ? `${(v[Math.floor(v.length / 2)] / 1000).toFixed(2)} 秒` : '—';
  };
  lines.push(`- ${captions.length} 条字幕，其中 ${heard.length} 条带着声音翻译（一共 ${(stats.clipMs / 1000).toFixed(0)} 秒声音），${captions.filter((c) => c.audioOnly).length} 条是 Azure 没认出文字、直接听声音的`);
  lines.push(`- 翻译用时（中位）：带声音的 ${lat(heard)}，不带的 ${lat(captions.filter((c) => !c.clip))}`);
  lines.push(`- Azure 说"有人说话但没认出文字"：${noMatches.length} 次${noMatches.length ? `（${noMatches.filter((m) => m.handled).length} 次交给了翻译引擎听）` : ''}`);
  lines.push('', '## 每一条字幕', '');
  for (const c of captions) {
    const at = c.audio ? `${fmtTime(fromSec + c.audio.startMs / 1000)}  ` : '';
    lines.push(`### #${c.id}  ${at}${c.status === 'failed' ? `翻译失败：${c.error}` : c.status === 'duplicate' ? '（和上一条重复，没有上大屏）' : ''}`);
    lines.push(`- 识别：${c.zhRaw || '（没有识别出文字）'}`);
    if (c.clip) lines.push(`- 听到：${c.zh || '—'}   （听了 ${(c.clip.ms / 1000).toFixed(1)} 秒）`);
    else if (c.zh && c.zh !== c.zhRaw) lines.push(`- 纠正：${c.zh}`);
    lines.push(`- 字幕：${c.es || '—'}${c.fellBack ? `   （${c.provider} 备用）` : ''}`, '');
  }
  return `${lines.join('\n')}\n`;
}

// ---------- 端到端延迟测试：和服务器一样的流水线 ----------

function createLivePipeline({ cfg, glossary, info, inject = {}, manuscript = null, mixed = 'off', audioTap = null }) {
  /* eslint-disable global-require */
  const { realClock } = require('../lib/clock');
  const { Pipeline } = require('../lib/pipeline');
  const { Translator } = require('../lib/translator');
  const { definedOnly } = require('../lib/config');
  let primary = inject.primary;
  let fallback = inject.fallback || null;
  if (!primary) {
    const { createTranslationProvider } = require('../translationProviders');
    primary = createTranslationProvider(cfg.provider, { glossary, clock: realClock });
    if (cfg.fallback && cfg.fallback !== 'none') {
      try {
        fallback = createTranslationProvider(cfg.fallback, { glossary, clock: realClock });
      } catch (e) {
        console.warn(`[备用翻译引擎] ${cfg.fallback} 初始化失败：${e.message}`);
      }
    }
  }
  const translator = new Translator({
    primary,
    fallback,
    clock: realClock,
    timeoutMs: cfg.timeoutMs,
    fallbackTimeoutMs: cfg.fallbackTimeoutMs,
    hedgeAfterMs: cfg.hedgeAfterMs,
    audioExtraMs: cfg.mixed.audioExtraMs,
    sourceLang: cfg.sourceLang,
    targetLang: cfg.targetLang,
  });
  let punctuator = inject.punctuator === undefined ? null : inject.punctuator;
  if (inject.punctuator === undefined && cfg.punctuation) {
    const { createPunctuator } = require('../lib/punctuator');
    punctuator = createPunctuator({ modelDir: cfg.punctModelDir, log: { log() {}, warn: console.warn } });
  }
  const pipeline = new Pipeline({
    clock: realClock,
    glossary,
    translator,
    segmenterConfig: definedOnly(cfg.segmenter),
    minGapMs: cfg.minGapMs,
    catchUpGapMs: cfg.catchUpGapMs,
    speculate: cfg.speculate,
    sermonInfo: info,
    manuscript: manuscript ? manuscript.text : '',
    manuscriptTranslations: manuscript ? manuscript.translations : null,
    manuscriptSolo: manuscript ? manuscript.solo : null,
    punctuate: punctuator ? (text) => punctuator.marks(text) : null,
    bible: cfg.bible ? require('../lib/bible').loadBible({ dataDir: cfg.dataDir, sync: true, log: { log() {}, warn: console.warn } }) : null,
    mixed,
    audioTap,
    mixedConfig: definedOnly(cfg.mixed.clip),
  });
  pipeline.setAsrEngine('azure', cfg.segmenterProfiles);
  const tick = setInterval(() => pipeline.tick(), 150);
  const describe = `${mixed !== 'off' ? `中西文混合（${mixed}）· ` : ''}${primary.name || cfg.provider}${fallback ? `（备用 ${fallback.name || cfg.fallback}，${cfg.hedgeAfterMs} 毫秒没回来就同时请求备用）` : ''}，标点模型${punctuator ? '已启用' : '未启用'}，提前翻译${cfg.speculate ? '开' : '关'}${manuscript ? '，讲章模式' : ''}`;
  return { pipeline, describe, stop: () => clearInterval(tick) };
}

function pickCaption(c) {
  const keys = ['id', 'zhRaw', 'zhFixed', 'zh', 'es', 'bible', 'reason', 'provider', 'fellBack', 'primaryError', 'latencyMs', 'tier', 'committedAt', 'requestedAt', 'translatedAt', 'shownAt', 'speculative', 'status', 'error', 'pieces', 'manuscript', 'audio', 'clip', 'audioOnly'];
  const o = {};
  for (const k of keys) if (c[k] !== undefined) o[k] = c[k];
  return o;
}

// ---------- 对照稿、对齐、统计 ----------

function readReferenceLines(file) {
  if (!file || !fs.existsSync(file)) return null;
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^(\d+):(\d+)\s+(.+)$/.exec(line);
    if (m) out.push({ sec: Number(m[1]) * 60 + Number(m[2]), text: m[3] });
  }
  return out.length ? out : null;
}

/**
 * 对照稿（ref，可以比识别的范围长一点）和识别结果（hyp）逐字对齐：对照稿两头多出来的部分不算错。
 * 返回编辑距离、对上的对照稿范围，以及（不太长时）最常见的错法。
 */
function alignSemiGlobal(ref, hyp) {
  const n = ref.length;
  const m = hyp.length;
  const full = n * m <= 16e6;
  const D = full ? Array.from({ length: n + 1 }, () => new Uint16Array(m + 1)) : null;
  let prev = new Uint32Array(m + 1);
  let cur = new Uint32Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  if (full) D[0].set(prev);
  let best = prev[m];
  let bestI = 0;
  for (let i = 1; i <= n; i++) {
    cur[0] = 0; // 对照稿前面多出来的部分不算
    const ci = ref.charCodeAt(i - 1);
    for (let j = 1; j <= m; j++) {
      let v = prev[j - 1] + (ci === hyp.charCodeAt(j - 1) ? 0 : 1);
      if (prev[j] + 1 < v) v = prev[j] + 1;
      if (cur[j - 1] + 1 < v) v = cur[j - 1] + 1;
      cur[j] = v;
    }
    if (full) D[i].set(cur);
    if (cur[m] <= best) {
      best = cur[m];
      bestI = i;
    }
    [prev, cur] = [cur, prev];
  }
  const result = { dist: best, refEnd: bestI, refStart: 0, refLen: bestI, pairs: null };
  if (!full) return result;
  // 回溯：找出对上的起点和错误片段
  const ops = [];
  let i = bestI;
  let j = m;
  while (j > 0) {
    if (i > 0 && D[i][j] === D[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) {
      ops.push([ref[i - 1], hyp[j - 1]]);
      i--;
      j--;
    } else if (i > 0 && D[i][j] === D[i - 1][j] + 1) {
      ops.push([ref[i - 1], '']);
      i--;
    } else {
      ops.push(['', hyp[j - 1]]);
      j--;
    }
  }
  ops.reverse();
  result.refStart = i;
  result.refLen = bestI - i;
  const freq = new Map();
  for (let k = 0; k < ops.length; ) {
    if (ops[k][0] === ops[k][1]) {
      k++;
      continue;
    }
    const s = k;
    while (k < ops.length && ops[k][0] !== ops[k][1]) k++;
    const l = Math.max(0, s - 1);
    const r = Math.min(ops.length, k + 1);
    const key = `${ops.slice(l, r).map((o) => o[0]).join('')} → ${ops.slice(l, r).map((o) => o[1]).join('')}`;
    freq.set(key, (freq.get(key) || 0) + 1);
  }
  result.pairs = [...freq.entries()].sort((x, y) => y[1] - x[1]);
  return result;
}

/** 术语表里的人名、书卷、地名、神学用语：对照稿里出现几次，识别结果里认对几次 */
function termAccuracy(glossary, ref, hyp) {
  let total = 0;
  let hit = 0;
  const missed = [];
  const terms = [...glossary.entries, ...(glossary.extraEntries || [])].map((e) => e.zh).filter((z) => z && z.length >= 2);
  const count = (s, t) => {
    let c = 0;
    for (let k = s.indexOf(t); k >= 0; k = s.indexOf(t, k + t.length)) c++;
    return c;
  };
  for (const t of [...new Set(terms)]) {
    const r = count(ref, t);
    if (!r) continue;
    // 长词里包含的短词（"以弗所书"里的"以弗所"）不重复算
    if (terms.some((o) => o !== t && o.includes(t) && count(ref, o) >= r)) continue;
    const h = Math.min(r, count(hyp, t));
    total += r;
    hit += h;
    if (h < r) missed.push(t);
  }
  return { total, hit, missed };
}

function pct(arr, p) {
  if (!arr.length) return '-';
  const s = arr.slice().sort((x, y) => x - y);
  return (s[Math.min(s.length - 1, Math.floor(p * s.length))] / 1000).toFixed(2);
}

function fmtTime(sec) {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (require.main === module) {
  main().catch((e) => {
    console.error(`\n出错了：${e.message || e}`);
    process.exit(1);
  });
}

module.exports = { main, alignSemiGlobal, termAccuracy, readReferenceLines };
