const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const APP = path.join(__dirname, '..', 'overlay', 'app');
const tick = () => new Promise((r) => setImmediate(r));

/** 用假的 Electron 运行浮窗程序（overlay/app/main.js）：记下每个窗口打开了哪个网址 */
async function run({ argv = [], state = null, lock = true, installedFrom = '' } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'overlay-app-'));
  const dir = path.join(home, 'app');
  fs.cpSync(APP, dir, { recursive: true });
  if (installedFrom) fs.writeFileSync(path.join(home, 'open-overlay.sh'), `#!/bin/bash\nBASE=/x\nSERVER=${installedFrom}\nAPP=/y\n`);
  const saved = path.join(home, 'livespeak-overlay', 'state.json');
  if (state) {
    fs.mkdirSync(path.dirname(saved), { recursive: true });
    fs.writeFileSync(saved, JSON.stringify(state));
  }

  const windows = [];
  class BrowserWindow {
    constructor(o) {
      this.o = o;
      this.url = '';
      this.closed = [];
      this.calls = [];
      this.webContents = { setWindowOpenHandler() {}, on() {} };
      windows.push(this);
    }
    on(ev, fn) { if (ev === 'closed') this.closed.push(fn); }
    once(ev, fn) { if (ev === 'ready-to-show') this.ready = fn; }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    isDestroyed() { return false; }
    isMinimized() { return false; }
    isVisible() { return true; }
    isFullScreen() { return false; }
    getBounds() { return { x: 0, y: 0, width: 800, height: 200 }; }
    showInactive() { this.calls.push('显示'); }
    setAlwaysOnTop(on) { this.calls.push(on ? '最上层' : '普通'); }
    setVisibleOnAllWorkspaces() {}
    setBounds() {}
    setFullScreen() {}
    setFocusable() {}
  }
  const on = {};
  const paths = { appData: home, userData: '' };
  const given = { lockData: null, quit: false };
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1600, height: 900 }, workArea: { x: 0, y: 0, width: 1600, height: 860 } };
  const electron = {
    app: {
      setPath: (k, v) => { paths[k] = v; },
      getPath: (k) => paths[k],
      getVersion: () => '1.0.0',
      requestSingleInstanceLock: (data) => { given.lockData = data; return lock; },
      quit: () => { given.quit = true; },
      on: (ev, fn) => { on[ev] = fn; },
      whenReady: () => Promise.resolve(),
    },
    BrowserWindow,
    ipcMain: { handle() {}, on() {} },
    screen: { getAllDisplays: () => [display], getPrimaryDisplay: () => display, on() {} },
    net: { fetch: () => Promise.reject(new Error('没有网络')) },
    Menu: { setApplicationMenu() {} },
    powerSaveBlocker: { start: () => 1, isStarted: () => false, stop() {} },
  };
  const load = Module._load;
  const real = process.argv;
  Module._load = (id, ...rest) => (id === 'electron' ? electron : load(id, ...rest));
  process.argv = ['/opt/Electron', dir, ...argv];
  try {
    require(path.join(dir, 'main.js'));
  } finally {
    Module._load = load;
    process.argv = real;
  }
  await tick();
  return {
    given,
    windows,
    /** 每个窗口连的是哪个服务器：{ overlay: 'http://…', full: 'http://…' } */
    servers: () => Object.fromEntries(windows.map((w) => [/full=1/.test(w.url) ? 'full' : 'overlay', w.url.replace(/\/display\.html.*/, '')])),
    /** 又运行了一次：argv 是 Electron 转交过来的（顺序变过），data 是那一次原来的参数 */
    again: (argv2, data) => on['second-instance']({}, ['/opt/Electron', ...argv2], home, data),
    dir,
    saved: async () => { await new Promise((r) => setTimeout(r, 450)); return JSON.parse(fs.readFileSync(saved, 'utf8')); },
    close: () => { for (const w of windows) for (const fn of w.closed) fn(); fs.rmSync(home, { recursive: true, force: true }); },
  };
}

test('浮窗程序：--server 地址，两种写法都认得', async () => {
  for (const argv of [['--server=http://192.168.1.20:3000'], ['--server', '192.168.1.20:3000'], ['--full', '--server', 'http://192.168.1.20:3000']]) {
    const a = await run({ argv });
    assert.deepStrictEqual(Object.values(a.servers()), ['http://192.168.1.20:3000'], argv.join(' '));
    assert.strictEqual((await a.saved()).server, 'http://192.168.1.20:3000');
    a.close();
  }
});

test('浮窗开着的时候再打开全屏字幕：服务器地址不会认错（转交过来的参数顺序是乱的）', async () => {
  const at = 'http://localhost:3000';
  // 真的 Electron 44 转交过来就是这个顺序：带 -- 的都排到前面，其余的跟在后面
  for (const [shuffled, data] of [
    [['--server', '--full', '/Users/me/app', at], undefined], // 旧的启动方式，旧的浮窗程序
    [['--server', '--full', '/Users/me/app', at], { argv: ['/opt/Electron', '/Users/me/app', '--server', at, '--full'] }],
    [[`--server=${at}`, '--full', 'E:\\livespeak\\overlay\\app'], undefined], // 现在的启动方式
  ]) {
    const a = await run({ argv: [`--server=${at}`] });
    a.again(shuffled, data);
    assert.deepStrictEqual(a.servers(), { overlay: at, full: at });
    assert.strictEqual((await a.saved()).server, at);
    a.close();
  }
});

test('浮窗开着的时候又双击了一次：不会把程序文件夹当成服务器地址；换了服务器就换过去', async () => {
  const a = await run({ argv: ['--server=http://192.168.1.20:3000'] });
  for (const shuffled of [
    ['--server', '/Users/me/Library/Application Support/livespeak-overlay-app/app', 'http://192.168.1.20:3000'],
    ['--server', 'E:\\livespeak-translate-v4.7\\overlay\\app', 'http://192.168.1.20:3000'],
    ['--server', 'E:\\livespeak-translate-v4.7\\overlay\\app'],
    ['/Users/me/Library/Application Support/livespeak-overlay-app/app'],
  ]) {
    a.again(shuffled);
    assert.deepStrictEqual(a.servers(), { overlay: 'http://192.168.1.20:3000' }, shuffled.join(' '));
  }
  a.again(['--server=http://192.168.1.77:3000', '/Users/me/app']);
  assert.deepStrictEqual(a.servers(), { overlay: 'http://192.168.1.77:3000' });
  a.close();
});

test('以前认错、记下来的地址不再用：回到默认的服务器', async () => {
  for (const bad of ['http://--full', 'http://users', 'http://e', 'http://home']) {
    const a = await run({ state: { server: bad, prefs: { 'overlay.ink': 'yellow' } } });
    assert.deepStrictEqual(a.servers(), { overlay: 'http://localhost:3000' }, bad);
    assert.match(a.windows[0].url, /yellow/); // 别的设置还在
    a.close();
    // 在别的 Mac 上用一行命令装的：默认是安装时的那个服务器
    const b = await run({ state: { server: bad }, installedFrom: 'http://192.168.1.20:3000' });
    assert.deepStrictEqual(b.servers(), { overlay: 'http://192.168.1.20:3000' }, bad);
    b.close();
  }
  const ok = await run({ state: { server: 'http://192.168.1.20:3000' } });
  assert.deepStrictEqual(ok.servers(), { overlay: 'http://192.168.1.20:3000' });
  ok.close();
});

test('只有一个屏幕：全屏字幕打开时放到最前面一次（不会开在别的窗口后面），之后不压着别的窗口', async () => {
  const a = await run({ argv: ['--full'] });
  const [w] = a.windows;
  w.calls = [];
  w.ready();
  assert.deepStrictEqual(w.calls, ['最上层', '显示', '普通']);
  w.calls = [];
  a.again(['--full'], { argv: ['/opt/Electron', '/x/app', '--full'] }); // 又点了一次「打开」
  assert.deepStrictEqual(w.calls, ['最上层', '显示', '普通']);
  assert.strictEqual(a.windows.length, 1);
  a.close();
});

test('已经有一个开着：把参数交给它就退出，自己不开窗口', async () => {
  const a = await run({ argv: ['--server=http://192.168.1.20:3000', '--full'], lock: false });
  assert.strictEqual(a.given.quit, true);
  assert.strictEqual(a.windows.length, 0);
  assert.deepStrictEqual(a.given.lockData.argv.slice(2), ['--server=http://192.168.1.20:3000', '--full']);
  a.close();
});

test('启动程序：--server 地址 合成一个参数再交给浮窗', () => {
  const { joinServer } = require('../overlay/launch');
  assert.deepStrictEqual(joinServer(['--server', 'http://localhost:3000', '--full']), ['--server=http://localhost:3000', '--full']);
  assert.deepStrictEqual(joinServer(['--full', '--server', '192.168.1.20:3000']), ['--full', '--server=192.168.1.20:3000']);
  assert.deepStrictEqual(joinServer(['--full']), ['--full']);
  assert.deepStrictEqual(joinServer([]), []);
});
