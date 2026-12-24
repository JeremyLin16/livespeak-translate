#!/usr/bin/env node
/**
 * 全系统彩排：不需要任何 key、不上网，把"讲道当天可能出的状况"按真实的时间走一遍，最后自动检查。
 *
 *   npm run rehearsal                        用示范讲道（sim/demoSermon.js，6 分钟）
 *   npm run rehearsal -- logs/xxx_asr.jsonl  用某一场讲道（或录音测试）留下的识别记录
 *   选项：--minutes 5            只彩排前 5 分钟
 *         --no-faults            不制造故障（只看一切正常时的延迟）
 *         --info 讲道信息.txt     --manuscript 讲章.txt
 *         --browser              另外用 Chromium 打开一个真的大屏网页，检查网页有没有报错（需要 playwright）
 *
 * 做法：
 *   1. 本机起一个"假的云端"（sim/fakeCloud.js）：假 Gemini（中位 0.85 秒，偶尔 3 秒）、假 DeepL、假 Azure 换令牌
 *   2. 真的服务器（server.js，单独一个进程），翻译和令牌都指向假云端；data、logs 用临时文件夹，不动你的文件
 *   3. 假控制端：按记录里的时间，把 Azure 的识别结果一条一条发给服务器（和现场控制端发的一模一样）
 *   4. 三个大屏（其中一个是字幕浮窗），记下收到的每一条字幕
 *   5. 中途按计划制造故障（下面的 PLAN）：Gemini 429/402/卡住/格式坏掉/被拦下/500，DeepL 也出问题，
 *      服务器被强行关掉再启动，大屏和控制端断网，另一台电脑也在识别，清空大屏，改讲道信息、换讲章
 *   6. 检查：每一段都有字幕（或者说明了为什么没有）、大屏顺序对、不重复、不漏、和控制端一致、服务器没报意外错误……
 *      报告写到 sim/output/rehearsal.md
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');
const WebSocket = require('ws');
const { createFakeCloud } = require('./fakeCloud');
const { makeTempDataDir } = require('./tempData');
const { PASSAGE, azureRows } = require('./demoSermon');
const { analyzeLatency, formatLatencyReport, pctl } = require('./latency');
const { learnFromLogs } = require('../lib/learn');
const { loadBible } = require('../lib/bible');
const { Glossary } = require('../lib/glossary');
const { glossaryFiles } = require('../lib/spanishBible');
const { gluedWord } = require('../lib/textUtils');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'output');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sec = (ms) => (ms == null || !Number.isFinite(ms) ? '—' : `${(ms / 1000).toFixed(1)} 秒`);
const JUNK = '这是另一台电脑的识别结果不应该出现在字幕上';

// 故障计划：at / to 是"彩排进行到百分之几"（这样 5 分钟、10 分钟、30 分钟的记录都适用）
const PLAN = [
  { at: 0.03, act: 'sermonInfo', label: '控制端修改"今日讲道信息"' },
  { at: 0.08, to: 0.13, fault: { gemini429: 0.4 }, label: 'Gemini 太频繁（429，四成请求）' },
  { at: 0.18, to: 0.26, fault: { gemini402: 1 }, label: 'Gemini 预付费额度用完（402，全部请求）' },
  { at: 0.3, act: 'restartServer', label: '服务器被强行关掉（像死机一样），3 秒后重新启动' },
  { at: 0.36, to: 0.39, fault: { geminiHang: 0.6 }, label: 'Gemini 卡住不回（六成请求，超过 4 秒）' },
  { at: 0.42, act: 'displayBlip', label: '大屏 2 断网 3 秒再连上' },
  { at: 0.45, to: 0.48, fault: { geminiBadJson: 0.5 }, label: 'Gemini 回复格式坏掉（半截 JSON / 多包一层）' },
  { at: 0.5, to: 0.52, fault: { geminiBlocked: 0.5 }, label: 'Gemini 拦下内容、没有译文' },
  { at: 0.54, act: 'secondCapture', label: '另一台电脑也打开控制端在识别（15 秒）' },
  { at: 0.58, to: 0.62, fault: { gemini5xx: 0.5 }, label: 'Gemini 服务器出错（500/503，一半请求）' },
  { at: 0.63, to: 0.65, fault: { geminiGlued: 0.4 }, label: 'Gemini 把整句的词粘在一起（四成请求）' },
  { at: 0.665, act: 'clear', label: '控制端点"清空大屏"' },
  { at: 0.7, to: 0.72, fault: { gemini402: 1, deepl456: 1 }, label: 'Gemini 和 DeepL 同时出问题（402 + 456）：这几秒的字幕会翻译失败' },
  { at: 0.735, to: 0.76, fault: { netDown: 1 }, label: '服务器那台电脑上不了网（Gemini、DeepL 都连不上）：这几秒的字幕翻译失败，网通了马上恢复' },
  { at: 0.78, to: 0.83, fault: { deepl429: 0.6 }, label: 'DeepL 太频繁（429）' },
  { at: 0.86, act: 'captureBlip', label: '控制端那台电脑断网 5 秒（Wi-Fi 掉线）' },
  { at: 0.92, act: 'manuscript', label: '控制端换讲章' },
];

function parseArgs(argv) {
  const o = { file: null, minutes: null, speed: 1, faults: true, info: null, manuscript: null, browser: false, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--minutes') o.minutes = Number(argv[++i]);
    else if (a === '--speed') o.speed = Math.max(0.1, Number(argv[++i]) || 1);
    else if (a === '--no-faults') o.faults = false;
    else if (a === '--info') o.info = argv[++i];
    else if (a === '--manuscript') o.manuscript = argv[++i];
    else if (a === '--browser') o.browser = true;
    else if (a === '--keep') o.keep = true;
    else if (!a.startsWith('--')) o.file = a;
  }
  if (o.file && !o.info) {
    // 同一个文件夹里有 xxx_info.txt（讲道信息）就一起用
    const m = /^(.+?)(?:_azure)?_asr\.jsonl$/.exec(path.basename(o.file));
    const cand = m && path.join(path.dirname(o.file), `${m[1]}_info.txt`);
    if (cand && fs.existsSync(cand)) o.info = cand;
  }
  return o;
}

function readJsonl(file) {
  if (!file || !fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// ---------------- 服务器进程 ----------------

class ServerProc {
  constructor({ env, logFile }) {
    this.env = env;
    this.logFile = logFile;
    this.child = null;
    this.boots = 0;
    this.problems = []; // 服务器打印出来的意外错误
    this.notes = []; // 值得写进报告的服务器提示
    this.out = fs.createWriteStream(logFile, { flags: 'a' });
  }

  start() {
    this.boots++;
    const boot = this.boots;
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    this.out.write(`\n===== 第 ${boot} 次启动 ${new Date().toISOString()} =====\n`);
    let buf = '';
    const onLine = (line) => {
      if (/意外错误|处理消息出错|TypeError|ReferenceError|SyntaxError|RangeError|Cannot read prop/.test(line)) this.problems.push(`[第 ${boot} 次启动] ${line.slice(0, 300)}`);
      if (/术语表同步失败|术语表.*失败|\[学习\]|\[讲章预译\]|\[讲章\]|备用引擎.*初始化失败|已上传术语表|复用已有术语表/.test(line)) this.notes.push(`[第 ${boot} 次启动] ${line.slice(0, 300)}`);
    };
    const feed = (d) => {
      const s = d.toString();
      this.out.write(s);
      buf += s;
      const lines = buf.split('\n');
      buf = lines.pop();
      lines.forEach(onLine);
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) reject(new Error('服务器 30 秒都没有启动起来'));
      }, 30000);
      child.on('exit', (code, sig) => {
        this.out.write(`\n===== 服务器退出 code=${code} signal=${sig} =====\n`);
        if (!done) {
          done = true;
          clearTimeout(timer);
          reject(new Error(`服务器启动失败（${code}），看 ${this.logFile}`));
        }
      });
      const poll = async () => {
        while (!done) {
          try {
            const r = await fetch(`http://127.0.0.1:${this.env.PORT}/api/status`);
            if (r.ok) {
              done = true;
              clearTimeout(timer);
              return resolve();
            }
          } catch {
            /* 还没起来 */
          }
          await sleep(150);
        }
      };
      poll();
    });
  }

  rssMb() {
    if (!this.child || process.platform === 'win32') return null;
    try {
      return Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(this.child.pid)]).toString().trim()) / 1024);
    } catch {
      return null;
    }
  }

  kill(signal = 'SIGKILL') {
    const child = this.child;
    if (!child || child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      child.once('exit', () => resolve());
      child.kill(signal);
    });
  }
}

// ---------------- 假的控制端、大屏（和网页一样：断线自动重连） ----------------

class Client {
  constructor({ url, name, register }) {
    this.url = url;
    this.name = name;
    this.register = register;
    this.ws = null;
    this.stopped = false;
    this.offlineUntil = 0;
    this.delay = 1000;
    this.connects = 0;
    this.intervals = []; // 连着的时间段 [from, to]
    this.onOpen = null;
    this.onMessage = null;
    this.onClose = null;
  }

  get connected() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  connect() {
    if (this.stopped) return;
    if (Date.now() < this.offlineUntil) {
      setTimeout(() => this.connect(), this.offlineUntil - Date.now() + 10);
      return;
    }
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.on('open', () => {
      this.delay = 1000;
      this.connects++;
      this.intervals.push([Date.now(), null]);
      ws.send(JSON.stringify(this.register()));
      if (this.onOpen) this.onOpen();
    });
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (this.onMessage) this.onMessage(msg, Date.now());
    });
    ws.on('close', () => {
      const last = this.intervals[this.intervals.length - 1];
      if (last && last[1] === null) last[1] = Date.now();
      if (this.ws === ws) this.ws = null;
      if (this.onClose) this.onClose();
      if (this.stopped) return;
      setTimeout(() => this.connect(), this.delay);
      this.delay = Math.min(this.delay * 2, 4000);
    });
    ws.on('error', () => {});
  }

  /** 断网 ms 毫秒（这段时间连不上） */
  goOffline(ms) {
    this.offlineUntil = Date.now() + ms;
    if (this.ws) this.ws.terminate();
  }

  send(obj) {
    if (this.connected) {
      this.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  wasConnectedAt(t, margin = 300) {
    return this.intervals.some(([a, b]) => t >= a + margin && (b === null || t <= b - margin));
  }

  close() {
    this.stopped = true;
    if (this.ws) this.ws.close();
  }
}

/** 控制端：和 capture.html 一样，断线时"整句"先存着（最多 50 条）、中间结果只留最新的一条，重连后补发 */
class CaptureClient extends Client {
  constructor({ url, name, sessionId }) {
    super({ url, name, register: () => ({ type: 'register', role: 'capture', sessionId }) });
    this.sessionId = sessionId;
    this.outbox = [];
    this.pending = null;
    this.msgs = [];
    this.lastSentAt = 0;
    this.onOpen = () => {
      while (this.outbox.length) this.ws.send(JSON.stringify(this.outbox.shift()));
      if (this.pending) {
        this.ws.send(JSON.stringify(this.pending));
        this.pending = null;
      }
    };
    this.onMessage = (msg, at) => this.msgs.push({ ...msg, at });
  }

  sendAsr(m) {
    const payload = { type: 'asr', sessionId: this.sessionId, ...m };
    this.lastSentAt = Date.now();
    if (this.send(payload)) return;
    if (m.final) {
      this.outbox.push(payload);
      if (this.outbox.length > 50) this.outbox.shift();
      this.pending = null;
    } else {
      this.pending = payload;
    }
  }
}

/** 大屏：和 display.html 一样，按编号去掉已经显示过的（重连后补发的）；重连时说自己最后显示到第几条、空白了多久（4.10.1） */
class DisplayClient extends Client {
  constructor({ url, name, overlay = false }) {
    super({
      url,
      name,
      register: () => {
        const reg = { type: 'register', role: 'display', overlay, boot: this.lastBoot, lastId: this.lastId };
        if (this.downSince) reg.gapMs = Date.now() - this.downSince;
        this.downSince = 0;
        return reg;
      },
    });
    this.captions = [];
    this.clears = [];
    this.lastBoot = null;
    this.lastId = 0;
    this.lastMsgAt = 0;
    this.downSince = 0;
    this.onClose = () => {
      if (!this.downSince && this.lastMsgAt) this.downSince = this.lastMsgAt;
    };
    this.onMessage = (msg, at) => {
      this.lastMsgAt = at;
      if (msg.type === 'caption') {
        if (msg.boot !== this.lastBoot) {
          this.lastBoot = msg.boot;
          this.lastId = 0;
        }
        const dup = Boolean(msg.id && msg.id <= this.lastId);
        if (!dup && msg.id) this.lastId = msg.id;
        this.captions.push({ boot: msg.boot, id: msg.id, text: msg.text, replay: Boolean(msg.replay), at, shown: !dup });
        const iv = this.intervals[this.intervals.length - 1];
        if (iv && !iv.boot) iv.boot = msg.boot; // 这一次连上的是哪一次启动的服务器
      } else if (msg.type === 'clear') {
        this.clears.push(at);
      }
    };
  }
}

// ---------------- 主程序 ----------------

async function main() {
  const o = parseArgs(process.argv.slice(2));
  let rows = (o.file ? readJsonl(o.file) : azureRows()).filter((r) => typeof r.text === 'string' && Number.isFinite(r.t));
  const title = o.file ? path.basename(o.file) : '示范讲道（士师记 6 章）';
  if (!rows.length) {
    console.error(`读不到识别记录：${o.file}`);
    process.exit(1);
  }
  rows.sort((a, b) => a.t - b.t);
  const t0 = rows[0].t;
  rows = rows.map((r) => ({ ...r, off: (r.t - t0) / o.speed }));
  if (o.minutes) rows = rows.filter((r) => r.off <= o.minutes * 60000);
  const D = rows[rows.length - 1].off;
  const info = o.info ? fs.readFileSync(o.info, 'utf8') : '';
  const manuscript = o.manuscript ? fs.readFileSync(o.manuscript, 'utf8') : '';

  fs.mkdirSync(OUT, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rehearsal-'));
  const dataDir = makeTempDataDir();
  const logDir = path.join(tmp, 'logs');
  const cloud = createFakeCloud();
  await cloud.listen();
  const port = await freePort();
  const env = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    LOG_DIR: logDir,
    TRANSLATION_PROVIDER: 'gemini',
    TRANSLATION_FALLBACK: 'deepl',
    GEMINI_API_KEY: 'fake-gemini-key',
    GEMINI_API_URL: `${cloud.url}/v1beta`,
    DEEPL_API_KEY: 'fake-deepl-key:fx',
    DEEPL_API_URL: `${cloud.url}/v2/translate`,
    AZURE_SPEECH_KEY: 'fake-azure-key',
    AZURE_SPEECH_REGION: 'westeurope',
    AZURE_SPEECH_TOKEN_URL: `${cloud.url}/sts/v1.0/issueToken`,
    ASR_ENGINE: 'azure',
  };
  delete env.GOOGLE_API_KEY;
  const srv = new ServerProc({ env, logFile: path.join(tmp, 'server.log') });
  const base = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}`;

  console.log(`全系统彩排：${title}，${(D / 60000).toFixed(1)} 分钟${o.speed !== 1 ? `（${o.speed} 倍速）` : ''}${o.faults ? '，中途制造故障' : '，不制造故障'}`);
  console.log(`临时文件夹：${tmp}`);
  await srv.start();
  const rssStart = srv.rssMb();

  // 控制端第一件事：换 Azure 令牌（key 不离开服务器）
  const tokenRes = await fetch(`${base}/api/azure-token`).then((r) => r.json().then((j) => ({ status: r.status, ...j }))).catch((e) => ({ error: e.message }));

  const cap = new CaptureClient({ url: wsUrl, name: '控制端', sessionId: 'main-capture' });
  const displays = [new DisplayClient({ url: wsUrl, name: '大屏 1' }), new DisplayClient({ url: wsUrl, name: '大屏 2' }), new DisplayClient({ url: wsUrl, name: '字幕浮窗', overlay: true })];
  cap.connect();
  displays.forEach((d) => d.connect());
  for (let i = 0; i < 50 && !(cap.connected && displays.every((d) => d.connected)); i++) await sleep(100);
  if (info) cap.send({ type: 'sermon-info', text: info });
  if (!o.file) cap.send({ type: 'sermon-passage', ...PASSAGE });
  if (manuscript) cap.send({ type: 'manuscript', text: manuscript });

  // 可选：真的大屏网页
  let browser = null;
  const pageErrors = [];
  let page = null;
  if (o.browser) {
    try {
      const { chromium } = require('playwright');
      browser = await chromium.launch();
      page = await browser.newPage({ viewport: { width: 1280, height: 200 } });
      page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`));
      page.on('console', (m) => {
        if (m.type() === 'error' && !/WebSocket|ERR_CONNECTION_REFUSED|Failed to load resource/.test(m.text())) pageErrors.push(`console: ${m.text()}`);
      });
      await page.goto(`${base}/display.html`);
    } catch (e) {
      console.log(`（没有打开真的大屏网页：${e.message.split('\n')[0]}）`);
      browser = null;
    }
  }

  // ---- 按时间回放识别结果 + 故障计划 ----
  const start = Date.now();
  const events = []; // { at, label } 实际发生的时间
  const mark = (label) => {
    events.push({ at: Date.now() - start, label });
    console.log(`  ${sec(Date.now() - start).padStart(7)}  ${label}`);
  };
  const windows = []; // { from, to, label, fault }
  let second = null;
  const actions = {
    sermonInfo: () => cap.send({ type: 'sermon-info', text: `${info}\n今日：彩排中途修改了讲道信息` }),
    restartServer: async () => {
      await srv.kill('SIGKILL');
      mark('服务器已被强行关掉');
      await sleep(3000);
      await srv.start();
      mark('服务器重新启动好了');
    },
    displayBlip: () => displays[1].goOffline(3000),
    secondCapture: () => {
      second = new CaptureClient({ url: wsUrl, name: '第二台控制端', sessionId: 'second-capture' });
      second.connect();
      let n = 0;
      const timer = setInterval(() => {
        // 只在主控制端正在发识别结果的时候发（主控制端停了 5 秒以上，服务器本来就会改用另一台）
        if (Date.now() - cap.lastSentAt < 2000) second.sendAsr({ utteranceId: 900 + Math.floor(n / 10), text: JUNK.slice(0, 4 + (n % 10) * 2), final: n % 10 === 9, engine: 'azure' });
        n++;
      }, 300);
      setTimeout(() => {
        clearInterval(timer);
        second.close();
      }, 15000);
    },
    clear: () => cap.send({ type: 'control', action: 'clear' }),
    captureBlip: () => cap.goOffline(5000),
    manuscript: () => {
      if (!manuscript) return '（没有讲章，跳过）';
      // 换成讲章的后一半（像临时换了讲章）
      const lines = manuscript.split('\n');
      cap.send({ type: 'manuscript', text: lines.slice(Math.floor(lines.length / 2)).join('\n') });
      return '';
    },
  };
  const timers = [];
  if (o.faults) {
    for (const p of PLAN) {
      timers.push(
        setTimeout(async () => {
          if (p.fault) {
            Object.assign(cloud.faults, p.fault);
            const w = { from: Date.now() - start, to: null, label: p.label, fault: p.fault };
            windows.push(w);
            mark(`开始：${p.label}`);
            setTimeout(() => {
              for (const k of Object.keys(p.fault)) cloud.faults[k] = 0;
              w.to = Date.now() - start;
              mark(`结束：${p.label}`);
            }, (p.to - p.at) * D);
          } else {
            mark(p.label);
            try {
              const r = await actions[p.act]();
              if (typeof r === 'string' && r) mark(r);
            } catch (e) {
              mark(`⚠ ${p.label} 出错：${e.message}`);
            }
          }
        }, p.at * D),
      );
    }
  }
  const progress = setInterval(() => {
    const caps = cap.msgs.filter((m) => m.type === 'caption').length;
    console.log(`  ${sec(Date.now() - start).padStart(7)}  …… 已出字幕 ${caps} 条`);
  }, 60000);

  // 回放：每条识别结果按原来的时间发
  for (const r of rows) {
    const wait = start + r.off - Date.now();
    if (wait > 0) await sleep(wait);
    cap.sendAsr({ utteranceId: r.utteranceId, text: r.text, final: Boolean(r.final), engine: 'azure' });
  }
  mark('识别记录回放完毕，等最后几段翻译完');
  await sleep(12000);
  clearInterval(progress);
  timers.forEach(clearTimeout);

  // 最后看一眼服务器状态
  const status = await fetch(`${base}/api/status`).then((r) => r.json()).catch(() => null);
  const rssEnd = srv.rssMb();
  let browserState = null;
  if (page) {
    browserState = await page.evaluate(() => ({ conn: document.querySelector('.stage')?.dataset.conn, words: document.querySelectorAll('.w').length, state: window.__display.state() })).catch((e) => ({ error: e.message }));
    await page.screenshot({ path: path.join(OUT, 'rehearsal-display.png') }).catch(() => {});
    await browser.close();
  }
  cap.close();
  displays.forEach((d) => d.close());
  await sleep(1500); // 让服务器把记录写完
  await srv.kill('SIGTERM');
  await cloud.close();

  // ---------------- 检查 ----------------
  const checks = [];
  const check = (ok, name, detail = '') => checks.push({ ok: ok === null ? null : Boolean(ok), name, detail });
  const msgs = cap.msgs;
  const boots = [...new Set(msgs.filter((m) => m.boot).map((m) => m.boot))];
  const lastBoot = boots[boots.length - 1];
  // 以服务器自己的记录为准（每次启动一组文件，按时间排）：控制端断网那几秒会漏收消息，但服务器的记录是全的
  const segFiles = fs.existsSync(logDir) ? fs.readdirSync(logDir).filter((f) => f.endsWith('_segments.jsonl')).sort() : [];
  const byBoot = new Map();
  boots.forEach((b, i) => {
    const B = { segs: new Map(), caps: new Map(), skips: new Map(), order: [] };
    for (const r of segFiles[i] ? readJsonl(path.join(logDir, segFiles[i])) : []) {
      if (r.id == null) continue;
      if (r.status) B.skips.set(r.id, { ...r, boot: b, at: r.t });
      else if (r.es) {
        B.caps.set(r.id, { ...r, boot: b, at: r.t });
        B.order.push(r.id);
      }
    }
    byBoot.set(b, B);
  });
  for (const m of msgs) if (m.type === 'segment' && byBoot.has(m.boot)) byBoot.get(m.boot).segs.set(m.id, m);
  // 服务器被强行关掉（SIGKILL）的那一刻：刚发出去的最后一两条字幕可能还没来得及写进记录文件，以控制端收到的为准
  for (const m of msgs) {
    const B = m.type === 'caption' && m.boot !== lastBoot ? byBoot.get(m.boot) : null;
    if (!B || B.caps.has(m.id) || B.skips.has(m.id) || !(m.id > (B.order[B.order.length - 1] || 0))) continue;
    B.caps.set(m.id, { id: m.id, es: m.es, zh: m.zh, zhRaw: m.zhRaw, provider: m.provider, boot: m.boot, at: m.at, unsaved: true });
    B.order.push(m.id);
  }
  const allCaps = boots.flatMap((b) => [...byBoot.get(b).caps.values()]);
  const allSkips = boots.flatMap((b) => [...byBoot.get(b).skips.values()]);
  const allSegs = boots.flatMap((b) => [...byBoot.get(b).segs.values()]);

  check(!srv.problems.length, '服务器没有出现意外错误', srv.problems.slice(0, 5).join('\n') || `（${srv.boots} 次启动）`);
  check(segFiles.length === boots.length && segFiles.length === srv.boots, '服务器每次启动都留下了记录（logs/ 里的 *_segments.jsonl 等）', `${srv.boots} 次启动，${segFiles.length} 组记录`);
  check(tokenRes && /^fake-azure-token/.test(tokenRes.token || ''), '控制端能从服务器换到 Azure 令牌（key 不离开服务器）', tokenRes.error || '');

  // 每一段都有结果
  const lost = [];
  for (const b of boots) {
    const B = byBoot.get(b);
    for (const id of B.segs.keys()) if (!B.caps.has(id) && !B.skips.has(id)) lost.push({ boot: b, id, zh: B.segs.get(id).zh, killed: b !== lastBoot });
  }
  const lostLive = lost.filter((x) => !x.killed);
  const lostKilled = lost.filter((x) => x.killed);
  check(!lostLive.length, '切出来的每一段都有字幕，或者说明了为什么没有（翻译失败 / 和上一条重复）', lostLive.map((x) => `#${x.id} ${x.zh}`).join('；'));
  if (lostKilled.length) check(null, '服务器被强行关掉那一刻正在翻译的段（重启后不会再补）', `${lostKilled.length} 段：${lostKilled.map((x) => x.zh).join('；').slice(0, 200)}`);

  // 顺序：控制端收到的字幕编号一直往上走
  let orderOk = true;
  for (const b of boots) {
    const ids = byBoot.get(b).order;
    for (let i = 1; i < ids.length; i++) if (ids[i] <= ids[i - 1]) orderOk = false;
  }
  check(orderOk, '字幕按顺序发出（编号一直往上走）');

  // 大屏：顺序、和控制端一致、没有漏（大屏连着的时候）
  for (const d of displays) {
    const fresh = d.captions.filter((c) => !c.replay);
    let ok = true;
    const bad = [];
    const seen = new Map();
    for (const c of fresh) {
      const k = `${c.boot}:${c.id}`;
      const prev = seen.get(c.boot) || 0;
      if (c.id <= prev) {
        ok = false;
        bad.push(`#${c.id} 在 #${prev} 后面`);
      }
      seen.set(c.boot, c.id);
      const src = byBoot.get(c.boot)?.caps.get(c.id);
      if (!src || src.es !== c.text) {
        ok = false;
        bad.push(`#${c.id} 和服务器发出的不一样：大屏「${c.text}」服务器「${src ? src.es : '（没有）'}」`);
      }
    }
    const got = new Set(d.captions.map((c) => `${c.boot}:${c.id}`));
    const missedWhileUp = [];
    const missedWhileDown = [];
    const notResumed = [];
    for (const c of allCaps) {
      if (got.has(`${c.boot}:${c.id}`)) continue;
      if (d.wasConnectedAt(c.at)) missedWhileUp.push(c.id);
      else {
        missedWhileDown.push(c.id);
        // 4.10.1：断开期间的字幕，3 分钟内又连上同一次启动的服务器，就应该补上（服务器重启了的补不了）
        if (d.intervals.some((iv) => iv[0] > c.at && iv[0] - c.at < 170000 && iv.boot === c.boot)) notResumed.push(c.id);
      }
    }
    const replayed = d.captions.filter((c) => c.replay && c.shown).length;
    check(ok && !missedWhileUp.length && !notResumed.length, `${d.name}：顺序对、内容和服务器发出的一致、连着的时候一条不漏、断线期间的重连后补上`, [
      `收到 ${d.captions.filter((c) => c.shown).length} 条`,
      replayed ? `重连后补上 ${replayed} 条` : '',
      missedWhileDown.length ? `服务器重启期间错过 ${missedWhileDown.length} 条（补不了）` : '',
      missedWhileUp.length ? `⚠ 连着却没收到：${missedWhileUp.join(', ')}` : '',
      notResumed.length ? `⚠ 断线期间的没补上：${notResumed.join(', ')}` : '',
      bad.slice(0, 3).join('；'),
      `连上 ${d.connects} 次`,
    ].filter(Boolean).join('，'));
  }

  // 另一台控制端的识别结果不能上字幕
  const junkLeak = [...allSegs, ...allCaps].filter((m) => String(m.zhRaw || m.zh || '').includes(JUNK.slice(0, 6)));
  if (o.faults) {
    const warned = second ? second.msgs.some((m) => m.type === 'warning' && /另一台设备/.test(m.message)) : false;
    check(!junkLeak.length && warned, '另一台电脑同时在识别：它的结果不上字幕，并且收到"另一台设备正在识别"的提醒', junkLeak.length ? `⚠ ${junkLeak.length} 段混进来了` : warned ? '' : '没有收到提醒');
    const cleared = displays.filter((d) => d.clears.length).map((d) => d.name);
    check(cleared.length === displays.length, '点"清空大屏"：所有大屏都收到', cleared.join('、'));
  }

  // 故障期间
  const warnings = msgs.filter((m) => m.type === 'warning');
  const capsIn = (w) => allCaps.filter((c) => c.at - start >= w.from + 1500 && c.at - start <= (w.to ?? w.from) + 500);
  for (const w of windows) {
    const cs = capsIn(w);
    const fb = cs.filter((c) => c.fellBack || c.provider === 'deepl').length;
    const failed = allSkips.filter((s) => s.status === 'failed' && s.at - start >= w.from && s.at - start <= (w.to ?? w.from) + 4000).length;
    const both = w.fault.gemini402 && w.fault.deepl456;
    const deeplOnly = !Object.keys(w.fault).some((k) => k.startsWith('gemini'));
    // 上不了网（4.11）：这段时间翻译失败、控制端有提醒；网通了以后讲的头几句（1 秒以后切下来的）都有字幕，5 秒内上屏
    const down = Boolean(w.fault.netDown);
    const after = down ? allCaps.filter((c) => c.committedAt - start > w.to + 1000).slice(0, 3) : [];
    const slow = after.filter((c) => c.at - c.committedAt > 5000).length;
    const failedAfter = down ? allSkips.filter((x) => x.status === 'failed' && x.at - start > w.to + 5000 && x.at - start <= w.to + 60000 && !windows.some((v) => v !== w && x.at - start >= v.from && x.at - start <= (v.to ?? v.from) + 5000)).length : 0;
    const back = after.length;
    // 控制端知不知道没有字幕了：黄色提醒"翻译失败"，或者顶上的红条写着"现在没有字幕"（4.14：备用引擎也翻不了时）
    const told = msgs.some((m) => m.at - start >= w.from && m.at - start <= (w.to ?? w.from) + 8000 && ((m.type === 'warning' && /翻译失败/.test(m.message)) || (m.type === 'status' && m.engineTrouble && !m.engineTrouble.fallback)));
    const ok = down ? back > 0 && !slow && !failedAfter && (failed === 0 || told) : both ? failed > 0 && told : failed === 0;
    check(ok, `故障：${w.label}`, `这段时间出字幕 ${cs.length} 条${deeplOnly || down ? '' : `（其中 ${fb} 条由 DeepL 翻译）`}${failed ? `，翻译失败 ${failed} 段` : ''}${down ? `，网通了以后头 ${back} 句 ${sec(Math.max(0, ...after.map((c) => c.at - c.committedAt)))} 内都上了大屏` : ''}`);
  }
  if (o.faults) {
    // 4.12：粘在一起的译文马上重翻（再不行用 DeepL），不上大屏
    const glued = allCaps.filter((c) => gluedWord(c.es));
    check(!glued.length && cloud.stats.gemini.faults.glued > 0, '译文的词粘在一起时马上重翻，大屏上没有出现过', `假 Gemini 粘了 ${cloud.stats.gemini.faults.glued || 0} 次${glued.length ? `，⚠ 上了大屏：${glued.map((c) => c.es).slice(0, 3).join(' | ')}` : ''}`);
    check(warnings.some((x) => /主翻译引擎/.test(x.message)), 'Gemini 出问题时控制端收到提醒（最多每分钟一次）', `共 ${warnings.length} 条提醒`);
    // 4.10：额度用完（402）不是闪一下就没了——状态里一直带着（控制端最上面的红条），Gemini 恢复了才去掉
    const quotaOn = msgs.filter((m) => m.type === 'status' && m.engineTrouble && m.engineTrouble.kind === 'quota');
    const recovered = warnings.some((x) => /恢复了/.test(x.message));
    const lastStatus = [...msgs].reverse().find((m) => m.type === 'status');
    check(quotaOn.length > 0 && recovered && lastStatus && !lastStatus.engineTrouble, 'Gemini 额度用完（402）：控制端一直显示红色提醒，Gemini 恢复以后自动去掉', `带着提醒的状态 ${quotaOn.length} 次${recovered ? '，收到"恢复了"' : '，⚠ 没有收到"恢复了"'}${lastStatus && lastStatus.engineTrouble ? '，⚠ 最后还显示着' : ''}`);
    // 重启以后：大屏都重新连上了，字幕继续出
    const restarted = events.find((e) => e.label === '服务器重新启动好了');
    if (restarted) {
      const after = allCaps.filter((c) => c.boot === boots[1]);
      const firstAfter = after.length ? after[0].at - start - restarted.at : null;
      const recon = displays.map((d) => d.captions.find((c) => c.boot === boots[1]));
      check(after.length > 0 && recon.every(Boolean), '服务器重启以后：控制端、大屏都自动重新连上，字幕接着出', `重启好以后 ${sec(firstAfter)} 出第一条字幕`);
    }
  }
  const expectDisplays = displays.length + (page ? 1 : 0);
  check(status && status.displays === expectDisplays && status.overlays === 1, `最后服务器看到 ${expectDisplays} 个大屏（其中 1 个字幕浮窗）`, status ? `大屏 ${status.displays}，小窗 ${status.overlays}，和合本 ${status.bible}，术语 ${status.glossaryTerms}，纠错 ${status.corrections}` : '读不到状态');
  // 4.12：控制端看得到这次开机以来用了多少、大约多少钱；关掉服务器时记录里有最后一笔
  const lastTranscript = segFiles.length ? fs.readFileSync(path.join(logDir, segFiles[segFiles.length - 1].replace('_segments.jsonl', '_transcript.txt')), 'utf8') : '';
  const u = status && status.usage;
  check(u && u.requests > 0 && u.captions > 0 && u.cost > 0 && /用量（这次开机以来）：\d+ 次请求/.test(lastTranscript), '控制端显示用了多少、大约多少钱，讲道记录里也有', u ? `${u.requests} 次请求，${u.captions} 条字幕（每条 ${(u.requests / u.captions).toFixed(1)} 次），约 ${u.cost === null ? '?' : u.cost.toFixed(3)} 美元（假 Gemini 的 token 数）` : '状态里没有用量');
  check(!cloud.stats.glossary.rejected.length && cloud.stats.glossary.created > 0, 'DeepL 术语表上传成功（格式合规：没有重复、没有空项、没有多余空格）', cloud.stats.glossary.rejected.slice(0, 5).join('；') || `${cloud.stats.glossary.entries} 条`);
  check(!cloud.stats.gemini.badRequests.length && !cloud.stats.deepl.badRequests.length, '发给 Gemini / DeepL 的请求格式都对', [...cloud.stats.gemini.badRequests, ...cloud.stats.deepl.badRequests].slice(0, 3).join('；'));
  if (page) check(!pageErrors.length && browserState && browserState.conn === 'live', '真的大屏网页：一直没有报错，最后是"已连接"', pageErrors.slice(0, 3).join('；') || JSON.stringify(browserState));

  // 延迟（服务器自己的记录：识别出这些字 → 字幕发到大屏）
  // （segFiles 上面已经读过）
  const shownRows = [];
  let latency = null;
  for (const f of segFiles) {
    const recs = readJsonl(path.join(logDir, f));
    const captions = recs.filter((r) => r.id != null && r.es).map((r) => ({ ...r, shownAt: r.t }));
    const asrRows = readJsonl(path.join(logDir, f.replace(/_segments\.jsonl$/, '_asr.jsonl')));
    if (!captions.length) continue;
    const a = analyzeLatency({ captions, asrRows });
    shownRows.push(...a.shown);
    if (!latency) latency = a;
    else {
      for (const k of Object.keys(a.stage)) latency.stage[k].push(...a.stage[k]);
      latency.rows.push(...a.rows);
      latency.shown.push(...a.shown);
      for (const [k, v] of Object.entries(a.byProvider)) (latency.byProvider[k] = latency.byProvider[k] || []).push(...v);
      for (const [k, v] of Object.entries(a.byReason)) (latency.byReason[k] = latency.byReason[k] || []).push(...v);
      for (const [k, v] of Object.entries(a.errors)) latency.errors[k] = (latency.errors[k] || 0) + v;
      latency.specHits += a.specHits;
    }
  }
  // 正常时（不在故障窗口里、不是 DeepL 顶上的）延迟
  const inFault = (t) => windows.some((w) => t - start >= w.from - 1000 && t - start <= (w.to ?? w.from) + 25000);
  const normalTotals = shownRows.filter((r) => r.seenAt != null && !r.fellBack && !inFault(r.shownAt)).map((r) => r.shownAt - r.seenAt);
  const p50 = pctl(normalTotals, 0.5);
  const p90 = pctl(normalTotals, 0.9);
  check(p50 != null && p50 <= 2500, '一切正常时的延迟：识别出最后一个字 → 字幕到大屏，中位不超过 2.5 秒', `中位 ${sec(p50)}，九成以内 ${sec(p90)}（${normalTotals.length} 段；另加 Azure 识别本身约 0.3 秒）`);

  // 讲道后学习：用这次彩排的记录学一遍
  const bible = loadBible({ dataDir, sync: true, log: { log() {}, warn() {} } });
  const glossary = Glossary.load(glossaryFiles(dataDir));
  let learned = null;
  try {
    learned = learnFromLogs({ logDir, dataDir, bible, glossary, log: { log() {} } });
    check(true, '讲道后从记录里学热词（翻译引擎改对的识别错字）', learned ? `学到 ${learned.phrases.length} 个：${learned.phrases.slice(0, 10).map((p) => p.word).join('、')}` : '没有可学的');
  } catch (e) {
    check(false, '讲道后从记录里学热词', e.message);
  }

  // ---------------- 报告 ----------------
  const passed = checks.filter((c) => c.ok === true).length;
  const failed = checks.filter((c) => c.ok === false);
  const providers = {};
  for (const c of allCaps) {
    const k = `${c.provider}${c.fellBack ? '（备用）' : ''}`;
    providers[k] = (providers[k] || 0) + 1;
  }
  const skipped = {};
  for (const s of allSkips) skipped[s.status] = (skipped[s.status] || 0) + 1;
  const L = [];
  L.push(`# 全系统彩排报告`, '');
  L.push(`- 识别记录：${title}（${(D / 60000).toFixed(1)} 分钟，${rows.length} 条识别结果${o.speed !== 1 ? `，${o.speed} 倍速` : ''}）`);
  L.push(`- 讲道信息：${o.info ? path.basename(o.info) : '无'}；讲章：${o.manuscript ? path.basename(o.manuscript) : '无'}`);
  L.push(`- 翻译：假 Gemini（中位约 0.85 秒，3% 的请求 2.4–3.4 秒）+ 假 DeepL 备用；服务器是真的（server.js），data、logs 用临时文件夹`);
  L.push(`- 时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`, '');
  L.push(`## 结果：${failed.length ? `✘ ${failed.length} 项没通过` : '✔ 全部通过'}（${passed}/${checks.filter((c) => c.ok !== null).length}）`, '');
  L.push('| | 检查 | 说明 |', '|---|---|---|');
  for (const c of checks) L.push(`| ${c.ok === null ? 'ℹ' : c.ok ? '✔' : '✘'} | ${c.name} | ${String(c.detail || '').replace(/\|/g, '｜').replace(/\n/g, '<br>')} |`);
  L.push('');
  L.push('## 数字', '');
  L.push(`- 切出来的段：${allSegs.length}；上大屏的字幕：${allCaps.length}；没上大屏：${Object.entries(skipped).map(([k, v]) => `${{ failed: '翻译失败', duplicate: '和上一条重复', empty: '只有语气词', noise: '没有意思的外文碎片' }[k] || k} ${v}`).join('，') || '0'}`);
  L.push(`- 谁翻译的：${Object.entries(providers).map(([k, v]) => `${k} ${v}`).join('，')}`);
  const g = cloud.stats.gemini;
  L.push(`- 假 Gemini：收到 ${g.requests} 个直播翻译请求（同时最多 ${g.maxInFlight} 个，中途放弃 ${g.aborted} 个；带术语提示 ${g.withHints}、带经文 ${g.withBible}、带讲章 ${g.withManuscript}、带前文 ${g.withPrevious}、带讲道信息 ${g.withSermonInfo}、提醒可能听错的词 ${g.withDoubts}），故障 ${JSON.stringify(g.faults)}`);
  if (cloud.stats.prep.requests) L.push(`- 讲章预译：${cloud.stats.prep.requests} 个请求，翻了 ${cloud.stats.prep.lines} 句，故障 ${JSON.stringify(cloud.stats.prep.faults)}`);
  L.push(`- 假 DeepL：${cloud.stats.deepl.requests} 个请求（带术语表 ${cloud.stats.deepl.withGlossary}、带上下文 ${cloud.stats.deepl.withContext}），故障 ${JSON.stringify(cloud.stats.deepl.faults)}；术语表上传 ${cloud.stats.glossary.created} 次`);
  L.push(`- 服务器内存：开始 ${rssStart ?? '—'} MB，结束 ${rssEnd ?? '—'} MB；启动 ${srv.boots} 次`);
  L.push(`- 控制端收到的提醒：${warnings.length ? warnings.map((w) => `「${w.message.slice(0, 80)}」`).join(' ') : '无'}`);
  if (srv.notes.length) L.push(`- 服务器提示：${srv.notes.slice(0, 12).map((n) => n.replace(/\|/g, '｜')).join('；')}`);
  L.push('');
  if (events.length) {
    L.push('## 时间线', '', '| 时间 | 事件 |', '|---:|---|');
    for (const e of events) L.push(`| ${sec(e.at)} | ${e.label} |`);
    L.push('');
  }
  if (latency) L.push(formatLatencyReport(latency, { title: '延迟（整场，包括故障期间）', note: '这里的"合计"是从识别出这一段最后一个字算起；讲员说完到识别出字，Azure 本身还要约 0.3 秒。故障期间（DeepL 顶上、重试）的段会慢一些。' }).replace(/^# /, '## '));
  L.push('## 字幕样例（前 15 条）', '');
  for (const c of allCaps.slice(0, 15)) L.push(`- #${c.id} ${c.zh} → ${c.es}${c.fellBack ? '（DeepL）' : ''}${c.bible ? `（经文：${c.bible}）` : ''}`);
  L.push('');
  const report = `${L.join('\n')}\n`;
  const outFile = path.join(OUT, 'rehearsal.md');
  fs.writeFileSync(outFile, report);

  console.log('');
  for (const c of checks) console.log(`${c.ok === null ? 'ℹ' : c.ok ? '✔' : '✘'} ${c.name}${c.detail ? `：${String(c.detail).split('\n')[0].slice(0, 160)}` : ''}`);
  console.log('');
  console.log(failed.length ? `✘ ${failed.length} 项没通过` : `✔ 全部通过（${passed} 项）`);
  console.log(`报告：${path.relative(process.cwd(), outFile)}${o.keep ? `；服务器输出和记录：${tmp}` : ''}`);
  if (!o.keep) {
    for (const d of [tmp, dataDir]) fs.rmSync(d, { recursive: true, force: true });
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
