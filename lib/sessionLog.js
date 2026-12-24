/**
 * 每次启动服务器，在 logs/ 里生成一组记录文件（文件名带日期时间）：
 *   *_transcript.txt  人看的：每条字幕的中文（识别原文 + 纠错后）和译文。讲道后翻一遍，
 *                     把识别错的词补进 data/corrections.txt，下次就会自动纠正
 *   *_segments.jsonl  程序看的：每条字幕的详细数据（延迟、用了哪个翻译引擎、断句原因等）
 *   *_asr.jsonl       控制端发来的原始识别结果；可以用 npm run replay 在电脑上"重放"整场讲道，
 *                     调整断句参数后看效果，不需要讲员再讲一遍
 *   *_display.jsonl   （4.8）每个大屏 / 字幕浮窗收到每条字幕、逐词出齐的时候，比服务器发出晚了多久
 *                     （网络卡顿时字幕会憋一阵再一起涌出来，node sim/latency.js 会把它算出来）
 *   *_audio.jsonl     （4.9，用 Azure 识别时才有）"讲员的语言"改成了什么、控制端开始发哪一路声音、
 *                     Azure 说"有人说话但一个字都没认出来"的每一次（在声音的第几毫秒、有没有交给翻译引擎听）
 *
 * 文件到真的有东西要写时才建（4.14）：只是开了一下服务器、没有讲道，不会留下一堆空文件。
 * 写不进去（磁盘满了、文件夹被删了）：字幕照常，过 30 秒再试。
 */

const fs = require('fs');
const path = require('path');

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function clockTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const RETRY_MS = 30000;

class SessionLog {
  constructor({ dir, logAsr = true }) {
    this.enabled = true;
    this.dir = dir;
    this.logAsr = logAsr;
    this.open = {}; // 正在写的文件：名字 → 写入流
    this.failedAt = {}; // 写不进去的：名字 → 什么时候
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
      this.enabled = false;
      console.warn(`[日志] 无法创建日志文件夹 ${dir}: ${e.message}`);
      return;
    }
    const base = path.join(dir, stamp());
    this.paths = {
      transcript: `${base}_transcript.txt`,
      segments: `${base}_segments.jsonl`,
      asr: `${base}_asr.jsonl`,
      display: `${base}_display.jsonl`,
      audio: `${base}_audio.jsonl`,
    };
  }

  /** 某一个记录文件的写入流（第一次用到时才建）；刚刚写失败过的先歇一会儿，返回 null */
  stream(name) {
    if (!this.enabled) return null;
    const cur = this.open[name];
    if (cur && !cur.destroyed) return cur;
    if (Date.now() - (this.failedAt[name] || 0) < RETRY_MS) return null;
    try {
      fs.mkdirSync(this.dir, { recursive: true }); // 讲道当中文件夹被删掉、改名了：重新建
    } catch {
      /* 建不了的话下面写的时候会报错 */
    }
    const s = fs.createWriteStream(this.paths[name], { flags: 'a' });
    s.on('error', (e) => {
      if (!this.failedAt[name]) console.warn(`[日志] ${path.basename(this.paths[name])} 写不进去（字幕照常）: ${e.message}`);
      this.failedAt[name] = Date.now();
      if (this.open[name] === s) delete this.open[name];
    });
    this.open[name] = s;
    return s;
  }

  write(name, text) {
    const s = this.stream(name);
    if (s) s.write(text);
  }

  get transcript() {
    return this.stream('transcript');
  }

  get segments() {
    return this.stream('segments');
  }

  /** 大屏回报：{ id, stage: 'recv' | 'shown', ms, display, overlay }（第一次有大屏回报时才建这个文件） */
  display(rec, t = Date.now()) {
    this.write('display', `${JSON.stringify({ t, ...rec })}\n`);
  }

  /** 中西文混合讲道的事件（第一次有的时候才建这个文件） */
  audio(rec, t = Date.now()) {
    this.write('audio', `${JSON.stringify({ t, ...rec })}\n`);
  }

  asr(msg, t = Date.now()) {
    if (this.logAsr) this.write('asr', `${JSON.stringify({ t, ...msg })}\n`);
  }

  caption(item) {
    if (!this.enabled) return;
    const rec = {
      t: item.shownAt,
      id: item.id,
      zhRaw: item.zhRaw,
      zhFixed: item.zhFixed, // 程序纠错后、交给翻译引擎的中文（和 zh 比较，就知道翻译引擎又改了哪些字：npm run learn 用）
      zh: item.zh,
      es: item.es,
      bible: item.bible ? item.bible.zh : undefined,
      reason: item.reason,
      corrections: item.corrections,
      provider: item.provider,
      fellBack: item.fellBack,
      translateMs: item.latencyMs,
      tier: item.tier || undefined, // Gemini 这一次用的是 priority 还是 standard（设置了 GEMINI_SERVICE_TIER 时）
      waitMs: item.shownAt - item.committedAt,
      // 延迟分析用（node sim/latency.js）：什么时候切下来、什么时候发出翻译请求、什么时候翻译好
      committedAt: item.committedAt,
      requestedAt: item.requestedAt,
      translatedAt: item.translatedAt,
      spec: item.speculative || undefined,
      primaryError: item.primaryError || undefined,
      pieces: item.pieces,
      // 讲章模式：讲到讲章第几句、讲员是不是正照着讲章讲
      ms: item.manuscript ? { s: item.manuscript.sentence, f: item.manuscript.following ? 1 : 0 } : undefined,
      // 这一段文字对应声音的第几毫秒到第几毫秒（Azure 给了时间才有）；clip = 交给翻译引擎听的那一截（中西文混合时）
      audio: item.audio ? [item.audio.startMs, item.audio.endMs] : undefined,
      clip: item.clip ? [item.clip.startMs, item.clip.endMs] : undefined,
      audioOnly: item.audioOnly || undefined,
      // 4.12：翻译这一段时提醒过翻译引擎"可能听错了"的词（见 mishearing.js）
      doubts: item.doubts && item.doubts.length ? item.doubts.map((d) => `${d.from}→${d.to.join('/')}`) : undefined,
      // 4.11.1：识别结果晚到了多久（控制端和服务器断开过、重连后补发的整句才有）
      asrLagMs: item.asrLagMs || undefined,
    };
    this.write('segments', `${JSON.stringify(rec)}\n`);
    const fixes = (item.corrections || []).map((c) => `${c.from}→${c.to}`).join('，');
    const lines = [`[${clockTime(item.shownAt)}] #${item.id}`];
    lines.push(`  识别：${item.zhRaw || (item.audioOnly ? '（没有识别出文字，翻译引擎直接听的声音）' : '')}`);
    // 翻译引擎听了这一段的声音：它写下的是讲员的原话（中文 + 西语）
    if (item.clip && item.zh && item.zh !== item.zhRaw) lines.push(`  听到：${item.zh}${fixes ? `   （${fixes}）` : ''}`);
    else if (item.zh !== item.zhRaw) lines.push(`  纠正：${item.zh}${fixes ? `   （${fixes}）` : ''}`);
    if (item.doubts && item.doubts.length) lines.push(`  提醒过翻译引擎：${item.doubts.map((d) => `"${d.from}"可能是"${d.to.join('/')}"`).join('，')}`);
    lines.push(`  译文：${item.es}${item.fellBack ? `   （${item.provider} 备用）` : item.provider === 'manuscript' ? '   （讲章预译）' : ''}`);
    this.write('transcript', `${lines.join('\n')}\n\n`);
  }

  skipped(item) {
    if (!this.enabled) return;
    this.write('segments', `${JSON.stringify({ t: Date.now(), id: item.id, zhRaw: item.zhRaw, zh: item.zh, status: item.status, error: item.error })}\n`);
    if (item.status === 'failed') {
      this.write('transcript', `[${clockTime(Date.now())}] #${item.id}\n  识别：${item.zhRaw}\n  ⚠ 翻译失败，没有上大屏：${item.error}\n\n`);
    }
  }

  note(text) {
    this.write('transcript', `[${clockTime(Date.now())}] —— ${text} ——\n\n`);
  }

  /** 要退出了：把还在后台写的都写完（最多等 ms 毫秒） */
  close(ms = 800) {
    const all = Object.values(this.open).filter((s) => !s.destroyed);
    this.enabled = false;
    return Promise.race([
      Promise.all(all.map((s) => new Promise((r) => s.end(r).once('error', r)))),
      new Promise((r) => setTimeout(r, ms)),
    ]);
  }
}

module.exports = { SessionLog };
