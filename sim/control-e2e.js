#!/usr/bin/env node
/**
 * 控制端：开始前的检查、Azure 不让用了怎么办（4.14）。真的服务器 + Chromium，假的 Azure SDK / Gemini / DeepL，假的 Chrome 自带识别。
 *
 *   node sim/control-e2e.js        （要先 npm install --no-save playwright）
 *
 *  1. 打开控制端：Azure、Gemini、DeepL 各试一次，显示"都能用"
 *  2. Gemini 额度用完、DeepL 正常：讲道还没开始，红条就出来了；充好值点"再检查一次"，红条去掉
 *  3. Azure 免费层这个月快用完了：提前说
 *  4. 讲道中间 Azure 说 "Quota exceeded"（免费 5 小时用完）：红条说清楚原因（不会被"正在自动重连"盖掉），
 *     点一下换成 Chrome 自带识别，字幕继续，时间接着往下数；没有人点，45 秒后自己换
 *  5. 连不上 Azure（不是被拒绝）：半分钟以后说清楚，由人决定换不换；连上了自己收起来
 */
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { createFakeCloud } = require('./fakeCloud');
const { makeTempDataDir } = require('./tempData');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const ok = (cond, msg) => {
  console.log(`${cond ? '✓' : '✗'} ${msg}`);
  if (!cond) fails.push(msg);
};
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

/** 在网页里运行：假的 Azure SDK（可以叫它拒绝）和假的 Chrome 自带识别 */
function installFakes() {
  window.__az = { recs: [], refuse: null };
  const cancel = (rec) => setTimeout(() => rec.canceled && rec.canceled(rec, { reason: 1, errorCode: window.__az.refuse.code, errorDetails: window.__az.refuse.details }), 60);
  window.SpeechSDK = {
    PropertyId: {}, ProfanityOption: { Raw: 2 }, ResultReason: { NoMatch: 0, RecognizedSpeech: 3 }, NoMatchReason: {}, NoMatchDetails: { fromResult: () => ({ reason: 0 }) },
    CancellationReason: { Error: 1, EndOfStream: 2 },
    CancellationErrorCode: { 1: 'AuthenticationFailure', 2: 'BadRequestParameters', 4: 'ConnectionFailure', 8: 'Forbidden' }, // 和真的 SDK 一样
    SpeechConfig: { fromAuthorizationToken: () => ({ setProperty() {}, setProfanity() {} }) },
    AudioConfig: { fromStreamInput: (input) => ({ input }) },
    PhraseListGrammar: { fromRecognizer: () => ({ addPhrases() {}, clear() {}, setWeight() {} }) },
    SpeechRecognizer: class {
      constructor() { window.__az.recs.push(this); }
      startContinuousRecognitionAsync(done) { done(); if (window.__az.refuse) cancel(this); }
      stopContinuousRecognitionAsync(done) { done(); }
      close() {}
    },
  };
  let offset = 0;
  window.__azSay = (text) => {
    const r = window.__az.recs[window.__az.recs.length - 1];
    r.recognizing(r, { result: { text: text.slice(0, 4), offset, duration: 1e7 } });
    r.recognized(r, { result: { text, offset, duration: 3e7, reason: 3 } });
    offset += 4e7;
  };
  window.__chrome = [];
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() { window.__chrome.push(this); setTimeout(() => this.onstart && this.onstart(), 10); }
    stop() { setTimeout(() => this.onend && this.onend(), 10); }
    abort() { this.stop(); }
  };
  window.__chromeSay = (text) => {
    const r = window.__chrome[window.__chrome.length - 1];
    const res = [{ transcript: text, confidence: 0.9 }];
    res.isFinal = true;
    r.onresult({ resultIndex: 0, results: [res] });
  };
}

async function startServer(cloud, port, extra = {}) {
  const dataDir = extra.DATA_DIR || makeTempDataDir();
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'control-e2e-'));
  const env = {
    ...process.env, PORT: String(port), DATA_DIR: dataDir, LOG_DIR: logDir, TRANSLATION_PROVIDER: 'gemini', TRANSLATION_FALLBACK: 'deepl',
    GEMINI_API_KEY: 'fake', GEMINI_API_URL: `${cloud.url}/v1beta`, DEEPL_API_KEY: 'fake:fx', DEEPL_API_URL: `${cloud.url}/v2/translate`,
    AZURE_SPEECH_KEY: 'fake', AZURE_SPEECH_REGION: 'westeurope', AZURE_SPEECH_TOKEN_URL: `${cloud.url}/sts/v1.0/issueToken`, ASR_ENGINE: 'azure', ...extra,
  };
  delete env.GOOGLE_API_KEY;
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env });
  process.on('exit', () => child.kill()); // 测试自己出错退出时，不留下一个还开着的服务器
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  for (let i = 0; i < 150 && !/讲道实时翻译已启动/.test(out); i++) await sleep(100);
  const notes = () => fs.readdirSync(logDir).filter((f) => f.endsWith('_transcript.txt')).map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('');
  return { child, dataDir, notes, out: () => out, stop: () => new Promise((r) => { child.on('exit', r); child.kill('SIGINT'); }) };
}

(async () => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    console.log('没有安装 playwright：先运行 npm install --no-save playwright');
    process.exit(2);
  }
  const cloud = createFakeCloud({ latency: { gemini: () => 200, deepl: () => 120 } });
  await cloud.listen();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({ args: ['--no-proxy-server', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const errors = [];
  const open = async () => {
    const ctx = await browser.newContext({ permissions: ['microphone'], viewport: { width: 1366, height: 768 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(installFakes);
    await page.goto(`${base}/capture.html`);
    return page;
  };
  const text = (page, sel) => page.textContent(sel);
  const shown = (page, sel) => page.evaluate((s) => getComputedStyle(document.querySelector(s)).display !== 'none', sel);
  const until = async (fn, ms = 6000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(80)) if (await fn()) return true;
    return false;
  };
  const shot = process.env.SHOTS ? (page, name) => page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) }) : () => {};

  console.log('== 打开控制端：开始前的检查 ==');
  cloud.azureTier = 'S0';
  let srv = await startServer(cloud, port);
  let page = await open();
  ok(await until(async () => /都能用/.test(await text(page, '#checks'))), `显示：${(await text(page, '#checks')).trim()}`);
  ok(/\[检查\] azure、gemini、deepl 都能用/.test(srv.out()), '黑窗口里也写着都能用');
  ok(!/免费层/.test(await text(page, '#checks')), '标准层（S0）：不提免费时间');
  await shot(page, 'check-ok');
  await srv.stop();

  console.log('\n== 讲道还没开始，Gemini 的额度已经用完了 ==');
  cloud.faults.gemini402 = 1;
  srv = await startServer(cloud, port);
  ok(await until(async () => shown(page, '#engineAlert'), 15000), `红条：${(await text(page, '#engineAlert')).slice(0, 40)}…`);
  ok(/现在的字幕全是 DeepL 翻的/.test(await text(page, '#engineAlert')), '说清楚现在是 DeepL 在翻');
  ok(/Gemini 现在不能用/.test(await text(page, '#checks')), `检查那一行：${(await text(page, '#checks')).trim()}`);
  await shot(page, 'check-402');
  cloud.faults.gemini402 = 0;
  await page.click('#checks button');
  ok(await until(async () => !(await shown(page, '#engineAlert')) && /都能用/.test(await text(page, '#checks'))), '充好值，点"再检查一次"：红条去掉了，都能用');
  ok(await page.evaluate(() => warning.classList.contains('good') && /^Gemini 恢复了/.test(warning.textContent)), '好消息是绿色的，几秒后自己收起来');
  await shot(page, 'check-back');
  await srv.stop();

  console.log('\n== Gemini、DeepL 都用不了；Azure 的 key 也不对 ==');
  Object.assign(cloud.faults, { gemini402: 1, deepl456: 1, azureKey: 1 });
  srv = await startServer(cloud, port);
  ok(await until(async () => /现在没有字幕/.test(await text(page, '#engineAlert')), 15000), '红条：现在没有字幕');
  ok(/Azure 现在不能用：Azure 不接受这个 key/.test(await text(page, '#checks')) && !/[{}]/.test(await text(page, '#checks')), `检查那一行：${(await text(page, '#checks')).slice(0, 60)}…`);
  ok(!(await page.evaluate(() => warning.classList.contains('good') && getComputedStyle(warning).display !== 'none')), '刚才那条"恢复了"没有留在红条下面');
  await shot(page, 'check-all-bad');
  Object.assign(cloud.faults, { gemini402: 0, deepl456: 0, azureKey: 0 });
  await srv.stop();

  console.log('\n== 这台电脑上不了网 ==');
  cloud.faults.netDown = 1;
  srv = await startServer(cloud, port);
  ok(await until(async () => /这台电脑现在上不了网：Azure、Gemini、DeepL 都连不上/.test(await text(page, '#checks')), 15000), `只说一句：${(await text(page, '#checks')).slice(0, 60)}…`);
  ok(!(await shown(page, '#engineAlert')), '不是额度的问题：没有红条');
  await shot(page, 'check-offline');
  await until(() => page.evaluate(() => { const b = document.querySelector('#checks button'); return b && !b.disabled; })); // 刚打开网页时又查了一遍，等它查完
  cloud.faults.netDown = 0;
  await page.click('#checks button');
  ok(await until(async () => /都能用/.test(await text(page, '#checks'))), '网通了，再检查一次：都能用');
  await srv.stop();

  console.log('\n== Azure 免费层，这个月已经用了 4 小时 ==');
  cloud.azureTier = 'F0';
  const dataDir = makeTempDataDir();
  fs.writeFileSync(path.join(dataDir, 'azure-hours.json'), JSON.stringify({ month: new Date().toISOString().slice(0, 7), ms: 4 * 3600000 }));
  srv = await startServer(cloud, port, { DATA_DIR: dataDir });
  ok(await until(async () => /免费层这个月用了约 4 小时，一共只有 5 小时/.test(await text(page, '#checks')), 15000), `提前说：${(await text(page, '#checks')).slice(-90)}`);
  await shot(page, 'check-free');

  console.log('\n== 讲道中间 Azure 说免费时间用完了 ==');
  await page.click('#toggleBtn');
  await page.waitForFunction(() => window.__az.recs.length === 1);
  await page.evaluate(() => window.__azSay('我们一起来看士师记第六章。'));
  ok(await until(async () => (await page.evaluate(() => captionCount)) >= 1), '先正常识别、有字幕');
  ok(await until(async () => (await text(page, '#liveText')) === ''), '字幕出来以后，上面那一行收走，换成光标等下一句');
  const used = JSON.parse(fs.readFileSync(path.join(dataDir, 'azure-hours.json'), 'utf8'));
  ok(used.ms > 4 * 3600000, `开始识别以后，这个月用掉的时间接着往上加（${(used.ms / 3600000).toFixed(2)} 小时）`);
  await page.evaluate(() => {
    window.__az.refuse = { code: 2, details: 'Quota exceeded. Cid: 1234 websocket error code: 1007' };
    const r = window.__az.recs[window.__az.recs.length - 1];
    r.canceled(r, { reason: 1, errorCode: 2, errorDetails: window.__az.refuse.details });
  });
  await sleep(300);
  ok(/Azure 说用量超过了/.test(await text(page, '#recStatus')), `原因看得到，没有被"正在自动重连"盖掉：${(await text(page, '#recStatus')).slice(0, 40)}…`);
  ok(!(await shown(page, '#asrAlert')), '第一次先不出红条（可能只是上一路还没关掉）');
  await shot(page, 'azure-refused-first');
  ok(await until(async () => shown(page, '#asrAlert')), `再连又被拒绝：红条 ${(await text(page, '#asrAlert')).slice(0, 34)}…`);
  ok(/标准层 S0/.test(await text(page, '#asrAlert')), '写着以后怎么办');
  ok(/识别停了，原因写在下面/.test(await text(page, '#recStatus')), '上面那一句变短了：原因已经写在红条里');
  await shot(page, 'azure-refused');
  await page.setViewportSize({ width: 420, height: 860 });
  await shot(page, 'azure-refused-narrow');
  await page.setViewportSize({ width: 1366, height: 768 });
  const clock = await text(page, '#clock');
  await page.click('#asrAlert button');
  ok(await until(async () => page.evaluate(() => listening && activeEngine === 'chrome' && window.__chrome.length > 0)), '点一下：改用 Chrome 自带识别');
  const secs = (t) => t.split(':').reduce((a, b) => a * 60 + Number(b), 0);
  ok(secs(await text(page, '#clock')) >= secs(clock), `时间接着往下数（${clock} → ${await text(page, '#clock')}）`);
  await page.evaluate(() => window.__chromeSay('以色列人又行耶和华眼中看为恶的事'));
  ok(await until(async () => (await page.evaluate(() => captionCount)) >= 2), '字幕接着出来');
  await shot(page, 'use-chrome');
  ok((await page.evaluate(() => localStorage.getItem('capture.engine'))) !== 'chrome', '没有记住这个选择：下次打开还是用 Azure');
  const notes = srv.notes();
  ok(/⚠ Azure 不让用了，识别停了：/.test(notes) && /改用 Chrome 自带的识别（控制端点的）/.test(notes), '讲道记录里都记着');
  ok((notes.match(/和 Azure 的连接断过/g) || []).length === 0, '一连上就被拒绝的不算"重新连上了"');
  await page.click('#toggleBtn');
  ok(await until(async () => !(await page.evaluate(() => listening)) && !(await shown(page, '#asrAlert'))), '停止识别：提醒也收起来');

  console.log('\n== 没有人管：45 秒以后自己换成 Chrome 的 ==');
  page = await open();
  await sleep(600);
  await page.evaluate(() => { window.__az.refuse = { code: 8, details: 'The recognizer is using a free subscription that ran out of quota.' }; });
  await page.click('#toggleBtn');
  const t0 = Date.now();
  ok(await until(async () => page.evaluate(() => listening && activeEngine === 'chrome'), 90000), `${((Date.now() - t0) / 1000).toFixed(0)} 秒后自己换了`);
  ok(/已经自动改用 Chrome 自带的识别/.test(await text(page, '#asrAlert')) && await page.evaluate(() => document.getElementById('asrAlert').classList.contains('calm')), '说清楚换了；字幕回来了，不再是红色的');
  await page.click('#toggleBtn');

  console.log('\n== Azure 断一下又好了：不出红条，红条出来以后恢复了会自己收起来 ==');
  page = await open();
  await sleep(600);
  await page.click('#toggleBtn');
  await page.waitForFunction(() => window.__az.recs.length === 1);
  await page.evaluate(() => {
    window.__az.refuse = { code: 2, details: 'Quota exceeded. websocket error code: 1007' };
    const r = window.__az.recs[0];
    r.canceled(r, { reason: 1, errorCode: 2, errorDetails: window.__az.refuse.details });
  });
  ok(await until(async () => shown(page, '#asrAlert')), '红条出来了');
  const n = await page.evaluate(() => { window.__az.refuse = null; return window.__az.recs.length; });
  await page.waitForFunction((k) => window.__az.recs.length > k, n, { timeout: 20000 });
  await sleep(200);
  await page.evaluate(() => window.__azSay('神兴起了一位士师来拯救他们。'));
  ok(await until(async () => !(await shown(page, '#asrAlert'))), 'Azure 又认得出字了：红条自己收起来');
  ok(await until(async () => /和 Azure 的连接断过，重新连上了/.test(srv.notes())), '这一次记进讲道记录');

  console.log('\n== 连不上 Azure：半分钟以后说清楚，不自己换；连上了自己收起来 ==');
  const at = await page.evaluate(() => {
    window.__az.refuse = { code: 4, details: 'Unable to contact server. StatusCode: 1006' };
    const r = window.__az.recs[window.__az.recs.length - 1];
    r.canceled(r, { reason: 1, errorCode: 4, errorDetails: window.__az.refuse.details });
    return Date.now();
  });
  await sleep(20000);
  ok(!(await shown(page, '#asrAlert')), '断了 20 秒：还在自动重连，先不出红条');
  ok(await until(async () => shown(page, '#asrAlert'), 15000) && /连不上 Azure 已经半分钟了/.test(await text(page, '#asrAlert')), `${((Date.now() - at) / 1000).toFixed(0)} 秒：红条 ${(await text(page, '#asrAlert')).slice(0, 30)}…`);
  await shot(page, 'azure-down');
  await sleep(18000);
  ok(await page.evaluate(() => listening && activeEngine === 'azure'), '不会自己换成 Chrome 的（这里的网断了的话，换了也没用）');
  await page.evaluate(() => { window.__az.refuse = null; });
  ok(await until(async () => !(await shown(page, '#asrAlert')), 30000), '重新连上、站稳了：红条自己收起来');
  await page.click('#toggleBtn');
  await sleep(500);
  await srv.stop();

  ok(errors.length === 0, `网页没有报错${errors.length ? `：${errors.slice(0, 3).join(' | ')}` : ''}`);
  await browser.close();
  await cloud.close();
  console.log(fails.length ? `\n✗ ${fails.length} 项没过` : '\n✓ 全部通过');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
