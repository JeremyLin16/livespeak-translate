#!/usr/bin/env node
/**
 * 真的微软语音 SDK（浏览器里的那一份）+ 真的控制端网页 + 真的服务器，只有 Azure 那一头是假的（4.14）：
 * 网页连 wss://…stt.speech.microsoft.com 时，由这里按 Azure 的格式回话。别的测试用的都是假 SDK，看不出真的 SDK 断线时会怎么样。
 *
 *   node sim/azure-sdk-e2e.js        （要先 npm install --no-save playwright）
 *
 *  1. 平常：热词发过去了，声音发过去了，中间结果和定稿变成字幕
 *  2. 说到一半连接断了：SDK 自己重新连上，把还没定稿的那一段声音从头再发一遍，Azure 也就从头再认一遍——大屏上不能再出一遍
 *  3. Azure 自己换一轮（turn.end）、把连接关掉：接着出
 *  4. 断网十秒：网一通，三秒之内接上
 *  5. 收到声音、但是再也不回应：20 秒后自己重新连接
 *  6. 免费时间用完（1007 Quota exceeded）：红条说对原因
 */
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { createFakeCloud } = require('./fakeCloud');
const { makeTempDataDir } = require('./tempData');
const { wavHeader } = require('../lib/audioTap');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const ok = (cond, msg) => {
  console.log(`${cond ? '✓' : '✗'} ${msg}`);
  if (!cond) fails.push(msg);
};

/** 假麦克风的声音：一直有声音（像讲员一直在说），48 kHz，20 秒，循环播放 */
function makeMicWav(file) {
  const pcm = Buffer.alloc(48000 * 20 * 2);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 48000)), i * 2);
  fs.writeFileSync(file, Buffer.concat([wavHeader(pcm.length, 48000), pcm]));
  return file;
}

/** 假的 Azure 语音服务（一条连接）：记下收到了什么，按 Azure 的格式回话 */
class FakeSpeech {
  constructor(ws, log) {
    this.ws = ws;
    this.id = '';
    this.audioMs = 0; // 这一轮收到了多少毫秒的声音
    this.contexts = [];
    this.turns = 0;
    this.open = true;
    this.at = Date.now();
    log.push(this);
    ws.onMessage((m) => this._got(m));
    ws.onClose(() => { this.open = false; });
  }

  _got(m) {
    if (typeof m === 'string') {
      const [head, ...rest] = m.split('\r\n\r\n');
      const p = (/^path:\s*(\S+)/im.exec(head) || [])[1];
      this.id = (/^x-requestid:\s*(\S+)/im.exec(head) || [])[1] || this.id;
      if (p === 'speech.context') {
        this.contexts.push(JSON.parse(rest.join('\r\n\r\n')));
        this.turns++;
        this.audioMs = 0;
        this.reply('turn.start', { context: { serviceTag: 'fake' } });
      }
      return;
    }
    const n = m.readUInt16BE(0);
    const body = m.length - 2 - n;
    if (body !== 44) this.audioMs += body / 32; // 16 kHz、16 位、单声道；44 = WAV 文件头
  }

  reply(p, body) {
    if (this.open) this.ws.send(`X-RequestId:${this.id}\r\nContent-Type:application/json; charset=utf-8\r\nPath:${p}\r\n\r\n${JSON.stringify(body)}`);
  }

  /** 说一句：中间结果一截一截变长，最后定稿（final = false：不定稿；from：这句话从这一轮声音的第几毫秒开始） */
  async say(text, { final = true, step = 3, every = 180, from = null } = {}) {
    const start = from ?? Math.max(0, this.audioMs - 100);
    for (let k = step; k < text.length + step; k += step) {
      await sleep(every);
      this.reply('speech.hypothesis', { Text: text.slice(0, k), Offset: start * 1e4, Duration: Math.max(1, this.audioMs - start) * 1e4 });
    }
    if (!final) return;
    await sleep(300);
    this.reply('speech.phrase', { RecognitionStatus: 'Success', DisplayText: `${text}。`, Offset: start * 1e4, Duration: Math.max(1, this.audioMs - start) * 1e4 });
  }

  endTurn() { this.reply('turn.end', {}); }

  drop(code, reason) {
    this.open = false;
    return this.ws.close(code ? { code, reason } : undefined);
  }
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
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'azure-sdk-'));
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), DATA_DIR: makeTempDataDir(), LOG_DIR: logDir, TRANSLATION_PROVIDER: 'gemini', TRANSLATION_FALLBACK: 'deepl', GEMINI_API_KEY: 'fake', GEMINI_API_URL: `${cloud.url}/v1beta`,
      DEEPL_API_KEY: 'fake:fx', DEEPL_API_URL: `${cloud.url}/v2/translate`, AZURE_SPEECH_KEY: 'fake', AZURE_SPEECH_REGION: 'westeurope', AZURE_SPEECH_TOKEN_URL: `${cloud.url}/sts/v1.0/issueToken`, ASR_ENGINE: 'azure',
    },
  });
  process.on('exit', () => srv.kill());
  let out = '';
  srv.stdout.on('data', (d) => { out += d; });
  srv.stderr.on('data', (d) => { out += d; });
  for (let i = 0; i < 150 && !/讲道实时翻译已启动/.test(out); i++) await sleep(100);

  const browser = await chromium.launch({ args: ['--no-proxy-server', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${makeMicWav(path.join(logDir, 'mic.wav'))}`, '--autoplay-policy=no-user-gesture-required'] });
  const ctx = await browser.newContext({ permissions: ['microphone'], viewport: { width: 1366, height: 768 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const conns = [];
  let onOpen = null; // 新连接一进来就做什么
  await page.routeWebSocket(/speech\.microsoft\.com/, (ws) => { const c = new FakeSpeech(ws, conns); c.url = ws.url(); if (onOpen) onOpen(c); });
  await page.goto(`http://127.0.0.1:${port}/capture.html`);
  const until = async (fn, ms = 8000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (await fn()) return true;
    return false;
  };
  const captions = () => page.evaluate(() => [...entries.values()].filter((e) => e.data.state === 'shown').map((e) => e.data.zhRaw || e.data.zh));
  const all = async () => (await captions()).join('');
  const last = () => conns[conns.length - 1];
  const text = (sel) => page.textContent(sel);

  console.log('== 平常 ==');
  await page.click('#toggleBtn');
  ok(await until(() => conns.length === 1 && conns[0].turns === 1 && conns[0].audioMs > 300), `连上了（${conns[0] && new URL(conns[0].url).host}），声音在发`);
  const phrases = JSON.stringify(conns[0].contexts[0].dgi || conns[0].contexts[0]);
  ok(/基甸|以弗所书|士师记/.test(phrases), `圣经词语交给了 Azure（${conns[0].contexts[0].dgi ? JSON.stringify(conns[0].contexts[0].dgi).split('},{').length : 0} 个）`);
  await last().say('我们一起来看士师记第六章');
  ok(await until(async () => /我们一起来看士师记第六章/.test(await all())), `字幕：${(await captions()).join(' | ')}`);
  ok(/正在识别/.test(await text('#recStatus')), `控制端：${await text('#recStatus')}`);

  console.log('\n== 说到一半，连接断了 ==');
  await last().say('以色列人又行耶和华眼中看为恶的事耶和华就把他们', { final: false });
  const n1 = conns.length;
  const t1 = Date.now();
  await last().drop();
  ok(await until(() => conns.length > n1 && last().turns > 0, 15000), `断了以后 ${((Date.now() - t1) / 1000).toFixed(1)} 秒重新连上`);
  await sleep(250);
  ok(last().audioMs > 1500, `SDK 把还没定稿的声音又发了一遍（${((Date.now() - t1) / 1000).toFixed(1)} 秒里收到 ${(last().audioMs / 1000).toFixed(1)} 秒的声音）`);
  // 真的 Azure 收到补发的声音：从这句话的开头很快地再认一遍，然后接着往下
  await last().say('以色列人又行耶和华眼中看为恶的事耶和华就把他们交在米甸人手里七年', { every: 60, from: 0 });
  const said = '以色列人又行耶和华眼中看为恶的事耶和华就把他们交在米甸人手里七年';
  const plain = async () => (await all()).replace(/[，。]/g, '');
  ok(await until(async () => (await plain()).endsWith('米甸人手里七年')), `后面的接着出：${(await captions()).slice(1).join(' | ')}`);
  ok((await plain()).endsWith(`第六章${said}`), '一个字不丢，也没有再出一遍');

  console.log('\n== Azure 自己换一轮 ==');
  const n2 = conns.length;
  const turns = last().turns;
  last().endTurn();
  ok(await until(() => last().turns === turns + 1), '新的一轮开始了');
  await sleep(600);
  await last().say('神兴起了一位士师来拯救他们');
  ok(await until(async () => /神兴起了一位士师来拯救他们/.test(await all())) && conns.length === n2, '没有断线，字幕接着出');

  console.log('\n== 服务器那头正常关掉（1000）、出内部错误（1011） ==');
  for (const code of [1000, 1011]) {
    const n = conns.length;
    const t = Date.now();
    await last().drop(code, 'x');
    ok(await until(() => conns.length > n && last().turns > 0, 15000), `${code}：${((Date.now() - t) / 1000).toFixed(1)} 秒重新连上（${await text('#recStatus')}）`);
    await sleep(500);
    const line = code === 1000 ? '基甸上来把这事告诉他父家的人' : '他的仆人就照着他的话去做了';
    await last().say(line);
    ok(await until(async () => (await all()).replace(/[，。]/g, '').includes(line)), '字幕接着出');
  }

  console.log('\n== 断网十秒 ==');
  let down = true;
  onOpen = (c) => { if (down) c.drop(); };
  await last().say('你们中间若有人缺少智慧', { final: false });
  await last().drop();
  await sleep(1500);
  ok(/网络断了/.test(await text('#recStatus')), `控制端：${await text('#recStatus')}`);
  await sleep(8500);
  down = false;
  const t4 = Date.now();
  ok(await until(() => last().open && last().turns > 0, 20000) && Date.now() - t4 < 3500, `网通了以后 ${((Date.now() - t4) / 1000).toFixed(1)} 秒连上`);
  onOpen = null;
  await sleep(500);
  await last().say('应当求那厚赐与众人的神');
  ok(await until(async () => /你们中间若有人缺少智慧.*应当求那厚赐与众人的神/.test((await all()).replace(/[，。]/g, ''))), `断网前的半句、网通以后的话都在：${(await captions()).slice(-3).join(' | ')}`);

  console.log('\n== 声音照收、但是再也不回应 ==');
  const n3 = conns.length;
  const t3 = Date.now();
  ok(await until(() => conns.length > n3 && last().turns > 0, 45000), `${((Date.now() - t3) / 1000).toFixed(0)} 秒后自己重新连接`);
  await sleep(500);
  await last().say('耶和华与你同在大能的勇士啊');
  ok(await until(async () => /大能的勇士啊/.test(await all())), '字幕接着出');

  console.log('\n== 免费时间用完 ==');
  onOpen = (c) => setTimeout(() => c.drop(1007, 'Quota exceeded.'), 300);
  await last().drop(1007, 'Quota exceeded.');
  ok(await until(async () => page.evaluate(() => getComputedStyle(document.getElementById('asrAlert')).display !== 'none'), 10000), `红条：${(await text('#asrAlert')).slice(0, 34)}…`);
  ok(/免费时间用完了/.test(await text('#asrAlert')), '原因说对了');

  const zh = await captions();
  ok(new Set(zh).size === zh.length, `没有重复的字幕（一共 ${zh.length} 条）`);
  await page.click('#toggleBtn');
  await sleep(500);
  const n4 = conns.length;
  await sleep(2500);
  ok(conns.length === n4 && conns.every((c) => !c.open), '停止识别：连接都关了，也不再重连');
  ok(errors.length === 0, `网页没有报错${errors.length ? `：${errors.slice(0, 3).join(' | ')}` : ''}`);
  await browser.close();
  await cloud.close();
  srv.kill('SIGINT');
  await new Promise((r) => srv.on('exit', r));
  if (process.env.SHOW_LOG) for (const f of fs.readdirSync(logDir).filter((x) => x.endsWith('_transcript.txt'))) console.log(fs.readFileSync(path.join(logDir, f), 'utf8'));
  console.log(fails.length ? `\n✗ ${fails.length} 项没过` : '\n✓ 全部通过');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
