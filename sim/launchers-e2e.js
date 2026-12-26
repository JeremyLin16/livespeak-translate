#!/usr/bin/env node
/**
 * 真机测试：在一台真的 Windows / Mac 上，照着使用者的步骤把字幕浮窗、全屏字幕打开一遍。
 *
 *   Windows：双击「启动.bat」「字幕浮窗.bat」「字幕全屏.bat」，再从控制端打开
 *   Mac：    npm start；终端里粘贴 curl … | bash；双击桌面上的两个图标；双击「字幕浮窗.command」「字幕全屏.command」
 *
 * 每打开一次都检查：服务器看到它连上了、字真的画在屏幕上（截图里数得出来）、能盖在全屏的网页（当作放映中的 PPT）上面。
 * 结果和截图写进 sim/output/launchers-<系统>.html。
 *
 * 会写 .env、占用 3000 端口、关掉所有 Electron 窗口，所以只在 GitHub 的机器上运行：
 *   仓库的 Actions 页 → 真机测试 → Run workflow（见 .github/workflows/desktop.yml）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn, spawnSync: spawnSyncRaw } = require('child_process');
const WebSocket = require('ws');
const { azureRows } = require('./demoSermon');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'output');
const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const BASE = 'http://localhost:3000';
const HOME = os.homedir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 小命令最多等一分钟：真机上偶尔会有东西弹出来、卡在那里 */
function spawnSync(cmd, args, o = {}) {
  const r = spawnSyncRaw(cmd, args, { timeout: 60000, ...o });
  if (r.error && r.error.code === 'ETIMEDOUT') console.log(`（${cmd} ${args.slice(0, 4).join(' ')} 一分钟没有结束，不等了）`);
  return r;
}

const results = [];
const shots = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? '✔' : '✘'} ${name}${detail ? `：${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
}
async function waitFor(fn, ms, step = 300) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
}

/** 运行一个命令，等它结束（到时间没结束就不等了），收下它写出来的字 */
function run(cmd, args, { ms = 240000, cwd = ROOT, verbatim = false } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let out = '';
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: verbatim });
    const done = (code) => {
      clearTimeout(timer);
      resolve({ code, out, ms: Date.now() - t0 });
    };
    const timer = setTimeout(() => done('没有结束'), ms);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (e) => { out += e.message; done('打不开'); });
    child.on('exit', (code) => setTimeout(() => done(code), 200)); // 浮窗自己还开着、拿着管道：不等管道关
  });
}
const tail = (s, n = 400) => String(s).replace(/\r[^\n]*下载中[^\r\n]*/g, '').trim().slice(-n);

const overlay = () => fetch(`${BASE}/api/overlay`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json());
const opened = (kind, ms = 45000) => waitFor(async () => (await overlay())[kind === 'full' ? 'fullConnected' : 'connected'] >= 1, ms);

/** 双击一个 .bat（像资源管理器那样，有自己的黑窗口）；wait：等它自己关掉，收下写出来的字 */
function doubleClickBat(name, wait) {
  const file = path.join(ROOT, name);
  if (wait) return run('cmd.exe', ['/d', '/s', '/c', `""${file}""`], { verbatim: true });
  spawn('cmd.exe', ['/d', '/s', '/c', `"start "" "${file}""`], { cwd: HOME, stdio: 'ignore', detached: true, windowsVerbatimArguments: true }).unref();
  return Promise.resolve({ code: 0, out: '', ms: 0 });
}

async function closeWindows() {
  if (WIN) spawnSync('taskkill', ['/F', '/T', '/IM', 'electron.exe'], { stdio: 'ignore' });
  else spawnSync('pkill', ['-f', MAC ? 'MacOS/Electron' : 'overlay/.electron'], { stdio: 'ignore' });
  await waitFor(async () => { const o = await overlay(); return !o.connected && !o.fullConnected; }, 15000);
  await sleep(1000);
}

// ---------------- 截图、数像素 ----------------

function screenshot(file, screenNo = 1) {
  if (WIN) {
    const ps = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $m=New-Object System.Drawing.Bitmap $b.Width,$b.Height; [System.Drawing.Graphics]::FromImage($m).CopyFromScreen($b.Left,$b.Top,0,0,$m.Size); $m.Save('${file}')`;
    return spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  }
  if (MAC) return spawnSync('screencapture', ['-x', '-D', String(screenNo), '-t', 'png', file], { encoding: 'utf8' });
  return spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'x11grab', '-i', process.env.DISPLAY, '-frames:v', '1', file], { encoding: 'utf8' });
}

/** 最简单的 PNG 解码（8 / 16 位的 RGB、RGBA，不隔行）→ { width, height, at(x, y) → [r, g, b] } */
function readPng(file) {
  const b = fs.readFileSync(file);
  let p = 8;
  let h = null;
  const parts = [];
  while (p < b.length) {
    const len = b.readUInt32BE(p);
    const type = b.toString('latin1', p + 4, p + 8);
    const data = b.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') h = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] };
    else if (type === 'IDAT') parts.push(data);
    p += len + 12;
  }
  if (![2, 6].includes(h.color) || h.interlace) throw new Error(`看不懂的 PNG：${JSON.stringify(h)}`);
  const step = h.depth / 8;
  const bpp = (h.color === 6 ? 4 : 3) * step;
  const stride = h.width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const px = Buffer.alloc(stride * h.height);
  for (let y = 0; y < h.height; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const u = y ? px[(y - 1) * stride + x] : 0;
      const c = y && x >= bpp ? px[(y - 1) * stride + x - bpp] : 0;
      let add = 0;
      if (f === 1) add = a;
      else if (f === 2) add = u;
      else if (f === 3) add = (a + u) >> 1;
      else if (f === 4) {
        const q = a + u - c;
        const [pa, pb, pc] = [Math.abs(q - a), Math.abs(q - u), Math.abs(q - c)];
        add = pa <= pb && pa <= pc ? a : pb <= pc ? u : c;
      }
      px[y * stride + x] = (v + add) & 255;
    }
  }
  return { width: h.width, height: h.height, at: (x, y) => [0, 1, 2].map((i) => px[y * stride + x * bpp + i * step]) };
}

/** 屏幕上这一块（0~1 的比例）里：深色的底占多少、亮的字占多少 */
function look(img, [x0, y0, x1, y1]) {
  let n = 0;
  let dark = 0;
  let bright = 0;
  for (let y = Math.floor(y0 * img.height); y < y1 * img.height; y += 2) {
    for (let x = Math.floor(x0 * img.width); x < x1 * img.width; x += 2) {
      const [r, g, b] = img.at(x, y);
      n++;
      if (Math.max(r, g, b) < 100) dark++;
      else if (Math.min(r, g, b) > 150) bright++; // 前面几句是灰的，最新的一句是白的
    }
  }
  return { dark: dark / n, bright: bright / n };
}
const pct = (v) => `${(v * 100).toFixed(1)}%`;

/** 截一张图，记进报告；region：检查这一块里有没有深色的底和亮的字 */
async function shoot(title, region, screenNo = 1) {
  const file = path.join(OUT, `launchers-${shots.length + 1}.png`);
  const r = screenshot(file, screenNo);
  if (!fs.existsSync(file)) {
    check(`截图：${title}`, false, tail(r.stderr || r.error || '没有截到'));
    return;
  }
  shots.push({ title, file });
  if (!region) return;
  try {
    const img = readPng(file);
    const v = look(img, region);
    check(`${title}：字画在屏幕上`, v.dark > 0.5 && v.bright > 0.004 && v.bright < 0.5, `深色的底 ${pct(v.dark)}，亮的字 ${pct(v.bright)}（屏幕 ${img.width}×${img.height}）`);
  } catch (e) {
    check(`${title}：字画在屏幕上`, false, e.message);
  }
}
// 浮窗默认在主屏幕下方、占八成多宽；只有一个屏幕时，全屏字幕在正中间、占六成
const OVERLAY_AT = [0.12, 0.76, 0.88, 0.94];
const FULL_AT = [0.25, 0.25, 0.75, 0.75];
const WHOLE = [0, 0, 1, 1];

// ---------------- 假的控制端：放几句示范讲道 ----------------

function control() {
  const ws = new WebSocket('ws://127.0.0.1:3000');
  const c = { status: null, n: 0 };
  c.ready = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.on('open', () => ws.send(JSON.stringify({ type: 'register', role: 'capture', sessionId: 'launchers' })));
  ws.on('message', (raw) => { const m = JSON.parse(raw.toString()); if (m.type === 'status') c.status = m; });
  const lines = azureRows().filter((r) => r.final).map((r) => r.text);
  c.say = async (count) => {
    for (let i = 0; i < count; i++) {
      ws.send(JSON.stringify({ type: 'asr', sessionId: 'launchers', engine: 'azure', utteranceId: ++c.n, text: lines[(c.n - 1) % lines.length], final: true }));
      await sleep(1500);
    }
    await sleep(2500);
  };
  c.close = () => ws.close();
  return c;
}

/** 全屏放映中的 PPT（浅色背景）：浮窗要盖在它上面。Mac 上是单独一个全屏的桌面空间，和 PowerPoint、Keynote 放映时一样 */
let slide = null;
async function openSlide() {
  const dir = path.join(OUT, 'slide');
  fs.mkdirSync(dir, { recursive: true });
  const html = path.join(dir, 'index.html');
  fs.writeFileSync(html, '<!doctype html><meta charset="utf-8"><title>PPT</title><body style="margin:0;height:100vh;background:#f6e7c8;display:grid;place-items:center;font:700 9vw sans-serif;color:#8a4b12">PPT</body>');
  let exe;
  let args;
  if (WIN) {
    exe = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean).map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe')).find((f) => fs.existsSync(f));
    args = [`--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), 'slide-'))}`, '--no-first-run', '--no-default-browser-check', '--start-fullscreen', '--new-window', `file:///${html.replace(/\\/g, '/')}`];
  } else {
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"slide","main":"main.js"}');
    fs.writeFileSync(path.join(dir, 'main.js'), `const { app, BrowserWindow } = require('electron');
app.setPath('userData', require('path').join(app.getPath('temp'), 'slide-app'));
app.whenReady().then(() => { const w = new BrowserWindow({ width: 900, height: 600, backgroundColor: '#f6e7c8' }); w.loadFile('index.html'); setTimeout(() => w.setFullScreen(true), 1500); });`);
    const base = path.join(HOME, 'Library', 'Application Support', 'livespeak-overlay-app');
    const v = fs.existsSync(base) && fs.readdirSync(base).find((f) => /^electron-v/.test(f) && !/\.(tmp|part)$/.test(f));
    exe = v && path.join(base, v, 'Electron.app', 'Contents', 'MacOS', 'Electron');
    args = [dir];
  }
  if (!exe) return false;
  slide = spawn(exe, args, { stdio: 'ignore', detached: true });
  slide.unref();
  await sleep(9000);
  const shot = path.join(OUT, 'slide.png');
  screenshot(shot);
  const top = fs.existsSync(shot) ? look(readPng(shot), [0.02, 0.02, 0.98, 0.3]).bright : 0;
  check('全屏放映（当作 PPT）盖住了整个屏幕', top > 0.9, pct(top));
  return true;
}
async function closeSlide() {
  if (!slide) return;
  if (WIN) spawnSync('taskkill', ['/F', '/T', '/PID', String(slide.pid)], { stdio: 'ignore' });
  else slide.kill('SIGKILL');
  slide = null;
  await sleep(4000);
}

/** Mac：造一个真的第二屏幕（见 mac-second-screen.m）；造不出来返回 null */
async function secondScreen() {
  const bin = path.join(os.tmpdir(), 'second-screen');
  if (!fs.existsSync(bin)) {
    const cc = spawnSync('clang', ['-fobjc-arc', '-framework', 'Foundation', '-framework', 'CoreGraphics', path.join(__dirname, 'mac-second-screen.m'), '-o', bin], { encoding: 'utf8' });
    if (cc.status !== 0) { console.log(cc.stderr); return null; }
  }
  const child = spawn(bin, [], { stdio: ['ignore', 'pipe', 'inherit'] });
  const said = await new Promise((resolve) => { child.stdout.once('data', (d) => resolve(String(d).trim())); child.once('exit', () => resolve('')); setTimeout(() => resolve(''), 15000); });
  console.log(`第二屏幕：${said || '造不出来'}`);
  if (!/^display/.test(said)) { child.kill(); return null; }
  await sleep(4000);
  return { unplug: async () => { child.kill('SIGKILL'); await sleep(4000); } };
}

// ---------------- 两种电脑 ----------------

async function startServer() {
  const env = path.join(ROOT, '.env');
  fs.writeFileSync(env, 'TRANSLATION_PROVIDER=mock\nTRANSLATION_FALLBACK=none\nMOCK_SCENARIO=gideon\nMOCK_LATENCY_MS=200\nSPANISH_BIBLE=NVI\n');
  const t0 = Date.now();
  if (WIN) await doubleClickBat('启动.bat');
  else {
    const log = fs.openSync(path.join(OUT, 'server.log'), 'w');
    spawn('npm', ['start'], { cwd: ROOT, stdio: ['ignore', log, log], detached: true }).unref();
  }
  const st = await waitFor(() => fetch(`${BASE}/api/status`).then((r) => r.json()), 120000, 500);
  check(WIN ? '双击「启动.bat」：服务器开起来了' : 'npm start：服务器开起来了', st, st ? `版本 ${st.version}，${((Date.now() - t0) / 1000).toFixed(1)} 秒` : '两分钟了还没有开起来');
  return Boolean(st);
}

async function windows(ctl) {
  let r = await doubleClickBat('字幕浮窗.bat', true);
  check('双击「字幕浮窗.bat」（第一次：自己下载程序）：连上了', (await opened('overlay')) && r.code === 0, `${(r.ms / 1000).toFixed(0)} 秒；${tail(r.out, 200)}`);
  await ctl.say(4);
  await shoot('Windows 字幕浮窗', OVERLAY_AT);
  if (await openSlide()) {
    await ctl.say(3);
    await shoot('浮窗盖在全屏放映的上面', OVERLAY_AT);
  }

  r = await doubleClickBat('字幕全屏.bat', true);
  check('浮窗开着的时候双击「字幕全屏.bat」：全屏字幕也打开了', (await opened('full')) && r.code === 0, tail(r.out, 200));
  await ctl.say(3);
  await shoot('只有一个屏幕：全屏字幕在中间，没有开在别的窗口后面', FULL_AT);
  await closeSlide();

  r = await doubleClickBat('字幕浮窗.bat', true);
  await sleep(3000);
  const o = await overlay();
  check('两个都开着，又双击了一次「字幕浮窗.bat」：没有多开，都还连着', r.code === 0 && o.connected === 1 && o.fullConnected === 1, `浮窗 ${o.connected} 个，全屏字幕 ${o.fullConnected} 个；${tail(r.out, 120)}`);

  await closeWindows();
  const t0 = Date.now();
  r = await doubleClickBat('字幕浮窗.bat', true);
  check('关掉以后再双击一次：不用再下载，马上打开', (await opened('overlay')) && !/下载/.test(r.out), `${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
}

async function mac(ctl) {
  let r = await run('bash', ['-c', `curl -fsSL ${BASE}/overlay/mac | bash`]);
  check('终端里粘贴 curl … | bash（第一次：自己下载程序）：连上了', (await opened('overlay')) && /已经打开/.test(r.out), `${(r.ms / 1000).toFixed(0)} 秒；${tail(r.out, 700)}`);
  await ctl.say(4);
  await shoot('Mac 字幕浮窗', OVERLAY_AT);
  if (await openSlide()) {
    await ctl.say(3);
    await shoot('浮窗盖在全屏放映的上面', OVERLAY_AT);
    await closeSlide();
  }

  for (const [app, kind, title, region] of [
    ['两侧字幕（全屏）.app', 'full', '浮窗开着的时候双击桌面上的「两侧字幕（全屏）」', FULL_AT],
    ['字幕浮窗.app', 'overlay', '全部关掉，双击桌面上的「字幕浮窗」', OVERLAY_AT],
    ['两侧字幕（全屏）.app', 'full', '全部关掉，双击桌面上的「两侧字幕（全屏）」', FULL_AT],
  ]) {
    if (/全部关掉/.test(title)) await closeWindows();
    r = await run('open', [path.join(HOME, 'Desktop', app)], { ms: 30000 });
    check(`${title}：打开了`, await opened(kind), tail(r.out, 300));
    await ctl.say(3);
    await shoot(title, region);
  }

  r = await run('bash', ['-c', `curl -fsSL ${BASE}/overlay/mac | bash`]);
  await sleep(5000);
  const o = await overlay();
  check('全屏字幕开着，又粘贴了一次 curl … | bash：不用再下载，两个都连着', o.connected === 1 && o.fullConnected === 1 && !/下载/.test(r.out), `${(r.ms / 1000).toFixed(0)} 秒；浮窗 ${o.connected} 个，全屏字幕 ${o.fullConnected} 个`);

  // 接了第二屏幕（会堂的矩阵、投影）：全屏字幕整屏盖住它；断开时藏起来；接回来自己回去
  await closeWindows();
  let screen2 = await secondScreen();
  if (screen2) {
    await run('open', [path.join(HOME, 'Desktop', '两侧字幕（全屏）.app')], { ms: 30000 });
    check('接了第二屏幕，双击桌面上的「两侧字幕（全屏）」：打开了', await opened('full'));
    await ctl.say(4);
    await shoot('第二屏幕：全屏字幕整屏盖住', WHOLE, 2);
    const img = readPng(shots[shots.length - 1].file);
    const corners = [[1, 1], [img.width - 2, 1], [1, img.height - 2], [img.width - 2, img.height - 2]].map(([x, y]) => Math.max(...img.at(x, y)));
    check('第二屏幕的四个角都是黑的（没有露出后面的桌面）', corners.every((v) => v < 30), corners.join('、'));
    await shoot('第二屏幕接着的时候，主屏幕没有被盖住');
    await screen2.unplug();
    await shoot('第二屏幕断开：主屏幕上没有冒出全屏字幕');
    screen2 = await secondScreen();
    await ctl.say(3);
    if (screen2) await shoot('第二屏幕接回来：全屏字幕自己回去', WHOLE, 2);
    await run('open', [path.join(HOME, 'Desktop', '字幕浮窗.app')], { ms: 30000 });
    await opened('overlay');
    await ctl.say(3);
    await shoot('浮窗在主屏幕，全屏字幕在第二屏幕：浮窗', OVERLAY_AT, 1);
    await shoot('浮窗在主屏幕，全屏字幕在第二屏幕：全屏字幕', WHOLE, 2);
    if (screen2) await screen2.unplug();
  }

  // 程序文件夹里的两个 .command（服务器就在这台 Mac 上时用）：双击是「终端」来运行
  for (const [name, kind] of [['字幕浮窗.command', 'overlay'], ['字幕全屏.command', 'full']]) {
    await closeWindows();
    check(`${name} 有"可以运行"的权限`, fs.statSync(path.join(ROOT, name)).mode & 0o100);
    r = await run('open', [path.join(ROOT, name)], { ms: 30000 });
    check(`双击「${name}」：打开了`, await opened(kind, 150000), tail(r.out, 300));
    await ctl.say(2);
    await shoot(`双击 ${name}`, kind === 'full' ? FULL_AT : OVERLAY_AT);
  }
}

/** 在别的系统上调试这个脚本用（xvfb-run） */
async function linux(ctl) {
  for (const [name, kind] of [['字幕浮窗.command', 'overlay'], ['字幕全屏.command', 'full']]) {
    const r = await run('bash', [path.join(ROOT, name)]);
    check(`${name}：打开了`, (await opened(kind)) && r.code === 0, tail(r.out, 200));
    await ctl.say(3);
    await shoot(name, kind === 'full' ? FULL_AT : OVERLAY_AT);
  }
}

/** 控制端点「打开」：服务器自己把浮窗、全屏字幕打开（在这台电脑上） */
async function fromControl(ctl) {
  for (const [q, kind, title] of [['', 'overlay', '控制端点「字幕浮窗」'], ['?mode=full', 'full', '控制端点「全屏字幕」']]) {
    if (kind === 'overlay') await closeWindows();
    await fetch(`${BASE}/api/overlay/open${q}`, { method: 'POST' });
    const ok = await opened(kind, 150000);
    const st = await waitFor(async () => { const o = await overlay(); return ['open', 'error'].includes(o.state) && o; }, 15000);
    check(`${title}：打开了`, ok && st && st.state === 'open', st && st.message);
  }
  await ctl.say(3);
  await shoot('从控制端打开的', FULL_AT);
  const list = (ctl.status && ctl.status.displayList) || [];
  check('控制端的大屏列表：两块都在，都写着在这台电脑上', list.filter((d) => d.app && d.local).length === 2, JSON.stringify(list.map((d) => [d.kind, d.app, d.local])));
}

/** 关掉黑窗口（点右上角的 ×）：最后一句字幕也写进了记录 */
async function closeServer() {
  const dir = path.join(ROOT, 'logs');
  const newest = () => fs.readdirSync(dir).filter((f) => f.endsWith('_transcript.txt')).sort().pop();
  const before = (await overlay()) && ctlLast.text;
  if (WIN) {
    // 找到标题是 Sermon captions 的那个窗口，发"关闭"（和点右上角的 × 一样）
    const cs = 'using System;using System.Text;using System.Runtime.InteropServices;public class W{public delegate bool P(IntPtr h,IntPtr l);[DllImport("user32.dll")]static extern bool EnumWindows(P p,IntPtr l);[DllImport("user32.dll",CharSet=CharSet.Unicode)]static extern int GetWindowText(IntPtr h,StringBuilder s,int n);[DllImport("user32.dll")]static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);public static int Close(string t){int n=0;EnumWindows((h,l)=>{var s=new StringBuilder(300);GetWindowText(h,s,300);if(s.ToString().Contains(t)){PostMessage(h,0x10,IntPtr.Zero,IntPtr.Zero);n++;}return true;},IntPtr.Zero);return n;}}';
    const r = spawnSync('powershell', ['-NoProfile', '-Command', `Add-Type -TypeDefinition '${cs}'; [W]::Close('Sermon captions')`], { encoding: 'utf8' });
    console.log(`关掉了 ${String(r.stdout).trim()} 个黑窗口${r.stderr ? `：${r.stderr.slice(0, 300)}` : ''}`);
  }
  else spawnSync('pkill', ['-INT', '-f', 'node server.js'], { stdio: 'ignore' });
  const gone = await waitFor(async () => { try { await fetch(`${BASE}/api/status`, { signal: AbortSignal.timeout(1000) }); return false; } catch { return true; } }, 15000);
  const f = fs.existsSync(dir) && newest();
  const text = f ? fs.readFileSync(path.join(dir, f), 'utf8') : '';
  check('关掉黑窗口：服务器停了，最后一句也在记录里', gone && f && text.includes(before), f ? `${f}，${text.split('\n').length} 行` : '没有记录文件');
}
const ctlLast = { text: '' };

function report() {
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
  const sys = `${os.type()} ${os.release()} ${os.arch()}，Node ${process.versions.node}`;
  const bad = results.filter((r) => !r.ok).length;
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>真机测试</title><style>body{font:15px/1.6 system-ui,sans-serif;margin:24px;max-width:1100px}li{margin:4px 0}.bad{color:#b3261e;font-weight:700}small{color:#666}img{max-width:100%;border:1px solid #ccc}</style>
<h1>真机测试：${bad ? `${bad} 项没有通过` : '全部通过'}</h1><p>${esc(sys)}</p><ul>${results.map((r) => `<li class="${r.ok ? '' : 'bad'}">${r.ok ? '✔' : '✘'} ${esc(r.name)} <small>${esc(r.detail)}</small></li>`).join('')}</ul>
${shots.map((s) => `<h3>${esc(s.title)}</h3><img src="data:image/png;base64,${fs.readFileSync(s.file).toString('base64')}">`).join('\n')}</html>`;
  const file = path.join(OUT, `launchers-${WIN ? 'windows' : MAC ? `mac-${os.arch()}` : 'linux'}.html`);
  fs.writeFileSync(file, html);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${sys}\n\n${results.map((r) => `- ${r.ok ? '✅' : '❌'} ${r.name}`).join('\n')}\n`);
  console.log(`\n${results.length - bad}/${results.length} 项通过。报告：${path.relative(ROOT, file)}`);
}

function overlayLog() {
  const dir = WIN ? process.env.APPDATA : MAC ? path.join(HOME, 'Library', 'Application Support') : path.join(HOME, '.config');
  for (const f of [path.join(dir, 'livespeak-overlay', 'overlay.log'), path.join(ROOT, 'overlay', '.electron', 'overlay-launch.log'), path.join(OUT, 'server.log')]) {
    if (fs.existsSync(f)) console.log(`\n--- ${path.basename(f)}\n${fs.readFileSync(f, 'utf8').slice(-3000)}`);
  }
}

async function main() {
  if (!process.env.GITHUB_ACTIONS) {
    console.error('这个测试会写 .env、关掉别的窗口，只在 GitHub 的机器上运行：Actions 页 → 真机测试 → Run workflow');
    process.exit(1);
  }
  fs.mkdirSync(OUT, { recursive: true });
  if (await startServer()) {
    const ctl = control();
    await ctl.ready;
    try {
      await (WIN ? windows : MAC ? mac : linux)(ctl);
      await fromControl(ctl);
      const rows = azureRows().filter((r) => r.final);
      ctlLast.text = rows[(ctl.n - 1) % rows.length].text.slice(0, 6);
    } catch (e) {
      check('测试脚本自己出错了', false, e.stack);
      await shoot('出错时的屏幕');
    }
    ctl.close();
    await closeWindows();
    await closeServer();
  } else await shoot('服务器没有开起来时的屏幕');
  fs.rmSync(path.join(ROOT, '.env'), { force: true }); // 不影响后面的测试
  report();
  if (process.exitCode) overlayLog();
  process.exit();
}

main();
