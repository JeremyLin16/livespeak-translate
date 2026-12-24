#!/usr/bin/env node
/**
 * 大屏网络断线模拟（4.10.1，开发用，可选）：
 *   照一次现场的记录——大屏那台电脑的网络断了 11 次、每次 15 秒到 1 分钟，没断的时候字幕也常常晚 1~13 秒——
 *   在服务器和大屏之间放一个"会出毛病的网络"（TCP 代理），用无头 Chrome 打开真正的 display.html，检查：
 *     · 断线期间的字幕，重连后都补上了（一条不丢）
 *     · 网络恢复以后几秒钟内字幕就回来（不会再空白一分钟）
 *     · 网络只是慢的时候不断线
 *   "会出毛病的网络"：断网时什么都过不去；恢复以后，断网时发出的东西按 TCP 重传的节奏（间隔一次比一次长）才到，
 *   断网时发起的新连接按连接请求重发的节奏（1、3、7、15、31 秒…）才连上；"慢"的时候每一包都晚 1~6 秒。
 *
 * 需要 playwright（和 sim/e2e.js 一样）。
 * 运行：node sim/netfault.js [--quick] [--root 另一个版本的程序文件夹（对比用）]
 *       node sim/netfault.js --extra   其它断线情况（4.11）：断线比补发的时间还久、断线时服务器重启、断线时有人点了"清空大屏"、
 *                                       讲道中刷新大屏网页、Wi-Fi 重新连上（电脑报告"网络恢复了"）
 *       node sim/netfault.js --burst   "突然没字、然后一下子出来很多"（4.11.1）：
 *                                       · 照现场的网络：大屏网页和字幕浮窗同时卡（误差 1 毫秒以内），晚 3、8、13 秒，忽快忽慢
 *                                       · 连接悄悄断了（没有报错，旧的连接再也不通，新开的连接能通）
 *                                       · 服务器重启时讲员还在讲（控制端把这几句攒着，重连后一起补发）
 *                                       · 只有回来的路慢（大屏 → 服务器）；发过去的路一直晚 15 秒（比现场最慢的还慢）
 *                                       检查：一条不丢；卡顿以后晚了很久的那几条直接整块显示，最新的一条照常逐词出；恢复得快不快；
 *                                       还活着的连接不会被当成断了关掉
 */

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.error('需要先安装 playwright：npm i -D playwright && npx playwright install chromium');
  process.exit(1);
}
const WebSocket = require('ws');
const { makeTempDataDir } = require('./tempData');

const args = process.argv.slice(2);
const QUICK = args.includes('--quick');
const EXTRA = args.includes('--extra');
const BURST = args.includes('--burst');
const rootArg = args.indexOf('--root');
const ROOT = rootArg >= 0 ? path.resolve(args[rootArg + 1]) : path.join(__dirname, '..');
const PORT = Number(process.env.NETFAULT_PORT || 3297);
const PROXY_PORT = PORT + 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 故障（从开始讲算起的秒数）
const PLAN = QUICK
  ? [
      { at: 12, stall: 18, label: '断网 18 秒（现场大多数断线是这样）' },
      { at: 45, stall: 45, label: '断网 45 秒（现场最久的一次）' },
      { at: 105, slow: 25, label: '网络很慢 25 秒（每一包晚 1~6 秒）' },
    ]
  : [
      { at: 15, stall: 8, label: '断网 8 秒' },
      { at: 40, stall: 18, label: '断网 18 秒（现场大多数断线是这样）' },
      { at: 85, stall: 45, label: '断网 45 秒（现场最久的一次）' },
      { at: 160, slow: 40, label: '网络很慢 40 秒（每一包晚 1~6 秒）' },
      { at: 215, stall: 25, label: '断网 25 秒' },
    ];
const SPEAK_S = QUICK ? 140 : 255; // 讲多久
const EVERY_MS = 2500; // 每隔多久出一句

// ---------------- 会出毛病的网络（TCP 代理） ----------------

const RTO = [300, 900, 2100, 4500, 9300, 18900, 38100, 76500]; // 数据重传（累计，每次间隔加倍）
const SYN = [1000, 3000, 7000, 15000, 31000, 63000, 127000]; // 连接请求重发（累计）
const nextIn = (sched, elapsed) => sched.find((x) => x >= elapsed) ?? sched[sched.length - 1];
const END = Symbol('end');

class FaultyNetwork {
  constructor(targetPort) {
    this.targetPort = targetPort;
    this.stallFrom = 0;
    this.stallTo = 0;
    this.slowTo = 0;
    this.delayFn = null; // 4.11.1：所有连接共用的"路上要走多久"（照现场：大屏网页和浮窗同时卡）
    this.links = new Set();
    this.waiting = new Set(); // 断网时发起、还没连上服务器的连接
    this.accepted = 0;
    this.timer = setInterval(() => this.tick(), 40);
  }

  stalled(now = Date.now()) {
    return now >= this.stallFrom && now < this.stallTo;
  }

  /** dead：断网时已经开着的连接再也不通了（没有报错、也不会断开）；断网以后新开的连接照常（4.11.1） */
  stall(ms, { dead = false } = {}) {
    this.stallFrom = Date.now();
    this.stallTo = this.stallFrom + ms;
    if (dead) for (const l of this.links) l.dead = true;
  }

  slow(ms) {
    this.slowTo = Date.now() + ms;
  }

  listen(port) {
    this.server = net.createServer((c) => this.accept(c));
    return new Promise((r) => this.server.listen(port, '127.0.0.1', r));
  }

  /** 一个方向：按顺序送；断网时先扣着，恢复后按重传节奏放出去 */
  link(name, deliver) {
    const l = { name, queue: [], lossStart: 0, releaseAt: 0, lastAt: 0, deliver, ready: () => true, closed: false };
    this.links.add(l);
    return l;
  }

  push(l, item) {
    if (l.closed || l.dead) return;
    const now = Date.now();
    if (this.stalled(now)) {
      if (!l.lossStart) l.lossStart = now;
      l.queue.push({ item, at: now });
      return;
    }
    let at = now;
    if (now < this.slowTo) at = now + 1000 + Math.random() * 5000;
    if (this.delayFn) at = now + this.delayFn(l.name, now);
    at = Math.max(at, l.lastAt);
    l.lastAt = at;
    l.queue.push({ item, at });
    this.flush(l, now);
  }

  flush(l, now) {
    if (l.dead || !l.ready()) return;
    if (l.lossStart) {
      if (this.stalled(now)) return;
      if (!l.releaseAt) l.releaseAt = l.lossStart + nextIn(RTO, now - l.lossStart);
      if (now < l.releaseAt) return;
      l.lossStart = 0;
      l.releaseAt = 0;
      for (const q of l.queue) q.at = Math.min(q.at, now);
    }
    while (l.queue.length && l.queue[0].at <= now) {
      const { item } = l.queue.shift();
      if (item === END) {
        l.closed = true;
        l.queue.length = 0;
        this.links.delete(l);
        l.deliver(END);
        return;
      }
      l.deliver(item);
    }
  }

  accept(client) {
    this.accepted++;
    client.setNoDelay(true);
    const c = { client, upstream: null, attemptAt: Date.now(), synAt: 0, gone: false };
    const kill = () => {
      if (c.gone) return;
      c.gone = true;
      this.waiting.delete(c);
      this.links.delete(c.up);
      this.links.delete(c.down);
      client.destroy();
      if (c.upstream) c.upstream.destroy();
    };
    c.up = this.link('up', (d) => (d === END ? c.upstream.end() : c.upstream.write(d)));
    c.up.ready = () => Boolean(c.upstream && c.upstream.readyToWrite);
    c.down = this.link('down', (d) => (d === END ? client.end() : client.write(d)));
    client.on('data', (d) => this.push(c.up, d));
    client.on('end', () => this.push(c.up, END));
    client.on('error', () => {});
    client.on('close', () => {
      if (!c.upstream) kill(); // 还没连上服务器就放弃了（浏览器自己关掉了这一次连接）
      else this.push(c.up, END);
    });
    c.kill = kill;
    if (this.stalled()) this.waiting.add(c);
    else this.connectUpstream(c);
  }

  connectUpstream(c) {
    this.waiting.delete(c);
    const up = net.connect(this.targetPort, '127.0.0.1');
    c.upstream = up;
    up.setNoDelay(true);
    up.on('connect', () => {
      up.readyToWrite = true;
      // 连上以后浏览器才真正发出请求：断网时扣着的那几包不按重传节奏算
      const now = Date.now();
      c.up.lossStart = 0;
      c.up.releaseAt = 0;
      for (const q of c.up.queue) q.at = Math.min(q.at, now);
      this.flush(c.up, now);
    });
    up.on('data', (d) => this.push(c.down, d));
    up.on('end', () => this.push(c.down, END));
    up.on('close', () => this.push(c.down, END));
    up.on('error', () => {});
  }

  tick() {
    const now = Date.now();
    for (const c of [...this.waiting]) {
      if (c.gone || c.client.destroyed) {
        this.waiting.delete(c);
        continue;
      }
      if (this.stalled(now)) continue;
      if (!c.synAt) c.synAt = c.attemptAt + nextIn(SYN, now - c.attemptAt);
      if (now >= c.synAt) this.connectUpstream(c);
    }
    for (const l of [...this.links]) this.flush(l, now);
  }

  close() {
    clearInterval(this.timer);
    if (this.server) this.server.close();
  }
}

// ---------------- 服务器、假的控制端 ----------------

function startServer(logDir, dataDir, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, TRANSLATION_PROVIDER: 'mock', TRANSLATION_FALLBACK: 'none', MOCK_LATENCY_MS: '150', PORT: String(PORT), LOG_DIR: logDir, DATA_DIR: dataDir, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => {
      out += d.toString();
      if (out.includes('讲道实时翻译已启动')) resolve(child);
    });
    child.stderr.on('data', (d) => process.stderr.write(d));
    child.on('exit', (code) => {
      if (!out.includes('讲道实时翻译已启动')) reject(new Error(`服务器启动失败 (${code}): ${out.slice(-2000)}`));
    });
  });
}

const SENTENCES = [
  '我们今天要一起来看神的话语',
  '耶稣基督是和平的君',
  '祂来到这个世界上不是为了审判我们',
  '而是为了拯救我们',
  '所以我们的平安不是从环境来的',
  '而是从祂来的',
  '你今天心里有没有平安',
  '如果没有的话可以把你的重担交给祂',
];

/**
 * 假的控制端（直接连服务器，不经过"会出毛病的网络"）。服务器重启了会自己重连（和真的控制端一样）。
 * 和真的控制端一样（4.11.1）：每条识别结果带着它出来的时间 at；连不上服务器时整句先攒着（最多 50 句），重连后一起补发
 */
function captureClient(onCaption, { onStatus = null, sentences = SENTENCES } = {}) {
  const sessionId = 'netfault';
  let n = 0;
  let ws = null;
  let closed = false;
  const outbox = [];
  const open = () => {
    ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'register', role: 'capture', sessionId }));
      while (outbox.length) ws.send(JSON.stringify(outbox.shift()));
    });
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === 'caption') onCaption(msg, Date.now());
      else if (msg.type === 'status' && onStatus) onStatus(msg);
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (!closed) setTimeout(open, 500);
    });
  };
  open();
  return {
    say() {
      n++;
      const text = `第${n}句，${sentences[n % sentences.length]}。`;
      const payload = { type: 'asr', sessionId, utteranceId: n, text, final: true, engine: 'azure', at: Date.now() };
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
      else {
        outbox.push(payload);
        if (outbox.length > 50) outbox.shift();
      }
      return n;
    },
    clear() {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'control', action: 'clear' }));
    },
    get n() {
      return n;
    },
    get queued() {
      return outbox.length;
    },
    close: () => {
      closed = true;
      if (ws) ws.close();
    },
  };
}

// ---------------- 其它断线情况（--extra，4.11） ----------------

async function extraScenarios() {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'livespeak-netfault-logs-'));
  const dataDir = makeTempDataDir({ from: path.join(ROOT, 'data') });
  const env = { LIVESPEAK_RESUME_MS: '20000' }; // 补发窗口改成 20 秒：测"断线比补发的时间还久"不用等 3 分钟
  console.log('其它断线情况（补发窗口改成 20 秒来测）');
  let server = await startServer(logDir, dataDir, env);
  const network = new FaultyNetwork(PORT);
  await network.listen(PROXY_PORT);
  const produced = [];
  const cap = captureClient((msg, at) => produced.push({ id: msg.id, boot: msg.boot, at, text: msg.zh || msg.zhRaw || msg.text || msg.es }));
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const got = []; // 大屏收到的字幕帧
  page.on('websocket', (ws) =>
    ws.on('framereceived', (f) => {
      try {
        const m = JSON.parse(f.payload);
        if (m.type === 'caption') got.push({ at: Date.now(), n: num(m.text), replay: Boolean(m.replay) });
      } catch {
        /* ignore */
      }
    }),
  );
  const num = (t) => Number((/第(\d+)句/.exec(String(t)) || [])[1] || 0);
  // 大屏上一段一段出现的字幕（按出现的顺序）
  const watch = () =>
    page.evaluate(() => {
      window.__segs = [];
      const counted = new WeakSet(); // 新起一行（段落）时，同一段字幕会出现在两条变动记录里
      new MutationObserver((rs) => {
        for (const r of rs)
          for (const n of r.addedNodes) {
            const segs = n.classList && n.classList.contains('seg') ? [n] : n.querySelectorAll ? [...n.querySelectorAll('.seg')] : [];
            for (const s of segs) {
              if (counted.has(s)) continue;
              counted.add(s);
              window.__segs.push(s.dataset.text);
            }
          }
      }).observe(document.getElementById('flow'), { childList: true, subtree: true });
    });
  const shown = async () => (await page.evaluate(() => window.__segs)).map(num);
  const onScreen = async () => (await page.evaluate(() => [...document.querySelectorAll('#flow .seg')].map((s) => s.dataset.text))).map(num);
  const lines = [];
  const check = (name, ok, detail = '') => {
    lines.push(`${ok ? '✔' : '✘'} ${name}${detail ? `：${detail}` : ''}`);
    if (!ok) process.exitCode = 1;
  };
  const increasing = (a) => a.every((x, i) => i === 0 || x > a[i - 1]);
  const firstAfter = (t) => {
    const g = got.find((x) => x.at >= t);
    return g ? ((g.at - t) / 1000).toFixed(1) : null;
  };

  await page.goto(`http://127.0.0.1:${PROXY_PORT}/display.html`);
  await watch();
  const speak = setInterval(() => cap.say(), 2500);
  cap.say();
  try {
    await sleep(8000);

    // A. 断网 32 秒，比补发的时间（这里 20 秒）还久
    network.stall(32000);
    await sleep(33000);
    const backA = Date.now();
    await sleep(6000);
    let seq = await shown();
    check('断网比补发的时间还久：网络恢复后字幕很快回来，补上最近的，顺序不乱、不重复', firstAfter(backA - 1000) !== null && increasing(seq), `恢复后 ${firstAfter(backA - 1000)} 秒，大屏上依次出现 #${seq.slice(-8).join(' #')}`);

    // B. 断网时服务器重启（像服务器那台电脑出了问题）
    network.stall(20000);
    await sleep(4000);
    server.kill('SIGKILL');
    await sleep(3000);
    server = await startServer(logDir, dataDir, env);
    await sleep(14000);
    const backB = Date.now();
    await sleep(7000);
    seq = await shown();
    const afterB = got.filter((g) => g.at >= backB - 1000);
    check('断网时服务器重启了：网络恢复后连上新的服务器，接着出新的字幕，顺序不乱', afterB.length > 0 && increasing(seq), `恢复后 ${firstAfter(backB - 1000)} 秒，大屏上依次出现 #${seq.slice(-6).join(' #')}`);

    // C. 断网时有人点了"清空大屏"
    network.stall(15000);
    await sleep(5000);
    const nClear = cap.n;
    cap.clear();
    await sleep(11000);
    await sleep(6000);
    const scr = await onScreen();
    check('断网时有人点了"清空大屏"：重连后大屏也清空了，只显示清空以后的', scr.length > 0 && scr.every((x) => x >= nClear), `清空时讲到第 ${nClear} 句，现在屏幕上 #${scr.join(' #')}`);

    // D. 讲道中刷新大屏网页（Cmd+R）
    const tReload = Date.now();
    await page.reload();
    await watch();
    await sleep(3000);
    const scrD = await onScreen();
    check('讲道中刷新大屏网页：马上补上最近的几条，接着出新的', scrD.length > 0 && scrD.length <= 6 && increasing(scrD), `刷新后 3 秒屏幕上 #${scrD.join(' #')}（${((Date.now() - tReload) / 1000).toFixed(1)} 秒）`);

    // E. Wi-Fi 重新连上（电脑报告"网络恢复了"）：不用等，马上重连
    network.stall(9000);
    await sleep(9200);
    const backE = Date.now();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await sleep(5000);
    check('Wi-Fi 重新连上（电脑报告网络恢复了）：马上重连，字幕回来', firstAfter(backE) !== null && Number(firstAfter(backE)) < 3.5, `恢复后 ${firstAfter(backE)} 秒`);

    // 最后：服务器发出的每一条，大屏都收到了吗（A 里比补发时间还早的那几条除外）
    const gotN = new Set(got.map((g) => g.n));
    const missing = produced.map((p) => num(p.text)).filter((n) => !gotN.has(n));
    console.log(`服务器发出 ${produced.length} 条，大屏没收到的：${missing.length ? `#${missing.join(' #')}` : '没有'}`);
    console.log('（预期补不了的三种：A 里断线 32 秒、这次测试只补 20 秒以内的（正式是 3 分钟）；B 里服务器重启以前发出、重启以后的服务器不知道的；C 里断线时被"清空大屏"清掉的）');
  } finally {
    clearInterval(speak);
    console.log(lines.join('\n'));
    cap.close();
    await browser.close();
    network.close();
    server.kill('SIGINT');
    await sleep(500);
    for (const d of [logDir, dataDir]) fs.rmSync(d, { recursive: true, force: true });
  }
}

// ---------------- "突然没字、然后一下子出来很多"（--burst，4.11.1） ----------------

// 每句都有好几个术语（模拟翻译会换成西班牙语）：大屏上一句有 7~11 个词，看得出是逐词出的还是整块出现的
const RICH = [
  '耶稣基督的恩典与天父的慈爱',
  '借着十字架的救恩与神和好',
  '奉主耶稣的名靠着圣灵祷告',
  '亚伯拉罕因着信心蒙福',
  '大卫在旷野中赞美耶和华',
  '彼得和约翰在圣殿门口',
  '保罗写信给以弗所的教会',
  '以马内利，弥赛亚来到伯利恒',
];

// 照现场的网络（从开始讲算起的秒数）：大屏网页和浮窗同时卡，往返的路上一样慢
const BLOAT = [
  { from: 10, to: 22, peak: 3000, label: '慢慢晚到 3 秒' },
  { from: 32, to: 50, peak: 8000, label: '越来越晚、到 8 秒，然后几条一起到' },
  { from: 62, to: 73, peak: 13000, sharp: true, label: '最慢的一次：13 秒（现场最慢就是 13 秒），然后一下子都到' },
  { from: 85, to: 115, jitter: [200, 5000], label: '30 秒忽快忽慢（每一包晚 0.2~5 秒，现场大部分时候是这样）' },
];
const BLOAT_S = 128;

function bloatDelay(t0) {
  return (dir, now) => {
    const t = (now - t0) / 1000;
    for (const e of BLOAT) {
      if (t < e.from || t >= e.to) continue;
      if (e.jitter) return e.jitter[0] + Math.random() * (e.jitter[1] - e.jitter[0]);
      const x = (t - e.from) / (e.to - e.from);
      const rise = e.sharp ? 0.88 : 0.65;
      return 40 + (x < rise ? x / rise : (1 - x) / (1 - rise)) * e.peak;
    }
    return 40;
  };
}

/** 大屏上每一段字幕：什么时候加进来（= 收到）、第一个词和最后一个词什么时候出现、分几次出齐 */
function watchReveal(page) {
  return page.evaluate(() => {
    window.__rv = [];
    const recOf = new WeakMap();
    const clock = () => performance.timeOrigin + performance.now();
    new MutationObserver((rs) => {
      const now = clock();
      for (const r of rs) {
        if (r.type === 'childList') {
          for (const n of r.addedNodes) {
            const segs = n.classList && n.classList.contains('seg') ? [n] : n.querySelectorAll ? [...n.querySelectorAll('.seg')] : [];
            for (const sg of segs) {
              if (recOf.has(sg)) continue;
              const rec = { text: sg.dataset.text, added: now, first: 0, last: 0, steps: 0, words: sg.querySelectorAll('.w').length, _t: -1 };
              recOf.set(sg, rec);
              window.__rv.push(rec);
            }
          }
        } else if (r.type === 'attributes' && r.target.classList.contains('w') && r.target.classList.contains('on')) {
          const sg = r.target.closest('.seg');
          const rec = sg && recOf.get(sg);
          if (!rec) continue;
          if (!rec.first) rec.first = now;
          rec.last = now;
          if (rec._t !== now) {
            rec.steps++;
            rec._t = now;
          }
        }
      }
    }).observe(document.getElementById('flow'), { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  });
}

const numOf = (t) => Number((/第(\d+)句/.exec(String(t)) || [])[1] || 0);

/**
 * 几条一起到（前后相隔不到 0.4 秒）的那几次：每一条晚了多久（大屏收到 − 服务器发出）、是逐词出的还是整块出现的。
 * 逐词出的 = 分了 3 次以上才出齐；整块出现 = 1~2 次（第一个词刚出来、剩下的一下子全出来也算）
 */
function bursts(recs, producedAt) {
  const rs = recs.filter((r) => numOf(r.text) && producedAt.has(numOf(r.text))).sort((a, b) => a.added - b.added);
  const groups = [];
  let cur = [];
  for (const r of rs) {
    if (cur.length && r.added - cur[cur.length - 1].added > 400) {
      groups.push(cur);
      cur = [];
    }
    cur.push(r);
  }
  if (cur.length) groups.push(cur);
  return groups
    .filter((g) => g.length >= 2)
    .map((g) =>
      g.map((r) => ({ n: numOf(r.text), late: r.added - producedAt.get(numOf(r.text)), animated: r.steps >= 3, steps: r.steps, words: r.words, revealMs: r.last - r.first })),
    );
}

async function burstScenarios() {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'livespeak-netfault-logs-'));
  const dataDir = makeTempDataDir({ from: path.join(ROOT, 'data') });
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  console.log(`"突然没字、然后一下子出来很多"：${version}（${ROOT}）`);
  let server = await startServer(logDir, dataDir);
  const network = new FaultyNetwork(PORT);
  await network.listen(PROXY_PORT);
  const producedAt = new Map(); // 第几句 → 服务器发出字幕的时间
  let lastStatus = null;
  const qSeen = new Set();
  const cap = captureClient(
    (msg, at) => {
      const n = numOf(msg.zh || msg.zhRaw || msg.es);
      if (n && !producedAt.has(n)) producedAt.set(n, at);
    },
    {
      sentences: RICH,
      onStatus: (st) => {
        lastStatus = st;
        for (const d of st.displayList || []) if (d.q) qSeen.add(d.q);
      },
    },
  );
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 360 } });
  const frames = []; // { at, sock, type, n, t, at2 }
  let sockNo = 0;
  page.on('websocket', (ws) => {
    const no = ++sockNo;
    ws.on('framereceived', (f) => {
      try {
        const m = JSON.parse(f.payload);
        frames.push({ at: Date.now(), sock: no, type: m.type, n: m.type === 'caption' ? numOf(m.text) : 0, t: m.t, replay: Boolean(m.replay), msgAt: m.at });
      } catch {
        /* ignore */
      }
    });
  });
  const lines = [];
  const check = (name, ok, detail = '') => {
    lines.push(`${ok ? '✔' : '✘'} ${name}${detail ? `：${detail}` : ''}`);
    if (!ok) process.exitCode = 1;
  };
  const shownNums = async () => (await page.evaluate(() => window.__rv.map((r) => r.text))).map(numOf).filter(Boolean);
  const increasing = (a) => a.every((x, i) => i === 0 || x > a[i - 1]);
  const describe = (bs) => {
    const sizes = bs.map((b) => b.length);
    const animatedPer = bs.map((b) => b.filter((x) => x.animated).length);
    return { count: bs.length, sizes, animatedPer, maxAnimated: animatedPer.length ? Math.max(...animatedPer) : 0 };
  };

  await page.goto(`http://127.0.0.1:${PROXY_PORT}/display.html`);
  await watchReveal(page);
  await sleep(1500);
  try {
    // ---------- 1. 照现场的网络 ----------
    const t0 = Date.now();
    network.delayFn = bloatDelay(t0);
    const speak = setInterval(() => cap.say(), EVERY_MS);
    cap.say();
    const sock0 = sockNo;
    while (Date.now() - t0 < BLOAT_S * 1000) await sleep(200);
    clearInterval(speak);
    network.delayFn = null;
    await sleep(16000); // 网络恢复正常一阵：最后几句到大屏、控制端看到网络变好了
    const n1 = cap.n;
    const recs1 = await page.evaluate(() => window.__rv);
    const shown1 = new Set(recs1.map((r) => numOf(r.text)).filter(Boolean));
    const lost1 = [...Array(n1).keys()].map((i) => i + 1).filter((n) => producedAt.has(n) && !shown1.has(n));
    const bs = bursts(recs1, producedAt);
    const d1 = describe(bs);
    // 规则：晚了 5 秒以上、后面还有更新的 → 整块出现；最新的一条（晚得不到 20 秒）→ 逐词出（大屏自己估计的"晚了多久"和这里量的差一点：留 0.8 秒余量）
    let staleAnimated = 0;
    let staleTotal = 0;
    let lastInstant = 0;
    let lastTotal = 0;
    for (const b of bs) {
      b.forEach((x, i) => {
        if (i < b.length - 1 && x.late > 5800) {
          staleTotal++;
          if (x.animated) staleAnimated++;
        }
      });
      const last = b[b.length - 1];
      if (last.late < 4200) {
        lastTotal++;
        if (!last.animated) lastInstant++;
      }
    }
    const caps1 = frames.filter((f) => f.type === 'caption' && !f.replay);
    const withT = caps1.filter((f) => Number.isFinite(f.t)).length;
    lines.push(`【1】照现场的网络（${BLOAT.map((e) => e.label).join('；')}）`);
    lines.push(`  讲了 ${n1} 句；大屏上出现 ${shown1.size} 句；大屏连接 ${sockNo - sock0 + 1} 次（7 秒没消息先试新连接、换过去的也算）`);
    lines.push(`  几条一起到 ${d1.count} 次（每次 ${d1.sizes.join('、') || '—'} 条）；其中逐词刷出来的：${d1.animatedPer.join('、') || '—'} 条（最多 ${d1.maxAnimated} 条）`);
    lines.push(`  晚了 5 秒以上、后面还有更新的：${staleTotal} 条，其中还是逐词刷出来的 ${staleAnimated} 条；最新一条（晚得不到 4 秒）${lastTotal} 次，其中整块出现的 ${lastInstant} 次`);
    check('现场那样的网络：一条不丢', lost1.length === 0, lost1.length ? `没上大屏 #${lost1.join(' #')}` : `${n1} 句都上了大屏`);
    check('字幕的顺序不乱、不重复', increasing(await shownNums()));
    check('服务器发的字幕都带着发出的时间（大屏靠它看出哪几条在路上卡了很久）', caps1.length > 0 && withT === caps1.length, `${withT}/${caps1.length}`);
    check('卡了一阵、几条一起到：晚了很久的那几条直接整块出现（不再一行行飞快地刷）', staleTotal > 0 && staleAnimated === 0, `${staleTotal - staleAnimated}/${staleTotal} 条整块出现`);
    check('最新的一条照常逐词出', lastTotal > 0 && lastInstant === 0, `${lastTotal - lastInstant}/${lastTotal} 次`);
    check('控制端的大屏列表一直看得到网络好不好：卡的时候显示"很差"，恢复以后显示"好"', qSeen.has('bad') && lastStatus && (lastStatus.displayList || []).some((d) => d.q === 'good'), `出现过：${[...qSeen].join(' / ') || '没有'}；现在：${((lastStatus && lastStatus.displayList) || []).map((d) => `${d.kind} ${d.q} ${d.ms}ms`).join('，')}`);

    // ---------- 2. 连接悄悄断了：旧的连接再也不通（没有报错），新开的连接能通 ----------
    lines.push('【2】连接悄悄断了（没有报错，旧的连接再也不通；新开的连接能通）');
    const speak2 = setInterval(() => cap.say(), EVERY_MS);
    const recov = [];
    for (const ms of [6000, 9000]) {
      await sleep(7000);
      const before = sockNo;
      network.stall(ms, { dead: true });
      await sleep(ms);
      const back = Date.now();
      await sleep(16000);
      const first = frames.find((f) => f.at >= back && f.sock > before && f.type === 'caption');
      const r = first ? (first.at - back) / 1000 : null;
      recov.push(r);
      lines.push(`  断网 ${ms / 1000} 秒、旧连接再也不通：网络恢复后 ${r === null ? '一直没有' : `${r.toFixed(1)} 秒`}字幕回来（新连接）`);
    }
    clearInterval(speak2);
    await sleep(3000);
    check('连接悄悄断了：网络恢复后 4 秒内字幕回来', recov.every((r) => r !== null && r <= 4), recov.map((r) => (r === null ? '—' : `${r.toFixed(1)} 秒`)).join('、'));

    // ---------- 3. 服务器重启时讲员还在讲（控制端把这几句攒着，重连后一起补发） ----------
    lines.push('【3】服务器重启时讲员还在讲（控制端把这几句攒着，重连后一起补发）');
    const speak3 = setInterval(() => cap.say(), EVERY_MS);
    await sleep(6000);
    server.kill('SIGKILL');
    const killedAt = cap.n;
    await sleep(9000);
    const queued = cap.queued;
    server = await startServer(logDir, dataDir);
    await sleep(14000);
    clearInterval(speak3);
    await sleep(6000);
    const recs3 = await page.evaluate(() => window.__rv);
    const seen3 = new Map(recs3.map((r) => [numOf(r.text), r]));
    const flushed = [...Array(queued).keys()].map((i) => killedAt + 1 + i);
    const lost3 = flushed.filter((n) => !seen3.has(n));
    // 补发的这几句：晚得最多的直接整块出现，最新的一条逐词出
    const fl = flushed.filter((n) => seen3.has(n)).map((n) => seen3.get(n));
    const flAnimated = fl.map((r) => r.steps >= 3);
    lines.push(`  服务器停了 9 秒多：这期间讲了 ${queued} 句（控制端攒着），重启后补发；大屏上出现 ${fl.length} 句，逐词出的：${flAnimated.map((a, i) => `#${flushed[i]}${a ? '逐词' : '整块'}`).join(' ')}`);
    check('服务器重启时讲的那几句：重启后一条不丢', queued > 0 && lost3.length === 0, lost3.length ? `没上大屏 #${lost3.join(' #')}` : `${queued} 句都上了大屏`);
    check('补发的那几句不再一下子刷出来：晚了很久的整块出现，只有最新的一两条逐词出', fl.length >= 2 && flAnimated.filter(Boolean).length <= 2 && !flAnimated[0], flAnimated.map((a) => (a ? '逐词' : '整块')).join(' '));
    check('服务器重启后字幕顺序不乱', increasing(await shownNums()));

    // ---------- 4. 只有回来的路慢（大屏 → 服务器晚 3~8 秒，发过去的路正常） ----------
    lines.push('【4】只有回来的路慢（大屏 → 服务器晚 3~8 秒；服务器 → 大屏正常）');
    await sleep(3000);
    const sock4 = sockNo;
    network.delayFn = (dir) => (dir === 'up' ? 3000 + Math.random() * 5000 : 40);
    const speak4 = setInterval(() => cap.say(), EVERY_MS);
    const from4 = cap.n + 1;
    await sleep(40000);
    clearInterval(speak4);
    const to4 = cap.n;
    network.delayFn = null;
    await sleep(10000);
    const recs4 = await page.evaluate(() => window.__rv);
    const lat4 = recs4.filter((r) => numOf(r.text) >= from4 && numOf(r.text) <= to4 && producedAt.has(numOf(r.text))).map((r) => r.added - producedAt.get(numOf(r.text)));
    const max4 = lat4.length ? Math.max(...lat4) : null;
    const newSock4 = sockNo - sock4;
    lines.push(`  这 40 秒讲了 ${to4 - from4 + 1} 句，大屏收到 ${lat4.length} 句，最晚的晚了 ${max4 === null ? '—' : `${(max4 / 1000).toFixed(1)} 秒`}；大屏新开连接 ${newSock4} 次`);
    check('只有回来的路慢：大屏照常出字（不卡）、连接不断', lat4.length === to4 - from4 + 1 && max4 !== null && max4 < 1500 && newSock4 === 0, `最晚 ${max4 === null ? '—' : (max4 / 1000).toFixed(1)} 秒、新开连接 ${newSock4} 次`);

    // ---------- 5. 发过去的路一直晚 15 秒（比现场最慢的 13 秒还慢） ----------
    lines.push('【5】发过去的路一直晚 15 秒、持续 45 秒（比现场最慢的 13 秒还慢）');
    const sock5 = sockNo;
    const from5 = cap.n + 1;
    const t5 = Date.now();
    network.delayFn = (dir) => (dir === 'down' ? 15000 : 40);
    const speak5 = setInterval(() => cap.say(), EVERY_MS);
    cap.say();
    await sleep(45000);
    network.delayFn = null;
    await sleep(15000);
    clearInterval(speak5);
    const to5 = cap.n;
    await sleep(20000);
    const recs5 = await page.evaluate(() => window.__rv);
    const in5 = recs5.filter((r) => numOf(r.text) >= from5 && numOf(r.text) <= to5);
    const lost5 = [];
    for (let n = from5; n <= to5; n++) if (producedAt.has(n) && !in5.some((r) => numOf(r.text) === n)) lost5.push(n);
    // 慢的那 45 秒里：第一条要在路上走 15 秒（没办法），之后大屏上一直有新字幕（每隔两三秒一条，只是晚 15 秒）
    const during = in5.filter((r) => r.added >= t5 && r.added <= t5 + 45000).sort((a, b) => a.added - b.added);
    const firstWait = during.length ? during[0].added - producedAt.get(numOf(during[0].text)) : null;
    let gap5 = 0;
    for (let i = 1; i < during.length; i++) gap5 = Math.max(gap5, during[i].added - during[i - 1].added);
    const capsOld = frames.filter((f) => f.type === 'caption' && f.at >= t5 + 16000 && f.at <= t5 + 45000 && f.sock <= sock5).length;
    lines.push(`  讲了 ${to5 - from5 + 1} 句；第一条在路上走了 ${firstWait === null ? '—' : `${(firstWait / 1000).toFixed(1)} 秒`}，之后大屏最长 ${(gap5 / 1000).toFixed(1)} 秒没有新字幕；这期间从原来那条连接收到 ${capsOld} 条字幕；新开连接 ${sockNo - sock5} 次`);
    check('网络非常慢：字幕晚到但一直在出（还活着的连接没有被当成断了关掉），一条不丢', lost5.length === 0 && capsOld >= 8 && during.length >= 8 && gap5 < 6000, lost5.length ? `没上大屏 #${lost5.join(' #')}` : `之后最长空白 ${(gap5 / 1000).toFixed(1)} 秒，原来的连接收到 ${capsOld} 条`);
    check('最后字幕顺序也不乱', increasing(await shownNums()));
  } finally {
    console.log(lines.join('\n'));
    const outDir = path.join(__dirname, 'output');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, `netfault-burst-${version}.txt`), `${lines.join('\n')}\n`);
    cap.close();
    await browser.close();
    network.close();
    server.kill('SIGINT');
    await sleep(500);
    for (const d of [logDir, dataDir]) fs.rmSync(d, { recursive: true, force: true });
  }
}

// ---------------- 主程序 ----------------

async function main() {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'livespeak-netfault-logs-'));
  const dataDir = makeTempDataDir({ from: path.join(ROOT, 'data') });
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  console.log(`大屏网络断线模拟：${version}（${ROOT}）${QUICK ? ' --quick' : ''}`);
  const server = await startServer(logDir, dataDir);
  const network = new FaultyNetwork(PORT);
  await network.listen(PROXY_PORT);

  const produced = []; // 服务器发出的字幕 { id, at }
  const cap = captureClient((msg, at) => produced.push({ id: msg.id, boot: msg.boot, at }));

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 360 } });
  const got = []; // 大屏收到的字幕 { id, at, replay }
  let sockets = 0;
  const socketTimes = [];
  page.on('websocket', (ws) => {
    sockets++;
    socketTimes.push(Date.now());
    ws.on('framereceived', (f) => {
      let msg;
      try {
        msg = JSON.parse(f.payload);
      } catch {
        return;
      }
      if (msg.type === 'caption') got.push({ id: msg.id, boot: msg.boot, at: Date.now(), replay: Boolean(msg.replay) });
    });
  });
  await page.goto(`http://127.0.0.1:${PROXY_PORT}/display.html`);
  await sleep(1500);

  const start = Date.now();
  const sec = (t) => ((t - start) / 1000).toFixed(1);
  const windows = [];
  const pending = [...PLAN];
  const speak = setInterval(() => {
    if (Date.now() - start < SPEAK_S * 1000) cap.say();
  }, EVERY_MS);
  cap.say();
  while (Date.now() - start < SPEAK_S * 1000) {
    const t = (Date.now() - start) / 1000;
    while (pending.length && t >= pending[0].at) {
      const f = pending.shift();
      if (f.stall) network.stall(f.stall * 1000);
      if (f.slow) network.slow(f.slow * 1000);
      windows.push({ ...f, from: Date.now(), to: Date.now() + (f.stall || f.slow) * 1000 });
    }
    await sleep(100);
  }
  clearInterval(speak);
  await sleep(12000); // 最后一句也到大屏

  // ---------- 结果 ----------
  const first = new Map(); // 大屏第一次收到每条字幕
  for (const g of got) if (!first.has(g.id)) first.set(g.id, g);
  const lost = produced.filter((p) => !first.has(p.id));
  // 没断网时发出的字幕，到大屏晚了多久（断网时发出的，要等网络恢复才到，不算）
  const inStall = (t) => windows.some((w) => w.stall && t >= w.from - 2000 && t < w.to);
  const late = produced.filter((p) => first.has(p.id) && !inStall(p.at)).map((p) => first.get(p.id).at - p.at);
  late.sort((a, b) => a - b);
  const pct = (q) => (late.length ? late[Math.min(late.length - 1, Math.floor(q * late.length))] : 0);
  const lines = [];
  lines.push(`服务器发出 ${produced.length} 条字幕；大屏收到 ${first.size} 条（其中重连后补上的 ${[...first.values()].filter((g) => g.replay).length} 条）；大屏连了 ${sockets} 次`);
  lines.push(`一直没上大屏：${lost.length} 条${lost.length ? `（#${lost.map((p) => p.id).join(', #')}）` : ''}`);
  lines.push(`没断网时字幕到大屏比服务器发出晚：中位 ${(pct(0.5) / 1000).toFixed(1)} 秒，九成 ${(pct(0.9) / 1000).toFixed(1)} 秒，最长 ${(late.length ? late[late.length - 1] / 1000 : 0).toFixed(1)} 秒`);
  for (const w of windows) {
    const inWin = produced.filter((p) => p.at >= w.from && p.at < w.to);
    const lostIn = inWin.filter((p) => !first.has(p.id)).length;
    if (w.stall) {
      // 大屏空白：断网前最后收到字幕 → 网络恢复后第一次收到字幕
      const before = got.filter((g) => g.at <= w.from).pop();
      const after = got.find((g) => g.at >= w.to);
      const back = after ? (after.at - w.to) / 1000 : null;
      const blank = after && before ? (after.at - before.at) / 1000 : null;
      lines.push(`· ${sec(w.from)}s ${w.label}：这段时间发出 ${inWin.length} 条，没上大屏 ${lostIn} 条；网络恢复后 ${back === null ? '一直没有' : `${back.toFixed(1)} 秒`}字幕回来；大屏空白 ${blank === null ? '—' : `${blank.toFixed(1)} 秒`}`);
    } else {
      const ts = got.filter((g) => g.at >= w.from && g.at <= w.to + 8000).map((g) => g.at);
      let m = 0;
      for (let i = 1; i < ts.length; i++) m = Math.max(m, ts[i] - ts[i - 1]);
      const recon = socketTimes.filter((t) => t >= w.from && t <= w.to + 8000).length;
      lines.push(`· ${sec(w.from)}s ${w.label}：这段时间发出 ${inWin.length} 条，没上大屏 ${lostIn} 条；大屏最长 ${(m / 1000).toFixed(1)} 秒没收到新字幕；${recon ? `断线重连 ${recon} 次` : '没有断线'}`);
    }
  }
  console.log(lines.join('\n'));
  const outDir = path.join(__dirname, 'output');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `netfault-${version}${QUICK ? '-quick' : ''}.txt`), `${lines.join('\n')}\n`);

  cap.close();
  await browser.close();
  network.close();
  server.kill('SIGINT');
  await sleep(500);
  for (const d of [logDir, dataDir]) fs.rmSync(d, { recursive: true, force: true });
  process.exit(lost.length ? 1 : 0);
}

(EXTRA ? extraScenarios().then(() => process.exit(process.exitCode || 0)) : BURST ? burstScenarios().then(() => process.exit(process.exitCode || 0)) : main()).catch((e) => {
  console.error(e);
  process.exit(2);
});
