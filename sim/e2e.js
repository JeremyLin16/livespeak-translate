#!/usr/bin/env node
/**
 * 端到端测试（开发用，可选）：
 *   启动服务器（模拟翻译）→ 用无头 Chrome 打开真正的 capture.html 和 display.html →
 *   capture 页里用"假的语音识别"按场景回放 Chrome 的识别事件 → 检查大屏：
 *     · 每条字幕出现后从不被改写，顺序和服务器发出的一致
 *     · 最新显示出来的字一直在可视区域里，文字不会超出窗口
 *     · 中途重启服务器后，控制端和大屏都能自动重连、字幕继续
 *   并按长条窗口尺寸截图（保存在 sim/output/）。
 *   加 --pip 再测一次"小窗"（Chrome 的文档画中画，需要有图形界面：Linux 上用 xvfb-run）。
 *
 * 需要 playwright：  npm i -D playwright  &&  npx playwright install chromium
 * 运行：            node sim/e2e.js [场景id，默认 fast] [--no-restart] [--pip]
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.error('需要先安装 playwright：npm i -D playwright && npx playwright install chromium');
  process.exit(1);
}
const { SCENARIOS } = require('./scenarios');
const { generateAsrEvents } = require('./asrModel');

const ROOT = path.join(__dirname, '..');
const { makeTempDataDir } = require('./tempData');
const DATA_DIR = makeTempDataDir(); // 测试时服务器写的东西不进 data/
const OUT = path.join(__dirname, 'output');
const PORT = Number(process.env.E2E_PORT || 3199);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let scenarioIdForServer = '';
function startServer(logDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, TRANSLATION_PROVIDER: 'mock', TRANSLATION_FALLBACK: 'none', MOCK_LATENCY_MS: '350', PORT: String(PORT), LOG_DIR: logDir, DATA_DIR, MOCK_SCENARIO: scenarioIdForServer },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const onData = (d) => {
      out += d.toString();
      if (out.includes('讲道实时翻译已启动')) resolve(child);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (d) => process.stderr.write(d));
    child.on('exit', (code) => {
      if (!out.includes('讲道实时翻译已启动')) reject(new Error(`服务器启动失败 (${code}): ${out}`));
    });
  });
}

/** 注入到 capture 页面：用假的 SpeechRecognition 按时间回放场景里的识别事件 */
function fakeRecognitionScript({ events }) {
  const t0 = events.length ? events[0].t : 0;
  let active = null;
  let started = false;
  const buffer = [];
  const toEvent = (e) => {
    const results = e.results.map((r) => {
      const o = { isFinal: r.isFinal, length: 1 };
      o[0] = { transcript: r.transcript, confidence: 0.9 };
      o.item = (i) => o[i];
      return o;
    });
    results.item = (i) => results[i];
    return { resultIndex: e.resultIndex, results };
  };
  const deliver = (e) => {
    if (e.type === 'result') {
      if (active && active.running && active.onresult) active.onresult(toEvent(e));
      else buffer.push(e);
    } else if (e.type === 'end' && active && active.running) {
      const inst = active;
      inst.running = false;
      setTimeout(() => inst.onend && inst.onend(), 0);
    }
  };
  class FakeSpeechRecognition {
    constructor() {
      this.running = false;
    }
    start() {
      if (this.running) throw new DOMException('already started', 'InvalidStateError');
      this.running = true;
      active = this;
      setTimeout(() => {
        if (this.onstart) this.onstart();
        if (this.onaudiostart) this.onaudiostart();
        while (buffer.length && this.running) {
          const e = buffer.shift();
          if (this.onresult) this.onresult(toEvent(e));
        }
      }, 20);
      if (!started) {
        started = true;
        window.__fakeStartedAt = Date.now();
        for (const e of events) if (e.type !== 'start') setTimeout(() => deliver(e), e.t - t0);
      }
    }
    stop() {
      if (!this.running) return;
      this.running = false;
      setTimeout(() => this.onend && this.onend(), 30);
    }
    abort() {
      this.stop();
    }
  }
  window.SpeechRecognition = FakeSpeechRecognition;
  window.webkitSpeechRecognition = FakeSpeechRecognition;
}

async function main() {
  const args = process.argv.slice(2);
  const scenarioId = args.find((a) => !a.startsWith('--')) || 'fast';
  const doRestart = !args.includes('--no-restart');
  const sc = SCENARIOS.find((s) => s.id === scenarioId);
  if (!sc) throw new Error(`没有这个场景: ${scenarioId}`);
  scenarioIdForServer = scenarioId;
  fs.mkdirSync(OUT, { recursive: true });
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-logs-'));

  const gen = generateAsrEvents(sc);
  const events = gen.events.map((e) => ({
    t: e.t,
    type: e.type,
    resultIndex: e.resultIndex,
    results: e.results ? e.results.map((r) => ({ isFinal: r.isFinal, transcript: r[0].transcript })) : null,
  }));
  const durationMs = events[events.length - 1].t - events[0].t;

  let server = await startServer(logDir);
  const browser = await chromium.launch();

  const display = await (await browser.newContext({ viewport: { width: 1920, height: 260 } })).newPage();
  await display.goto(`http://localhost:${PORT}/display.html`);
  await display.evaluate(() => {
    // 记录大屏上每一段字幕（出现的顺序）、有没有被改写、最新的字是不是一直看得见
    window.__segs = [];
    window.__rewrites = [];
    window.__overflow = [];
    const { viewportEl, flowEl } = window.__display.elements;
    const counted = new WeakSet(); // 新起一行（段落）时，同一段字幕会出现在两条变动记录里
    new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'characterData' || (r.target.closest && r.target.closest('.seg'))) {
          window.__rewrites.push({ t: Date.now(), type: r.type });
          continue;
        }
        for (const n of r.addedNodes) {
          const segs = n.classList && n.classList.contains('seg') ? [n] : n.querySelectorAll ? [...n.querySelectorAll('.seg')] : [];
          for (const seg of segs) {
            if (counted.has(seg)) continue;
            counted.add(seg);
            window.__segs.push({ t: Date.now(), text: seg.dataset.text });
          }
        }
      }
    }).observe(flowEl, { childList: true, characterData: true, subtree: true });
    setInterval(() => {
      const roll = flowEl.parentElement;
      if (roll.getAnimations().length) return; // 正在往上滚的那一下不算
      const vp = viewportEl.getBoundingClientRect();
      const on = flowEl.querySelectorAll('.w.on');
      const last = on[on.length - 1];
      if (last) {
        const rs = last.getClientRects();
        const r = rs[rs.length - 1];
        if (r.top < vp.top - 1 || r.bottom > vp.bottom + 1) window.__overflow.push({ word: last.textContent, top: r.top - vp.top, bottom: r.bottom - vp.top, vp: vp.height });
      }
      if (flowEl.scrollWidth > viewportEl.clientWidth + 1) window.__overflow.push({ horizontal: flowEl.scrollWidth, box: viewportEl.clientWidth });
    }, 250);
  });

  const capture = await (await browser.newContext({ viewport: { width: 900, height: 1400 } })).newPage();
  await capture.addInitScript(fakeRecognitionScript, { events });
  await capture.goto(`http://localhost:${PORT}/capture.html`);
  await sleep(500);
  await capture.click('#toggleBtn');
  const startedAt = Date.now();
  console.log(`场景「${sc.name}」回放 ${(durationMs / 1000).toFixed(0)} 秒…`);

  let shot = 0;
  const shots = [];
  const restartAt = doRestart ? Math.round(durationMs * 0.45) : Infinity;
  let restarted = false;
  let badgeDuringOutage = null;
  while (Date.now() - startedAt < durationMs + 9000) {
    await sleep(1000);
    const elapsed = Date.now() - startedAt;
    if (!restarted && elapsed > restartAt) {
      restarted = true;
      console.log(`  ${(elapsed / 1000).toFixed(0)}s  重启服务器（模拟服务器那台电脑出问题）…`);
      server.kill();
      await sleep(1500);
      badgeDuringOutage = await display.evaluate(() => document.getElementById('badge').className);
      server = await startServer(logDir);
      console.log(`  ${((Date.now() - startedAt) / 1000).toFixed(0)}s  服务器已重新启动`);
    }
    if (elapsed > 6000 && shot < 6 && elapsed > 6000 + shot * ((durationMs - 4000) / 6)) {
      const file = path.join(OUT, `e2e-${scenarioId}-${shot + 1}.png`);
      await display.screenshot({ path: file });
      const st = await display.evaluate(() => {
        const newest = document.querySelector('.seg.new');
        return { text: newest ? newest.dataset.text.slice(0, 50) : '', empty: !document.querySelector('.seg') };
      });
      console.log(`  ${(elapsed / 1000).toFixed(0)}s  截图 ${shot + 1}：${st.empty ? '（屏幕是空的）' : `最新一段：${st.text}`}`);
      shots.push(file);
      shot++;
    }
  }

  const shownSegs = await display.evaluate(() => window.__segs);
  const rewriteEvents = await display.evaluate(() => window.__rewrites);
  const overflow = await display.evaluate(() => window.__overflow);
  const badgeAfter = await display.evaluate(() => document.getElementById('badge').className);
  const captureEntries = await capture.evaluate(() => document.querySelectorAll('.entry.shown').length);
  await capture.screenshot({ path: path.join(OUT, `e2e-${scenarioId}-capture.png`), fullPage: false });

  // 不同尺寸的窗口：前面已经有一段字幕，又来一段很长的。窗口只放得下两三行时，长字幕的开头会先滚出去——
  // 检查每个词都显示出来过、滚出去之前至少停留了 1.5 秒（够读完那一行），最后一个词看得见，文字没有超出窗口
  // （最后一个是手机竖着拿：字大一点，从上到下十几行都用上）
  const sizes = [[1920, 200], [1280, 180], [1024, 300], [1920, 400], [640, 160], [390, 760]];
  const sample = 'Los trabajadores de mi padre comen de sobra, ¡y yo aquí muriéndome de hambre! Voy a volver a casa y le pediré perdón.';
  const sizeResults = [];
  for (const [w, h] of sizes) {
    await display.setViewportSize({ width: w, height: h });
    await sleep(300);
    const r = await display.evaluate(
      (text) =>
        new Promise((res) => {
          const D = window.__display;
          const { viewportEl, flowEl } = D.elements;
          D.wipe();
          D.addCaption('Un hombre tenía dos hijos, y un día el pequeño le dijo a su padre:', { instant: true });
          D.addCaption(text);
          const words = [...flowEl.querySelectorAll('.seg.new .w')];
          const seen = words.map(() => ({ first: null, last: null }));
          const t0 = performance.now();
          let hOverflow = false;
          const iv = setInterval(() => {
            const roll = flowEl.parentElement;
            if (roll.getAnimations().length) return;
            const vp = viewportEl.getBoundingClientRect();
            const now = performance.now() - t0;
            words.forEach((el, i) => {
              if (!el.classList.contains('on')) return;
              const r = el.getBoundingClientRect();
              if (r.top >= vp.top - 1 && r.bottom <= vp.bottom + 1) {
                if (seen[i].first === null) seen[i].first = now;
                seen[i].last = now;
              }
            });
            if (flowEl.scrollWidth > viewportEl.clientWidth + 1) hOverflow = true;
          }, 50);
          setTimeout(() => {
            clearInterval(iv);
            const end = performance.now() - t0;
            const st = D.state();
            const never = seen.filter((x) => x.first === null).length;
            const gone = seen.filter((x) => x.first !== null && x.last < end - 200);
            const minStay = gone.length ? Math.min(...gone.map((x) => x.last - x.first)) : null;
            const lastWord = words[words.length - 1].getBoundingClientRect();
            const vp = viewportEl.getBoundingClientRect();
            res({
              font: `${Math.round(st.fs)}px`,
              lines: st.lines,
              never,
              minStay: minStay === null ? null : Math.round(minStay),
              lastVisible: lastWord.top >= vp.top - 1 && lastWord.bottom <= vp.bottom + 1,
              hOverflow,
            });
          }, 7000);
        }),
      sample,
    );
    // 每 50 毫秒看一次：量出来的停留时间有一次的误差（4.11.1：1920×400 这一种按设计正好停留 1.5 秒左右，量出来 1498～1500 毫秒，以前偶尔会误报）
    r.ok = r.never === 0 && r.lastVisible && !r.hOverflow && (r.minStay === null || r.minStay >= 1450) && (w > 400 || r.lines >= 12);
    sizeResults.push({ size: `${w}×${h}`, ...r });
    await display.screenshot({ path: path.join(OUT, `e2e-size-${w}x${h}.png`) });
  }

  // 4.9：字幕的样子（工具栏的「样式」）——大屏网页和字幕浮窗各测一遍
  const styleResult = await testStyle(browser);
  // 4.13：首页；控制端选今天的经文
  const pagesResult = await testPages(browser);

  await browser.close();
  server.kill();
  await sleep(500);

  let pipResult = null;
  if (args.includes('--pip')) pipResult = await testPip();

  // 服务器日志里记录的字幕（两次启动的都算）
  const logged = [];
  for (const f of fs.readdirSync(logDir).filter((x) => x.endsWith('_segments.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(logDir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line);
      if (rec.es) logged.push(rec.es);
    }
  }
  const dedup = shownSegs.map((c) => c.text);
  const sameAsServer = dedup.length === logged.length && dedup.every((t, i) => t === logged[i]);
  const rewrites = rewriteEvents.length;

  const report = [
    `场景：${sc.name}`,
    `服务器发出的字幕：${logged.length} 条；大屏实际显示：${dedup.length} 条；两者完全一致：${sameAsServer ? '是' : '否'}`,
    `同一条字幕被原地改写的次数：${rewrites}`,
    `最新的字跑到可视区域外、或文字超出窗口的次数：${overflow.length}`,
    doRestart ? `中途重启服务器：大屏在断线时显示 ${badgeDuringOutage?.includes('down') ? '"Reconectando…"' : badgeDuringOutage}，之后${badgeAfter.includes('live') ? '自动重连成功' : '没有重连！'}` : '',
    `控制端记录里显示的字幕：${captureEntries} 条（重启服务器后编号重新开始，之前的记录保留）`,
    `不同窗口尺寸下的长字幕（每个词都出现过、滚出去之前停留 ≥1.5 秒）：${sizeResults.map((r) => `${r.size} ${r.ok ? '✔' : '✘'}(${r.font}，${r.lines} 行${r.minStay !== null ? `，最短停留 ${(r.minStay / 1000).toFixed(2)} 秒` : '，整段放得下'})`).join('，')}`,
    `字幕样式（文字颜色、位置、加粗、描边、背景，会记住）：${styleResult.ok ? '✔' : '✘'} ${styleResult.detail}`,
    `首页、控制端选今天的经文：${pagesResult.ok ? '✔' : '✘'} ${pagesResult.detail}`,
    pipResult ? `大屏网页上的「浮窗」：${pipResult.ok ? '✔' : '✘'} ${pipResult.detail}` : '',
    `截图：${shots.map((s) => path.relative(ROOT, s)).join('，')}`,
  ].filter(Boolean);
  console.log(`\n${report.join('\n')}`);
  fs.writeFileSync(path.join(OUT, `e2e-${scenarioId}.txt`), `${report.join('\n')}\n\n大屏依次显示：\n${dedup.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n`);
  if (!sameAsServer || rewrites || overflow.length || sizeResults.some((r) => !r.ok) || !styleResult.ok || !pagesResult.ok || (pipResult && !pipResult.ok)) process.exitCode = 1;
}

/** 首页显示版本和地址；控制端选今天的经文：找得到、写错了有提醒、刷新以后还在；不常用的设置收着 */
async function testPages(browser) {
  const problems = [];
  const check = (ok, what) => { if (!ok) problems.push(what); };
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`网页报错：${e.message}`));
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction(() => /^版本 \d/.test(document.getElementById('ver').textContent), null, { timeout: 8000 }).catch(() => {});
  const home = await page.evaluate(() => ({ ver: document.getElementById('ver').textContent, lan: document.querySelectorAll('#lan li').length, setup: document.getElementById('setup').innerText }));
  check(/^版本 \d+\.\d+/.test(home.ver), `首页没有版本（${home.ver}）`);
  check(home.lan >= 1, '首页没有地址');
  check(/模拟翻译/.test(home.setup), '用模拟翻译时，首页没有提醒');
  await page.click('a.go');
  await page.waitForFunction(() => document.getElementById('bookSel') && document.getElementById('bookSel').options.length === 67, null, { timeout: 8000 }).catch(() => {});
  check(!(await page.evaluate(() => document.getElementById('more').open)), '「更多设置」应该收着');
  const passage = () => page.evaluate(() => ({ book: document.getElementById('bookSel').value, spec: document.getElementById('verseInput').value, text: document.getElementById('passageText').textContent, bad: document.getElementById('passageText').classList.contains('bad') }));
  const until = (re) => page.waitForFunction((r) => new RegExp(r).test(document.getElementById('passageText').textContent), re.source, { timeout: 15000 }).catch(() => {});
  await page.selectOption('#bookSel', '士师记');
  await page.fill('#verseInput', '第六章1到16节');
  await page.keyboard.press('Enter');
  await until(/士师记 6:1-16/);
  let p = await passage();
  check(!p.bad && /士师记 6:1-16/.test(p.text), `选了经文没有找到（${p.text}）`);
  await page.fill('#verseInput', '40');
  await page.keyboard.press('Enter');
  await until(/找不到/);
  p = await passage();
  check(p.bad && /21 章/.test(p.text), `章节写错了没有提醒（${p.text}）`);
  await page.fill('#verseInput', '6-8');
  await page.keyboard.press('Enter');
  await until(/士师记 6:1-8:35/);
  await page.reload();
  await until(/士师记 6:1-8:35/);
  p = await passage();
  check(p.book === '士师记' && p.spec === '6-8' && !p.bad, `刷新以后不对（${JSON.stringify(p)}）`);
  await page.selectOption('#bookSel', '');
  await until(/选了书卷/);
  p = await passage();
  check(p.book === '' && p.spec === '', '改成"没选"以后章节还在');
  await page.screenshot({ path: path.join(OUT, 'e2e-control.png'), fullPage: true });
  await ctx.close();
  return { ok: problems.length === 0, detail: problems.length ? problems.join('；') : '都对' };
}

/**
 * 字幕的样子（4.9）：字幕浮窗默认白字；点「样式」→ 换颜色、居中、加粗、描边、背景 → 算出来的样式真的变了；
 * 刷新以后还在；恢复默认。大屏网页（?overlay 没有）和字幕浮窗（?overlay=1）各测一遍。
 */
async function testStyle(browser) {
  const problems = [];
  for (const mode of ['overlay', 'page']) {
    const ctx = await browser.newContext({ viewport: mode === 'overlay' ? { width: 1200, height: 240 } : { width: 1280, height: 720 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    try {
      await page.goto(`http://localhost:${PORT}/display.html${mode === 'overlay' ? '?overlay=1' : ''}`);
      await sleep(400);
      const css = (sel, prop) => page.evaluate(([q, k]) => getComputedStyle(document.querySelector(q))[k], [sel, prop]);
      const bad = (msg) => problems.push(`${mode === 'overlay' ? '字幕浮窗' : '大屏网页'}：${msg}`);
      const look0 = await page.evaluate(() => window.__display.look());
      if (look0.ink !== (mode === 'overlay' ? 'white' : 'auto') || look0.align !== 'left') bad(`默认的样子不对 ${JSON.stringify(look0)}`);
      await page.mouse.move(600, 100);
      await page.click('.toolbar [data-act="style"]');
      await sleep(250);
      if ((await page.evaluate(() => document.querySelectorAll('.seg').length)) !== 2) bad('没有字幕时打开样式面板，应该显示两句示例');
      if (mode === 'overlay' && (await css('.seg.new', 'color')) !== 'rgb(255, 255, 255)') bad(`默认应该是白字，实际 ${await css('.seg.new', 'color')}`);
      const box = await page.evaluate(() => {
        const r = document.getElementById('stylePanel').getBoundingClientRect();
        return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
      });
      if (!box) bad('样式面板超出了窗口');
      await page.click('#stylePanel [data-ink="yellow"]');
      await page.click('#stylePanel [data-align="center"]');
      await page.click('#stylePanel [data-toggle="bold"]');
      await page.click('#stylePanel [data-toggle="outline"]');
      if (mode === 'overlay') await page.click('#stylePanel [data-panel="blue"]');
      await sleep(900); // 颜色是渐变过去的，等它变完
      if ((await css('.seg.new', 'color')) !== 'rgb(255, 228, 92)') bad(`选了黄色，实际 ${await css('.seg.new', 'color')}`);
      // 4.10：居中 = 整块字幕放在中间、左右留一样宽的边（默认九成宽）；两段示例接着写在同一段里，不各占一行
      const centered = await page.evaluate(() => {
        const vp = document.getElementById('viewport').getBoundingClientRect();
        const ws = [...document.querySelectorAll('.w')];
        const first = ws[0].getBoundingClientRect();
        const w = vp.width / innerWidth;
        return {
          ok: Math.abs(vp.left - (innerWidth - vp.right)) <= 2 && w > 0.8 && w < 0.92 && document.querySelectorAll('.para').length === 1 && Math.abs(first.left - vp.left) <= 2,
          detail: { left: Math.round(vp.left), right: Math.round(innerWidth - vp.right), width: w.toFixed(2), paras: document.querySelectorAll('.para').length },
        };
      });
      if (!centered.ok) bad(`选了居中，字幕这一块没有放在中间（或者两段各占了一行）${JSON.stringify(centered.detail)}`);
      await page.click('#stylePanel [data-width="100"]');
      await sleep(200);
      const full = await page.evaluate(() => document.getElementById('viewport').getBoundingClientRect().width / innerWidth);
      if (!(full > 0.9)) bad(`宽度选了 100%，字幕这一块只有 ${full.toFixed(2)}`);
      await page.click('#stylePanel [data-width="90"]');
      if (Number(await css('#flow', 'fontWeight')) < 700) bad('选了加粗，字没有变粗');
      if ((await css('#flow', 'textShadow')).split('rgb').length < 8) bad('选了描边，没有描边');
      if (mode === 'overlay' && !/11, 32, 80/.test(await css('#stage', 'backgroundColor'))) bad(`选了深蓝背景，实际 ${await css('#stage', 'backgroundColor')}`);
      await page.screenshot({ path: path.join(OUT, `e2e-style-${mode}.png`) });
      const saved = JSON.stringify(await page.evaluate(() => window.__display.look()));
      await page.reload();
      await sleep(400);
      if (JSON.stringify(await page.evaluate(() => window.__display.look())) !== saved) bad('刷新以后样式没有记住');
      if (await page.evaluate(() => document.querySelectorAll('.seg').length)) bad('刷新以后示例还在');
      await page.mouse.move(500, 120);
      await page.click('.toolbar [data-act="style"]');
      await page.click('#stylePanel [data-act="style-reset"]');
      await sleep(200);
      const reset = await page.evaluate(() => window.__display.look());
      if (reset.ink !== (mode === 'overlay' ? 'white' : 'auto') || reset.align !== 'left' || reset.bold || reset.outline) bad(`恢复默认以后 ${JSON.stringify(reset)}`);
      await page.click('#stylePanel [data-act="style"]');
      if (!(await page.evaluate(() => document.getElementById('stylePanel').hidden))) bad('点「完成」面板没有关');
      if (errors.length) bad(`网页报错 ${errors.join('；')}`);
    } catch (e) {
      problems.push(`${mode}：${e.message.split('\n')[0]}`);
    } finally {
      await ctx.close();
    }
  }
  return { ok: problems.length === 0, detail: problems.length ? problems.join('；') : '大屏网页和字幕浮窗都正常' };
}

/**
 * 大屏网页上点「浮窗」：
 *   网页开在别的电脑上、Chrome 又能开浮动小窗 → 字幕搬进小窗、继续显示新字幕 → 关掉小窗 → 字幕回到原来的网页
 *   网页开在别的电脑上、Chrome 开不了 → 说明怎么在那台电脑上打开字幕浮窗
 *   网页开在服务器这台电脑上 → 服务器打开字幕浮窗程序（这里不真的打开，真的那个由 sim/overlay-e2e.js 测）
 */
async function testPip() {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-pip-'));
  const server = await startServer(logDir);
  const browser = await chromium.launch({ headless: false });
  const overlayState = (local, connected = 0) => ({ json: { state: connected ? 'open' : 'idle', progress: null, message: '', busy: false, local, connected } });
  const pressButton = async (page) => {
    await page.mouse.move(200, 200);
    await page.mouse.move(230, 230); // 鼠标动一下，工具栏才出来
    await sleep(300);
    await page.click('[data-act="pip"]');
  };
  try {
    const ctx = await browser.newContext({ viewport: null });
    const page = await ctx.newPage();
    await page.goto(`http://localhost:${PORT}/display.html`);
    await sleep(800);
    if (!(await page.evaluate(() => 'documentPictureInPicture' in window))) return { ok: false, detail: '这个 Chromium 不支持文档画中画' };
    await page.evaluate(() => window.__display.addCaption('Primera frase antes de abrir la ventana flotante.', { instant: true }));
    await page.route('**/api/overlay', (route) => route.fulfill(overlayState(false)));
    await pressButton(page);
    await sleep(1500);
    const pip = ctx.pages().find((p) => p !== page);
    if (!pip) return { ok: false, detail: '网页开在别的电脑上时，点「浮窗」没有打开 Chrome 小窗' };
    await page.evaluate(() => window.__display.addCaption('Segunda frase, ya dentro de la ventana flotante que queda encima de todo.'));
    await sleep(2500);
    const inPip = await pip.evaluate(() => {
      const on = [...document.querySelectorAll('.w.on')].map((w) => w.textContent).join(' ');
      return { w: innerWidth, h: innerHeight, stage: !!document.querySelector('.stage'), text: on, font: document.fonts.check('560 40px "Caption Inter"') };
    });
    await pip.screenshot({ path: path.join(OUT, 'e2e-pip.png') });
    const parked = await page.evaluate(() => !document.getElementById('parked').hidden && !document.getElementById('stage'));
    await pip.close();
    await sleep(800);
    const back = await page.evaluate(() => ({ host: window.__display.state().host, stage: !!document.getElementById('stage'), parkedHidden: document.getElementById('parked').hidden }));

    // Chrome 开不了浮动小窗（平常 http:// 的地址就是这样）：说明怎么打开字幕浮窗
    const far = await ctx.newPage();
    await far.addInitScript(() => { delete window.documentPictureInPicture; });
    await far.route('**/api/overlay', (route) => route.fulfill(overlayState(false)));
    await far.goto(`http://localhost:${PORT}/display.html`);
    await sleep(800);
    await pressButton(far);
    await sleep(600);
    const help = await far.evaluate(() => ({ shown: !document.getElementById('dialog').hidden, ways: ['wayMac', 'wayWin', 'wayOther'].filter((id) => !document.getElementById(id).hidden).length }));
    const helpOk = help.shown && help.ways === 1;
    await far.close();

    // 网页开在服务器这台电脑上：服务器打开字幕浮窗程序 → 网页提示"已经打开"
    await page.bringToFront();
    await page.unroute('**/api/overlay');
    let opened = 0;
    await page.route('**/api/overlay/open', (route) => {
      opened++;
      route.fulfill({ json: { state: 'starting', progress: null, message: '', busy: true, local: true, connected: 0 } });
    });
    await page.route('**/api/overlay', (route) => route.fulfill(overlayState(true, opened ? 1 : 0)));
    await pressButton(page);
    await sleep(2000);
    const local = await page.evaluate(() => ({ shown: !document.getElementById('ovDialog').hidden, title: document.getElementById('ovTitle').textContent }));
    const localOk = opened === 1 && local.shown && /已经打开/.test(local.title);
    const ok = inPip.stage && inPip.text.includes('encima de todo.') && parked && back.host === 'main' && back.stage && back.parkedHidden && helpOk && localOk;
    return {
      ok,
      detail: `Chrome 小窗 ${inPip.w}×${inPip.h}，字幕搬进小窗${inPip.stage ? '✔' : '✘'}，小窗里继续显示新字幕${inPip.text.includes('encima de todo.') ? '✔' : '✘'}，字体${inPip.font ? '✔' : '✘'}，关掉后回到原网页${back.stage && back.host === 'main' ? '✔' : '✘'}；开不了小窗时说明怎么打开字幕浮窗${helpOk ? '✔' : `✘（${JSON.stringify(help)}）`}；服务器这台电脑上 → 打开字幕浮窗程序${localOk ? '✔' : `✘（${opened} 次，${local.title}）`}`,
    };
  } finally {
    await browser.close();
    server.kill();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
