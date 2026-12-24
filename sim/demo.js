#!/usr/bin/env node
/**
 * 演示：不需要任何 key、不上网，看看字幕是什么样子。
 *
 *   npm run demo              自动打开大屏网页，放一段 6 分钟的示范讲道（士师记 6 章，译文是事先写好的）
 *   npm run demo -- --no-open 不自动打开网页
 *
 * 服务器、断句、纠错、大屏都是真的；只有识别和翻译是模拟的。用的是临时文件夹，不动你的 data 和 logs。
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { makeTempDataDir } = require('./tempData');
const { openUrl } = require('../lib/openUrl');
const { PASSAGE, azureRows } = require('./demoSermon');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 平常的 3000 端口有人用着（比如服务器正开着）就换一个空的 */
function pickPort(want) {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', () => (want ? pickPort(0).then(resolve, reject) : reject(new Error('找不到空的端口'))));
    s.listen(want, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function main() {
  const port = await pickPort(Number(process.env.PORT) || 3000);
  const base = `http://localhost:${port}`;
  const dataDir = makeTempDataDir();
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-logs-'));
  const env = {
    ...process.env, PORT: String(port), DATA_DIR: dataDir, LOG_DIR: logDir,
    TRANSLATION_PROVIDER: 'mock', TRANSLATION_FALLBACK: 'none', MOCK_SCENARIO: 'gideon', MOCK_LATENCY_MS: '700', SPANISH_BIBLE: 'NVI',
    AZURE_SPEECH_KEY: '',
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'ignore', 'inherit'] });
  let ws = null;
  let stopped = false;
  const stop = (code = 0) => {
    if (stopped) return;
    stopped = true;
    if (ws) ws.close();
    child.once('exit', () => {
      for (const d of [dataDir, logDir]) fs.rmSync(d, { recursive: true, force: true });
      process.exit(code);
    });
    child.kill('SIGINT');
    setTimeout(() => process.exit(code), 4000).unref();
  };
  process.on('SIGINT', () => stop());
  process.on('SIGTERM', () => stop());
  child.once('exit', (code) => { if (!stopped) { console.error('服务器没有启动起来，看上面的提示'); process.exit(code || 1); } });

  console.log('正在启动…（第一次要多等几秒，准备和合本）');
  let ready = false;
  for (let i = 0; i < 300 && !ready; i++) {
    await sleep(100);
    ready = await fetch(`${base}/api/status`).then((r) => r.json()).then((s) => s.bible !== 'loading', () => false);
  }
  if (!ready) return stop(1);

  ws = new WebSocket(`ws://localhost:${port}`);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.on('error', () => {});
  const send = (o) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(o));
  send({ type: 'register', role: 'capture', sessionId: 'demo' });
  send({ type: 'sermon-passage', ...PASSAGE });

  const rows = azureRows();
  console.log(`\n示范讲道，${Math.round((rows[rows.length - 1].t - rows[0].t) / 60000)} 分钟。字幕在这里看：\n`);
  console.log(`  大屏      ${base}/display.html`);
  console.log(`  全屏字幕  ${base}/display.html?full=1`);
  console.log(`  控制端    ${base}/capture.html   （左边看得到识别错了哪些字、改成了什么；这是演示，不用点「开始识别」）\n`);
  console.log('按 Ctrl+C 结束。');
  if (!process.argv.includes('--no-open')) openUrl(`${base}/display.html`);
  await sleep(3000);

  const t0 = Date.now();
  for (const r of rows) {
    const wait = r.t - rows[0].t - (Date.now() - t0);
    if (wait > 0) await sleep(wait);
    if (stopped) return;
    send({ type: 'asr', sessionId: 'demo', engine: 'azure', utteranceId: r.utteranceId, text: r.text, final: r.final, audioMs: r.audioMs, words: r.words });
  }
  await sleep(4000);
  if (!stopped) console.log('示范讲道放完了。网页还开着，看完按 Ctrl+C 结束。');
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
module.exports = { pickPort };
