/**
 * 按大屏的真实节奏（public/display-timing.js，和 display.html 用的是同一份）模拟每条字幕：
 *   什么时候第一个词出现、什么时候整段出齐、什么时候滚出可视区域或者因为讲员停下来而淡出。
 * 用来算"显示时间够不够读"和"逐词显示多花的时间"。
 *
 * captions：按到达大屏的顺序排好的 [{ shownAt, es }]，会在每一条上写入
 *   revealStartAt（第一个词出现）、revealEndAt（最后一个词出现）、
 *   hiddenAt（第一行滚出去或淡出）、visibleMs（第一行显示了多久）、
 *   readable：从第一个词出现开始按每秒 15 个字母读，每一行在读完之前都没有被滚出去或淡出
 * layout：参考的窗口大小——默认是投影上的长条小窗：3 行、每行大约 60 个字母（按词换行）
 */
const { wordDelayMs, lineDwellMs, holdBudgetMs, idleDelayMs, splitWords } = require('../public/display-timing');
const { readingTimeMs } = require('../lib/textUtils');

function simulateRollUp(captions, { lines = 3, charsPerLine = 60, speed = 1 } = {}) {
  const items = captions.map((c) => ({ c, words: splitWords(c.es), next: 0, chars: 0, lineEnds: [] }));
  const queue = [];
  const allLines = []; // 每一行开始显示的时刻：{ t, screen }
  const screens = [{ fadedAt: Infinity }]; // 每次淡出清屏后算新的一屏
  let screen = 0;
  let lineStarts = []; // 当前这一屏最近各行：{ t, cum }
  let lineUsed = null; // 当前这一行已经用了几个字母（null = 这一屏还没有字）
  let cum = 0;
  let now = 0;
  let revealDue = null;
  let holding = false;
  let holdStartedAt = 0;
  let heldMs = 0; // 从上次全部显示完算起，为了让上一行读完已经等了多久（和 display.html 一样）
  let fadeDue = null;
  let ai = 0;

  const backlog = () => {
    let n = 0;
    for (const it of queue) for (let i = it.next; i < it.words.length; i++) n += it.words[i].length + 1;
    return n;
  };
  // 正在显示的这一段已经比服务器发来的时间晚了多久（和 display.html 的 lagMs 一样）
  const lag = () => (queue.length ? now - queue[0].c.shownAt : 0);
  const holdForNewLine = () => {
    const L = lineStarts.length;
    if (L < lines) return 0;
    const top = lineStarts[L - lines];
    const after = lineStarts[L - lines + 1];
    const want = top.t + lineDwellMs((after ? after.cum : cum) - top.cum, backlog()) - now;
    return Math.min(want, holdBudgetMs(heldMs));
  };
  const revealOne = () => {
    if (holding) heldMs += now - holdStartedAt;
    holding = false;
    const it = queue[0];
    const w = it.words[it.next];
    const width = lineUsed === null ? w.length : lineUsed + 1 + w.length;
    if (lineUsed === null || width > charsPerLine) {
      const wait = holdForNewLine();
      if (wait > 20) {
        holding = true;
        holdStartedAt = now;
        revealDue = now + wait;
        return;
      }
      lineStarts.push({ t: now, cum });
      allLines.push({ t: now, screen });
      lineUsed = w.length;
    } else {
      lineUsed = width;
    }
    if (it.next === 0) {
      it.c.revealStartAt = now;
      it.c.firstLine = allLines.length - 1;
    }
    it.next++;
    cum += w.length + 1;
    it.chars += (it.next > 1 ? 1 : 0) + w.length;
    const line = allLines.length - 1;
    const lastEnd = it.lineEnds[it.lineEnds.length - 1];
    if (lastEnd && lastEnd.line === line) lastEnd.chars = it.chars;
    else it.lineEnds.push({ line, chars: it.chars });
    if (it.next >= it.words.length) {
      it.c.revealEndAt = now;
      queue.shift();
    }
    if (queue.length) {
      revealDue = now + wordDelayMs(w.length, backlog(), speed, lag());
    } else {
      revealDue = null;
      heldMs = 0;
      fadeDue = now + idleDelayMs(it.c.es);
    }
  };

  for (;;) {
    const arrival = ai < items.length ? items[ai].c.shownAt : Infinity;
    const reveal = revealDue === null ? Infinity : revealDue;
    const fade = fadeDue === null ? Infinity : fadeDue;
    now = Math.min(arrival, reveal, fade);
    if (now === Infinity) break;
    if (fade === now && fade < arrival) {
      // 讲员停下来太久：字幕淡出，清屏，下一段从新的一屏开始
      fadeDue = null;
      screens[screen].fadedAt = now;
      screens.push({ fadedAt: Infinity });
      screen++;
      lineStarts = [];
      lineUsed = null;
      continue;
    }
    if (reveal === now && reveal <= arrival) {
      revealDue = null;
      revealOne();
      continue;
    }
    const it = items[ai++];
    fadeDue = null;
    if (!it.words.length) {
      it.c.revealStartAt = it.c.revealEndAt = now;
      continue;
    }
    queue.push(it);
    if (revealDue === null || holding) {
      revealDue = null;
      revealOne();
    }
  }

  for (const it of items) {
    const c = it.c;
    if (c.firstLine === undefined) {
      c.hiddenAt = c.revealStartAt;
      c.visibleMs = 0;
      c.readable = true;
      continue;
    }
    // 第 k 行在"后面又开始了 lines 行"的时候滚出去（或者这一屏淡出的时候）
    const goneAt = (line) => {
      const out = allLines[line + lines];
      const scr = allLines[line].screen;
      return Math.min(out && out.screen === scr ? out.t : Infinity, screens[scr].fadedAt);
    };
    c.hiddenAt = goneAt(c.firstLine);
    c.visibleMs = c.hiddenAt - c.revealStartAt;
    c.readable = it.lineEnds.every((e) => goneAt(e.line) - c.revealStartAt >= readingTimeMs('x'.repeat(e.chars)));
  }
  return { lines: allLines.length };
}

module.exports = { simulateRollUp };
