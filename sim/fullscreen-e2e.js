#!/usr/bin/env node
/**
 * 全屏字幕（4.11）的端到端测试（开发用，可选）：
 *   一、浏览器里的大屏网页 display.html?full=1：默认纯黑、粗体，没有"小窗"按钮；控制端能单独给它调字号、"标出来"；
 *       服务器升级了（版本变了）会自动刷新一次，不会来回刷新
 *   二、真的打开桌面小程序（Electron）的"全屏字幕"窗口：放在第二个屏幕上、整屏、永远在最上层；控制端"换屏幕"；
 *       那个屏幕拔掉了先藏起来、接回来自动放回去；只有一个屏幕时不整屏盖住；服务器地址"没响应"时 10 秒内显示连接页
 *   （测试环境只有一个虚拟屏幕：把它当成左右两个屏幕，告诉小程序有两个屏幕。
 *    Windows、Mac 上：告诉小程序左边还有一个主屏幕，真的那个屏幕就成了"第二个屏幕"，整屏盖住的是它）
 *
 * 需要 playwright；Linux 上要有图形界面：xvfb-run -a -s "-screen 0 3200x1080x24" node sim/fullscreen-e2e.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

let chromium;
let electron;
try {
  ({ chromium, _electron: electron } = require('playwright'));
} catch {
  console.error('需要先安装 playwright：npm i -D playwright');
  process.exit(1);
}
const WebSocket = require('ws');
const { ensureElectron } = require('../overlay/launch');
const { makeTempDataDir } = require('./tempData');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'overlay', 'app');
const OUT = path.join(__dirname, 'output');
const PORT = Number(process.env.E2E_PORT || 3196);
const DATA_DIR = makeTempDataDir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REAL = process.platform !== 'linux'; // 真的 Windows / Mac
const { centeredBounds } = require('../overlay/app/screens');
let LEFT = { id: 11, bounds: { x: 0, y: 0, width: 1600, height: 1080 }, workArea: { x: 0, y: 0, width: 1600, height: 1040 }, scaleFactor: 1 };
let RIGHT = { id: 22, bounds: { x: 1600, y: 0, width: 1600, height: 1080 }, workArea: { x: 1600, y: 0, width: 1600, height: 1080 }, scaleFactor: 1 };

const results = [];
function check(name, ok, detail = '') {
  results.push(`${ok ? '✔' : '✘'} ${name}${detail ? `：${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
}

function startServer(logDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, TRANSLATION_PROVIDER: 'mock', TRANSLATION_FALLBACK: 'none', MOCK_LATENCY_MS: '50', PORT: String(PORT), LOG_DIR: logDir, DATA_DIR },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('讲道实时翻译已启动')) resolve(child);
    });
    child.on('exit', (code) => reject(new Error(`服务器启动失败 (${code}): ${out}`)));
  });
}

/** 假的控制端：收状态（大屏列表），发字幕、发"控制某一块大屏"的命令 */
function controlClient() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  const c = { status: null, n: 0 };
  ws.on('open', () => ws.send(JSON.stringify({ type: 'register', role: 'capture', sessionId: 'fs-e2e' })));
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'status') c.status = m;
  });
  c.ready = new Promise((r) => ws.on('open', r));
  c.say = (text) => {
    c.n++;
    ws.send(JSON.stringify({ type: 'asr', sessionId: 'fs-e2e', utteranceId: c.n, text, final: true, engine: 'azure' }));
  };
  c.cmd = (id, cmd) => ws.send(JSON.stringify({ type: 'display-cmd', id, cmd }));
  c.list = () => (c.status && c.status.displayList) || [];
  c.close = () => ws.close();
  return c;
}

async function waitFor(fn, ms = 8000, step = 100) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(step);
  }
}

// ---------------- 一、浏览器里的大屏网页 ----------------
async function browserPart(ctl) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
    await page.goto(`http://localhost:${PORT}/display.html?full=1&name=${encodeURIComponent('左屏')}`);
    await sleep(800);
    const look = await page.evaluate(() => ({
      cls: document.documentElement.className,
      look: window.__display.look(),
      bg: getComputedStyle(document.getElementById('stage')).backgroundColor,
      pip: getComputedStyle(document.querySelector('[data-act="pip"]')).display,
      fullscreen: getComputedStyle(document.querySelector('[data-act="fullscreen"]')).display,
      move: getComputedStyle(document.querySelector('[data-act="move"]')).display,
    }));
    check('浏览器打开 ?full=1：默认纯黑、粗体', look.look.theme === 'black' && look.look.bold === true && look.bg === 'rgb(0, 0, 0)', `${look.look.theme}，粗体 ${look.look.bold}，背景 ${look.bg}`);
    check('浏览器打开 ?full=1：没有"小窗"按钮，有"全屏"按钮，没有"换屏幕"（那是桌面小程序才有的）', look.pip === 'none' && look.fullscreen !== 'none' && look.move === 'none', JSON.stringify({ pip: look.pip, fullscreen: look.fullscreen, move: look.move }));

    const item = await waitFor(() => ctl.list().find((d) => d.name === '左屏'), 5000);
    check('控制端的大屏列表里有它（名字、种类）', Boolean(item) && item.kind === 'full' && item.app === false, JSON.stringify(item || ctl.list()));
    if (item) {
      ctl.say('我们今天要一起来看神的话语。');
      await sleep(1500);
      const fs0 = await page.evaluate(() => window.__display.state().fs);
      ctl.cmd(item.id, 'bigger');
      const fs1 = await waitFor(async () => {
        const v = await page.evaluate(() => window.__display.state().fs);
        return v > fs0 + 0.5 ? v : 0;
      }, 4000);
      check('控制端点这一块的 A+：只有它的字变大', fs1 > fs0, `${fs0.toFixed(1)} → ${(fs1 || fs0).toFixed(1)} 像素`);
      ctl.cmd(item.id, 'identify');
      const ident = await waitFor(() => page.evaluate(() => {
        const t = document.getElementById('toast');
        return t.classList.contains('big') && t.classList.contains('on') ? t.textContent : '';
      }), 3000);
      check('控制端点"标出来"：屏幕中间大大地显示它是哪一块', ident === '这是：左屏', ident || '没有显示');
      await page.screenshot({ path: path.join(OUT, 'fullscreen-browser.png') });
    }

    // 服务器升级（版本变了）：自动刷新一次；刷新以后不会再刷新
    const p2 = await browser.newPage({ viewport: { width: 800, height: 450 } });
    let regs = 0;
    let lastReg = null;
    let version = '9.0.0';
    await p2.routeWebSocket(/.*/, (ws) => {
      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (msg.type !== 'register') return;
        regs++;
        lastReg = msg;
        ws.send(JSON.stringify({ type: 'hello', version, boot: 'b1' }));
      });
    });
    let loads = 0;
    p2.on('load', () => loads++);
    await p2.goto(`http://localhost:${PORT}/display.html`);
    await waitFor(() => regs >= 1, 5000);
    check('大屏网页连上时告诉服务器：哪一种、编号（重连不变）、是不是桌面小程序', lastReg && lastReg.kind === 'page' && /^[a-z0-9]{6,20}$/.test(lastReg.cid) && lastReg.app === false, JSON.stringify(lastReg && { kind: lastReg.kind, cid: lastReg.cid, app: lastReg.app }));
    const cid1 = lastReg && lastReg.cid;
    // 服务器"重启成了新版本"：断开，新版本的服务器发来 hello
    version = '9.1.0';
    await p2.evaluate(() => window.__display && 0);
    const before = loads;
    await p2.routeWebSocket(/.*/, (ws) => {
      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (msg.type !== 'register') return;
        regs++;
        lastReg = msg;
        ws.send(JSON.stringify({ type: 'hello', version, boot: 'b2' }));
      });
    });
    // 让网页觉得连接断了（12 秒没消息会自己重连；这里直接重新连）
    await p2.evaluate(() => window.dispatchEvent(new Event('online')));
    await sleep(500);
    // 'online' 只在连接好几秒没消息时才重连：等它自己发现（最多 14 秒）
    const reloaded = await waitFor(() => loads > before, 20000, 250);
    check('服务器升级了（版本变了）：大屏网页自动刷新一次，用上新的网页', Boolean(reloaded), `刷新了 ${loads - before} 次`);
    await sleep(3000);
    check('刷新以后不会再刷新（不会来回刷新）', loads - before === 1, `一共刷新 ${loads - before} 次`);
    check('刷新以后编号不变（控制端还认得出是同一块）', lastReg && lastReg.cid === cid1, `${cid1} → ${lastReg && lastReg.cid}`);
  } finally {
    await browser.close();
  }
}

// ---------------- 二、桌面小程序的全屏字幕窗口 ----------------
async function electronPart(ctl) {
  if (process.platform === 'linux' && !process.env.DISPLAY) {
    check('桌面小程序：需要图形界面（xvfb-run）', false);
    return;
  }
  const bin = await ensureElectron();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fullscreen-e2e-'));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), APPDATA: path.join(home, 'AppData') };
  const extra = process.platform === 'linux' && process.getuid && process.getuid() === 0 ? ['--no-sandbox'] : [];
  const app = await electron.launch({ executablePath: bin, args: [...extra, APP, '--reset', '--server', `localhost:${PORT}`], env });
  const hang = net.createServer(() => {}); // 收下连接，但是什么都不回（像地址被一台不回应的设备占了）
  await new Promise((r) => hang.listen(0, '127.0.0.1', r));
  try {
    await app.firstWindow();
    if (REAL) {
      RIGHT = await app.evaluate(({ screen }) => { const d = screen.getPrimaryDisplay(); return { id: d.id, bounds: d.bounds, workArea: d.workArea, scaleFactor: d.scaleFactor }; });
      LEFT = { ...LEFT, bounds: { ...LEFT.bounds, x: -1600 }, workArea: { ...LEFT.workArea, x: -1600 } };
    }
    const setDisplays = (ds) =>
      app.evaluate(({ screen }, list) => {
        screen.getAllDisplays = () => list;
        screen.getPrimaryDisplay = () => list[0];
      }, ds);
    const emit = (...argv) => app.evaluate(({ app: a }, args) => a.emit('second-instance', {}, ['electron', ...args]), argv);
    const fullInfo = () =>
      app.evaluate(({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows().find((x) => /full=1|kind=full/.test(x.webContents.getURL()));
        return w ? { bounds: w.getBounds(), visible: w.isVisible(), top: w.isAlwaysOnTop(), url: w.webContents.getURL() } : null;
      });
    const savedState = async () => JSON.parse(fs.readFileSync(path.join(await app.evaluate(({ app: a }) => a.getPath('userData')), 'state.json'), 'utf8'));
    const fullPage = async () => (await waitFor(() => app.windows().find((p) => /full=1/.test(p.url())), 8000)) || null;

    await setDisplays([LEFT, RIGHT]);
    await emit('--full');
    let info = await waitFor(async () => {
      const i = await fullInfo();
      return i && i.visible && /display\.html\?full=1/.test(i.url) ? i : null;
    }, 10000);
    check('打开全屏字幕：放在第二个屏幕上、整屏、永远在最上层', Boolean(info) && JSON.stringify(info.bounds) === JSON.stringify(RIGHT.bounds) && info.top, info ? JSON.stringify(info.bounds) : '没有打开');
    const page = await fullPage();
    const size = page ? await page.evaluate(() => [innerWidth, innerHeight]) : [];
    check('网页正好是整块屏幕那么大（不会伸到旁边的屏幕上）', size[0] === RIGHT.bounds.width && size[1] === RIGHT.bounds.height, `${size.join('×')}，屏幕 ${RIGHT.bounds.width}×${RIGHT.bounds.height}`);
    const ui = page
      ? await page.evaluate(() => ({
          cls: document.documentElement.className,
          look: window.__display.look(),
          tools: [...document.querySelectorAll('.toolbar [data-act]')].filter((b) => getComputedStyle(b).display !== 'none').map((b) => b.dataset.act),
        }))
      : null;
    check('全屏字幕的样子：纯黑、粗体；工具栏有"换屏幕"和关闭，没有"小窗""全屏"', ui && ui.look.theme === 'black' && ui.look.bold && ui.tools.includes('move') && ui.tools.includes('quit-full') && !ui.tools.includes('pip') && !ui.tools.includes('fullscreen'), ui ? ui.tools.join(' / ') : '');

    ctl.say('所以我们的平安不是从环境来的，而是从祂来的。');
    await sleep(2500);
    const shown = page ? await page.evaluate(() => [...document.querySelectorAll('.w.on')].map((w) => w.textContent).join(' ')) : '';
    check('全屏字幕里显示字幕', /paz/.test(shown) && shown.length > 15, shown.slice(0, 60));
    if (page) await page.screenshot({ path: path.join(OUT, 'fullscreen-app.png') });

    const item = await waitFor(() => ctl.list().find((d) => d.kind === 'full' && d.app), 5000);
    check('控制端的大屏列表里：全屏字幕（桌面小程序，能换屏幕）', Boolean(item), JSON.stringify(ctl.list()));
    if (item && REAL) {
      const saved = await savedState();
      check('记住放在哪个屏幕', saved.full && saved.full.id === RIGHT.id, JSON.stringify(saved.full));
    } else if (item) {
      ctl.cmd(item.id, 'move');
      info = await waitFor(async () => {
        const i = await fullInfo();
        return i && i.bounds.x === LEFT.bounds.x ? i : null;
      }, 5000);
      check('控制端点"换屏幕"：换到下一个屏幕', Boolean(info), info ? JSON.stringify(info.bounds) : '没有换');
      ctl.cmd(item.id, 'move');
      info = await waitFor(async () => {
        const i = await fullInfo();
        return i && i.bounds.x === RIGHT.bounds.x ? i : null;
      }, 5000);
      check('再点一次：换回原来的屏幕', Boolean(info));
      await sleep(600);
      const saved = await savedState();
      check('记住放在哪个屏幕', saved.full && saved.full.id === RIGHT.id, JSON.stringify(saved.full));
    }

    // 那个屏幕拔掉了：藏起来；接回来：自动放回去
    await setDisplays([LEFT]);
    await app.evaluate(({ screen }) => screen.emit('display-removed', {}, {}));
    info = await waitFor(async () => {
      const i = await fullInfo();
      return i && !i.visible ? i : null;
    }, 3000);
    check('放字幕的屏幕拔掉了：全屏字幕先藏起来（不会跑到操作的人的屏幕上）', Boolean(info));
    await setDisplays([LEFT, RIGHT]);
    await app.evaluate(({ screen }) => screen.emit('display-added', {}, {}));
    info = await waitFor(async () => {
      const i = await fullInfo();
      return i && i.visible && i.bounds.x === RIGHT.bounds.x ? i : null;
    }, 3000);
    check('屏幕接回来了：自动放回去', Boolean(info), info ? JSON.stringify(info.bounds) : '');

    // 服务器地址"没响应"：10 秒内显示连接页（以前窗口一直出不来，像打不开一样）
    const t0 = Date.now();
    await emit('--server', `127.0.0.1:${hang.address().port}`, '--full');
    info = await waitFor(async () => {
      const i = await fullInfo();
      return i && /connect\.html/.test(i.url) ? i : null;
    }, 15000, 200);
    const took = Date.now() - t0;
    check('服务器地址没响应：十几秒内显示连接页（全屏的样子），不会一直空着', Boolean(info) && /kind=full/.test(info.url) && took < 14000, `${(took / 1000).toFixed(1)} 秒`);
    const overlayConnect = await waitFor(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => /connect\.html/.test(w.webContents.getURL()) && !/kind=full/.test(w.webContents.getURL()))), 4000);
    check('字幕浮窗也一样显示连接页', overlayConnect);
    const cpage = app.windows().find((p) => /connect\.html.*kind=full/.test(p.url()));
    if (cpage) await cpage.screenshot({ path: path.join(OUT, 'fullscreen-connect.png') });
    await emit('--server', `localhost:${PORT}`);
    info = await waitFor(async () => {
      const i = await fullInfo();
      return i && /display\.html\?full=1/.test(i.url) ? i : null;
    }, 12000);
    check('改回正确的地址：两个窗口都马上连上', Boolean(info));

    // 只有一个屏幕：不整屏盖住（放在中间），提示接好第二个屏幕
    await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows().find((x) => /full=1/.test(x.webContents.getURL()));
      if (w) w.close();
    });
    await sleep(500);
    const only = REAL ? RIGHT : LEFT;
    await setDisplays([only]);
    await emit('--full');
    info = await waitFor(async () => {
      const i = await fullInfo();
      return i && i.visible ? i : null;
    }, 8000);
    const single = info && JSON.stringify(info.bounds) === JSON.stringify(centeredBounds(only)) && !info.top;
    check('只有一个屏幕：放在屏幕中间、不整屏盖住、不压在别的窗口上面', single, info ? JSON.stringify(info.bounds) : '');
    const p3 = await fullPage();
    const hint = p3 ? await waitFor(() => p3.evaluate(() => (document.getElementById('toast').classList.contains('on') ? document.getElementById('toast').textContent : '')), 5000) : '';
    check('只有一个屏幕：提示接好第二个屏幕', /只找到一个屏幕/.test(hint || ''), hint);
    await setDisplays([LEFT, RIGHT]);
    await app.evaluate(({ screen }) => screen.emit('display-added', {}, {}));
    info = await waitFor(async () => {
      const i = await fullInfo();
      return i && i.bounds.x === RIGHT.bounds.x && i.bounds.width === RIGHT.bounds.width && i.top ? i : null;
    }, 4000);
    check('接好第二个屏幕：自动换过去、整屏', Boolean(info), info ? JSON.stringify(info.bounds) : '');
  } finally {
    hang.close();
    await app.close().catch(() => {});
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fullscreen-e2e-logs-'));
  const server = await startServer(logDir);
  const ctl = controlClient();
  await ctl.ready;
  try {
    await browserPart(ctl);
    await electronPart(ctl);
  } finally {
    ctl.close();
    server.kill();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
  console.log(results.join('\n'));
  console.log(`截图：${path.relative(ROOT, OUT)}/fullscreen-*.png`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
