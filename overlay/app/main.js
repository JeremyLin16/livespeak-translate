/**
 * 字幕浮窗 / 全屏字幕（Electron 主进程）
 *
 * 字幕浮窗：一个半透明、没有标题栏、永远在最上层的窗口，
 * 里面显示服务器上的 display.html?overlay=1（和大屏同一个页面，换了浮窗的样子）。
 *  - 位置、大小、服务器地址都会记住，下次打开还在原来的地方
 *  - 字幕的样子（文字颜色、位置、字号、透明度……）也记在这里：网页自己记的设置是跟着服务器地址走的，
 *    服务器那台电脑换了地址就没了；记在这里的不会（4.9）
 *  - Windows：点它不会抢走 PowerPoint 的键盘焦点（翻页键照样给 PPT）；Mac：浮在全屏放映的 PPT/Keynote 上面
 *  - 开着的时候屏幕不休眠（4.14 起浮窗也是；以前只有全屏字幕）
 *
 * 全屏字幕（4.11）：整块屏幕显示字幕，给两侧专门放字幕的大屏用（不用小窗，不会挡住 PPT）。
 * 里面是 display.html?full=1（大屏网页，默认纯黑背景、粗体）。带 --full 运行就打开它
 * （Windows：「字幕全屏.bat」；Mac：桌面上的「两侧字幕（全屏）」；控制端："在服务器电脑上打开全屏字幕"）。
 *  - 自动放在第二个屏幕上（不是主屏幕的那个）；"换屏幕"换到下一个；放在哪个屏幕会记住
 *  - 只有一个屏幕时不整屏盖住（那是操作的人自己的屏幕）：放在中间，提示接好第二个屏幕
 *  - 那个屏幕拔掉了（矩阵、HDMI 重新连接时会这样）：先藏起来，屏幕回来了自动放回去，不会跑到操作的人的屏幕上
 *  - 打开着的时候屏幕不休眠
 *
 * 两种窗口都一样：连不上服务器时显示一个小页面，可以改服务器地址，并且每隔几秒自动重试；
 * 4.11：服务器地址"没响应"（不是直接拒绝）时，以前窗口要等很久才出来（像打不开一样）：10 秒还连不上就显示这个页面。
 */
const { app, BrowserWindow, ipcMain, screen, net, Menu, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');

let screens;
try {
  screens = require('./screens');
} catch {
  // 旧的安装只有 main.js 没有 screens.js：全屏字幕放在第一个不是主屏幕的屏幕上
  screens = {
    pickDisplay: (ds, primaryId) => (ds.length > 1 ? { display: ds.find((d) => d.id !== primaryId) || ds[0], single: false } : ds.length ? { display: ds[0], single: true } : null),
    nextDisplay: (ds, id) => ds[(ds.findIndex((d) => d.id === id) + 1) % ds.length],
    centeredBounds: (d) => d.workArea,
    displayIndex: () => ({ index: 0, count: 0 }),
    sameRect: () => false,
  };
}

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const LOAD_TIMEOUT_MS = 10000; // 打开字幕页面：这么久服务器都没回应，就显示连接页（自动重试）

// 设置和记录放在固定的文件夹里（不随程序版本变）
app.setPath('userData', path.join(app.getPath('appData'), 'livespeak-overlay'));
const STATE_FILE = path.join(app.getPath('userData'), 'state.json');
const LOG_FILE = path.join(app.getPath('userData'), 'overlay.log');

function log(...a) {
  const line = `[${new Date().toISOString()}] ${a.join(' ')}\n`;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line);
  } catch {
    /* 写不了日志就算了 */
  }
}

let state = {};
try {
  state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
} catch {
  state = {};
}
let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    } catch (e) {
      log('保存设置失败', e.message);
    }
  }, 400);
}

/** "192.168.1.20:3000" → "http://192.168.1.20:3000"；去掉路径和末尾的 / */
function normalizeServer(s) {
  let v = String(s || '').trim();
  if (!v) return '';
  if (!/^https?:\/\//i.test(v)) v = `http://${v}`;
  try {
    const u = new URL(v);
    if (!/^[a-z0-9[]/i.test(u.host)) return '';
    return `${u.protocol}//${u.host}`;
  } catch {
    return '';
  }
}

/**
 * 运行时带的参数。浮窗已经开着、又运行了一次时，Electron 转交过来的参数顺序会变
 * （"程序 --server 地址 --full" 变成 "--server --full 程序 地址"），不能拿 --server 后面那一个当地址：
 * 4.14.1 以前会认成 http://--full、http://users、http://c，窗口连不上，还记住了。
 * 现在写成 --server=地址；分开写的（旧的启动方式），在所有参数里找像地址的那一个。
 */
function readArgs(argv) {
  const list = (argv || []).slice(1).map(String);
  const isAddress = (a) => /^https?:\/\/[^/\\]/i.test(a) || /^(localhost|\[[0-9a-f:.]+\]|[a-z0-9-]+(\.[a-z0-9-]+)*)(:\d{1,5})$/i.test(a) || /^\d+(\.\d+){3}$/.test(a);
  const i = list.indexOf('--server');
  const joined = list.find((a) => a.startsWith('--server='));
  const address = joined ? joined.slice('--server='.length) : i < 0 ? '' : isAddress(list[i + 1]) ? list[i + 1] : list.find(isAddress);
  return { server: normalizeServer(address), full: list.includes('--full'), reset: list.includes('--reset') };
}

/** 记住的地址；以前认错参数时记下的（盘符、Mac 的 /Users）不算 */
const savedServer = () => (/^https?:\/\/([a-z]|users|home)$/i.test(state.server || '') ? '' : normalizeServer(state.server));

/** 默认：在别的 Mac 上用一行命令装的，就是当时那个服务器；否则是同一台电脑上的服务器（端口看程序文件夹里的 .env） */
function defaultServer() {
  try {
    const m = /^SERVER=(http:\/\/\S+)$/m.exec(fs.readFileSync(path.join(__dirname, '..', 'open-overlay.sh'), 'utf8'));
    if (m && normalizeServer(m[1])) return normalizeServer(m[1]);
  } catch {
    /* 不是那样装的 */
  }
  let port = 3000;
  try {
    const env = fs.readFileSync(path.join(__dirname, '..', '..', '.env'), 'utf8');
    const m = /^\s*PORT\s*=\s*(\d+)/m.exec(env);
    if (m) port = Number(m[1]);
  } catch {
    /* 没有 .env：用 3000 */
  }
  return `http://localhost:${port}`;
}

const args = readArgs(process.argv);
if (args.reset) state = {};
let server = args.server || savedServer() || defaultServer();

// 两种窗口：字幕浮窗（overlay）、全屏字幕（full）。各自记着自己的窗口、重试的计时器
// fails：连着几次没连上（网络很慢时，下一次多等一会儿）
const ctls = {
  overlay: { kind: 'overlay', win: null, retryTimer: null, loadTimer: null, showingConnect: false, fails: 0, awake: null },
  full: { kind: 'full', win: null, retryTimer: null, loadTimer: null, showingConnect: false, fails: 0, displayId: null, single: false, hiddenNoScreen: false, awake: null },
};
const ctlOf = (contents) => Object.values(ctls).find((c) => c.win && !c.win.isDestroyed() && c.win.webContents === contents) || null;
const alive = (c) => Boolean(c && c.win && !c.win.isDestroyed());

// 只开一个：已经有一个开着的话，把这一次的参数（原来的顺序）交给它，自己退出，什么窗口都不开
if (!app.requestSingleInstanceLock({ argv: process.argv })) {
  app.quit();
} else {
  if (args.server) {
    state.server = server;
    saveState();
  }
  app.on('second-instance', (_e, argv, _cwd, data) => {
    // 又运行了一次：带了 --full 就打开全屏字幕，否则把字幕浮窗拿出来（关掉了就重新打开）；带了新的服务器地址就换过去
    const again = readArgs(data && Array.isArray(data.argv) ? data.argv : argv);
    if (again.server && again.server !== server) setServer(again.server);
    if (again.full) return openFull();
    openOverlay();
  });
  app.whenReady().then(start);
}

// ================= 字幕浮窗 =================

function defaultBounds() {
  const d = screen.getPrimaryDisplay().workArea;
  const width = Math.round(d.width * 0.86);
  const height = Math.round(Math.min(340, Math.max(160, d.height * 0.27)));
  return { x: d.x + Math.round((d.width - width) / 2), y: d.y + d.height - height - Math.round(d.height * 0.03), width, height };
}

/** 记住的位置还在某个屏幕上吗（投影没接的时候可能就不在了） */
function onSomeScreen(b) {
  if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite)) return false;
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return w >= 80 && h >= 40;
  });
}

function webPreferences() {
  return {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    backgroundThrottling: false, // 被挡住时也照常出字
    spellcheck: false,
  };
}

function openOverlay() {
  const c = ctls.overlay;
  if (alive(c)) {
    if (c.win.isMinimized()) c.win.restore();
    c.win.showInactive();
    return;
  }
  const bounds = onSomeScreen(state.bounds) ? state.bounds : defaultBounds();
  const win = new BrowserWindow({
    ...bounds,
    minWidth: 320,
    minHeight: 90,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false, // 透明窗口不能用系统的拖边缘改大小：页面自己处理（见 display.html）
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    focusable: !IS_WIN, // Windows：点浮窗不抢 PowerPoint 的键盘焦点（这样也不会出现在任务栏里）
    type: IS_MAC ? 'panel' : undefined, // Mac：可以浮在全屏放映上面，点它也不会把 PPT 切到后台
    title: '讲道字幕浮窗',
    show: false,
    webPreferences: webPreferences(),
  });
  c.win = win;
  win.setAlwaysOnTop(true, 'screen-saver');
  if (IS_MAC) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.once('ready-to-show', () => win.showInactive());
  wireWindow(c);
  keepAwake(c);
  win.on('moved', rememberBounds);
  win.on('resized', rememberBounds);
  loadDisplay(c);
}

function rememberBounds() {
  const c = ctls.overlay;
  if (!alive(c)) return;
  state.bounds = c.win.getBounds();
  saveState();
}

// ================= 全屏字幕（4.11） =================

/**
 * 显示出来，不抢键盘。只有一个屏幕时它不是"永远在最上层"：放到最前面一次就好，
 * 不然 Windows 会把它开在别的窗口后面，点了「打开」像没反应（4.14.1）
 */
function bringUp(c) {
  if (c.hiddenNoScreen) return;
  if (c.single) c.win.setAlwaysOnTop(true, 'screen-saver'); // 不写级别的话 Windows 会放到任务栏后面，有全屏窗口时那是最底下
  c.win.showInactive();
  if (c.single) c.win.setAlwaysOnTop(false);
}

function openFull() {
  const c = ctls.full;
  if (alive(c)) return bringUp(c);
  const pick = screens.pickDisplay(screen.getAllDisplays(), screen.getPrimaryDisplay().id, state.full);
  if (!pick) return;
  const win = new BrowserWindow({
    ...fullBounds(pick),
    frame: false,
    backgroundColor: '#000000',
    hasShadow: false,
    roundedCorners: false, // 圆角的话，屏幕的四个角会露出一点后面的桌面（Mac 的菜单栏是浅色的，看得见）
    resizable: IS_WIN, // Windows 上"不能改大小"的窗口，全屏时会多出一圈看不见的边（14×7 像素），伸到旁边的屏幕上（4.14.1）
    maximizable: false,
    minimizable: false,
    fullscreenable: !IS_MAC,
    enableLargerThanScreen: IS_MAC, // Mac：整块屏幕都盖住（包括那个屏幕上的菜单栏），不被系统往下挪
    alwaysOnTop: !pick.single,
    type: IS_MAC ? 'panel' : undefined, // Mac：可以盖在全屏放映的 PPT 上面，点它也不会把 PPT 切到后台
    title: '讲道字幕（全屏）',
    show: false,
    webPreferences: webPreferences(),
  });
  c.win = win;
  c.displayId = pick.display.id;
  c.single = pick.single;
  c.hiddenNoScreen = false;
  placeFull(c, pick);
  win.once('ready-to-show', () => {
    bringUp(c);
    if (IS_WIN && !c.single) win.setFullScreen(true); // Windows：真正的全屏才会盖住那个屏幕上的任务栏
  });
  wireWindow(c);
  keepAwake(c);
  if (!pick.single) remember(pick.display);
  log('全屏字幕', pick.single ? '只有一个屏幕（不整屏盖住）' : `屏幕 ${pick.display.id}`, JSON.stringify(pick.display.bounds));
  loadDisplay(c);
}

function fullBounds(pick) {
  return pick.single ? screens.centeredBounds(pick.display) : { ...pick.display.bounds };
}

/** 摆到选好的屏幕上（整屏，或者只有一个屏幕时放在中间） */
function placeFull(c, pick) {
  if (!alive(c)) return;
  const win = c.win;
  c.displayId = pick.display.id;
  c.single = pick.single;
  if (IS_WIN && win.isFullScreen()) win.setFullScreen(false);
  win.setAlwaysOnTop(!pick.single, 'screen-saver');
  if (IS_MAC) win.setVisibleOnAllWorkspaces(!pick.single, { visibleOnFullScreen: true });
  win.setBounds(fullBounds(pick));
  if (IS_WIN && !pick.single && win.isVisible()) win.setFullScreen(true);
}

function remember(display) {
  state.full = { id: display.id, bounds: { ...display.bounds } };
  saveState();
}

/** 「换屏幕」：放到从左往右的下一个屏幕上 */
function moveFull() {
  const c = ctls.full;
  if (!alive(c)) return { ok: false };
  const displays = screen.getAllDisplays();
  if (displays.length < 2) return { ok: false, single: true, ...screens.displayIndex(displays, c.displayId) };
  const next = screens.nextDisplay(displays, c.displayId);
  placeFull(c, { display: next, single: false });
  remember(next);
  if (!c.hiddenNoScreen) c.win.showInactive();
  return { ok: true, ...screens.displayIndex(displays, next.id) };
}

/** 屏幕接上、拔掉、改了分辨率：全屏字幕跟着调整，不会跑到操作的人的屏幕上去 */
function onScreensChanged() {
  const c = ctls.full;
  if (!alive(c)) return;
  const displays = screen.getAllDisplays();
  const primaryId = screen.getPrimaryDisplay().id;
  const still = displays.find((d) => d.id === c.displayId);
  if (still && !c.single) {
    if (!screens.sameRect(c.win.getBounds(), still.bounds)) placeFull(c, { display: still, single: false }); // 分辨率变了：重新铺满
    if (c.hiddenNoScreen) {
      c.hiddenNoScreen = false;
      c.win.showInactive();
    }
    return;
  }
  if (displays.length > 1) {
    // 原来那个屏幕没了，但还有别的屏幕：按记住的、或者第一个不是主屏幕的
    const pick = screens.pickDisplay(displays, primaryId, state.full);
    placeFull(c, pick);
    c.hiddenNoScreen = false;
    c.win.showInactive();
    return;
  }
  if (!c.single) {
    // 只剩一个屏幕（投影那边断了）：先藏起来，等屏幕回来
    c.hiddenNoScreen = true;
    c.win.hide();
    log('全屏字幕的屏幕不见了：先藏起来');
  }
}

// ================= 两种窗口共用：加载字幕页面、连不上时的连接页 =================

/** 打开着的时候屏幕不休眠（投影、电视不会黑屏） */
function keepAwake(c) {
  try {
    c.awake = powerSaveBlocker.start('prevent-display-sleep');
  } catch {
    c.awake = null;
  }
  c.win.on('closed', () => {
    if (c.awake !== null && powerSaveBlocker.isStarted(c.awake)) powerSaveBlocker.stop(c.awake);
    c.awake = null;
  });
}

function wireWindow(c) {
  const win = c.win;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(server) && !url.startsWith('file:')) e.preventDefault();
  });
  // 服务器开始回应了（页面开始加载）：不再算"没响应"
  win.webContents.on('did-navigate', (_e, url) => {
    if (!String(url).startsWith(server)) return;
    clearTimeout(c.loadTimer);
    c.fails = 0;
  });
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = 被新的加载打断，不算失败
    log('加载失败', c.kind, code, desc, url);
    showConnect(c, desc || String(code));
  });
  win.webContents.on('render-process-gone', (_e, d) => {
    log('页面崩溃', c.kind, d.reason);
    setTimeout(() => loadDisplay(c), 1000);
  });
  win.on('closed', () => {
    clearTimeout(c.retryTimer);
    clearTimeout(c.loadTimer);
    c.win = null;
  });
}

/** 网页交给这里保管的设置：只留简单的值（字符串、数字、是 / 否），最多 40 项 */
function cleanPrefs(o) {
  const out = {};
  if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
  for (const [k, v] of Object.entries(o).slice(0, 40)) {
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(k)) continue;
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 40)) out[k] = v;
  }
  return out;
}

function loadDisplay(c) {
  if (!alive(c)) return;
  clearTimeout(c.retryTimer);
  clearTimeout(c.loadTimer);
  c.showingConnect = false;
  allowTyping(c, false);
  const prefs = cleanPrefs(c.kind === 'full' ? state.fullPrefs : state.prefs);
  const q = Object.keys(prefs).length ? `&prefs=${encodeURIComponent(JSON.stringify(prefs))}` : '';
  // 服务器地址"没响应"（网络不通、地址被别的设备占了）时浏览器要等很久才报错：到时间还没回应，先显示连接页（会自动重试）。
  // 已经没连上过的（网络可能只是很慢）：下一次多等一会儿
  const wait = c.fails ? 25000 : LOAD_TIMEOUT_MS;
  c.loadTimer = setTimeout(() => {
    if (alive(c) && !c.showingConnect) {
      log('服务器没有响应', c.kind, server);
      c.fails++;
      showConnect(c, `${Math.round(wait / 1000)} 秒没有响应`);
    }
  }, wait);
  c.win.loadURL(`${server}/display.html?${c.kind === 'full' ? 'full' : 'overlay'}=1${q}`).catch(() => {});
}

function showConnect(c, reason) {
  if (!alive(c)) return;
  clearTimeout(c.loadTimer);
  c.showingConnect = true;
  c.win.loadFile(path.join(__dirname, 'connect.html'), { query: { server, reason: String(reason || ''), kind: c.kind } }).catch(() => {});
  // 服务器可能只是还没启动：每隔 3 秒看一次，连上了就自动显示字幕
  clearTimeout(c.retryTimer);
  const check = async () => {
    if (!c.showingConnect || !alive(c)) return;
    if (await serverAlive(Math.min(4000 + 3000 * c.fails, 15000))) return loadDisplay(c);
    c.fails++;
    c.retryTimer = setTimeout(check, 3000);
  };
  c.retryTimer = setTimeout(check, 3000);
}

/** 服务器在不在（ms 毫秒没回应就当不在） */
async function serverAlive(ms = 4000) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const ask = (async () => {
    try {
      const res = await net.fetch(`${server}/api/status`, { cache: 'no-store' });
      return res.ok;
    } catch {
      return false;
    }
  })();
  try {
    return await Promise.race([ask, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function setServer(next) {
  server = next;
  state.server = next;
  saveState();
  for (const c of Object.values(ctls)) loadDisplay(c);
}

/** 要打字（改服务器地址）的时候，Windows 上暂时允许浮窗拿到键盘焦点 */
function allowTyping(c, on) {
  if (!alive(c) || !IS_WIN || c.kind !== 'overlay') return;
  c.win.setFocusable(on);
  if (on) c.win.focus();
}

// 网页（display.html / connect.html）能用的几个功能：见 preload.js。哪个窗口发来的就管哪个窗口
const sender = (e) => ctlOf(e.sender);
ipcMain.handle('overlay:get-bounds', (e) => {
  const c = sender(e);
  return alive(c) ? c.win.getBounds() : null;
});
ipcMain.on('overlay:set-bounds', (e, b) => {
  const c = sender(e);
  if (!alive(c) || c.kind !== 'overlay' || !b) return; // 全屏字幕不能拖
  const n = (v) => Math.round(Number(v));
  const next = { x: n(b.x), y: n(b.y), width: Math.max(320, n(b.width)), height: Math.max(90, n(b.height)) };
  if (![next.x, next.y, next.width, next.height].every(Number.isFinite)) return;
  c.win.setBounds(next);
  rememberBounds();
});
ipcMain.on('overlay:save-prefs', (e, prefs) => {
  const c = sender(e);
  if (c && c.kind === 'full') state.fullPrefs = cleanPrefs(prefs);
  else state.prefs = cleanPrefs(prefs);
  saveState();
});
// 关掉这个窗口（两个窗口都关了，程序就退出）
ipcMain.on('overlay:close', (e) => {
  const c = sender(e);
  if (alive(c)) c.win.close();
  else app.quit();
});
ipcMain.handle('overlay:get-server', () => server);
ipcMain.handle('overlay:set-server', (_e, url) => {
  const next = normalizeServer(url);
  if (!next) return { ok: false, error: '地址格式不对，例如 192.168.1.20:3000' };
  setServer(next);
  return { ok: true, server: next };
});
ipcMain.on('overlay:allow-typing', (e, on) => allowTyping(sender(e), Boolean(on)));
ipcMain.handle('overlay:move-screen', () => moveFull());
ipcMain.handle('overlay:screen-info', () => {
  const c = ctls.full;
  return { single: Boolean(c.single), ...screens.displayIndex(screen.getAllDisplays(), c.displayId) };
});

function start() {
  if (!IS_MAC) Menu.setApplicationMenu(null);
  log('启动', app.getVersion(), process.platform, server, args.full ? '全屏字幕' : '字幕浮窗');
  if (args.full) openFull();
  else openOverlay();
  screen.on('display-removed', () => {
    // 投影拔掉了：浮窗如果在投影上，挪回主屏幕
    const o = ctls.overlay;
    if (alive(o) && !onSomeScreen(o.win.getBounds())) o.win.setBounds(defaultBounds());
    onScreensChanged();
  });
  screen.on('display-added', onScreensChanged);
  screen.on('display-metrics-changed', onScreensChanged);
}
app.on('window-all-closed', () => app.quit());
