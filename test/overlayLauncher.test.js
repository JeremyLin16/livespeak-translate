const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { OverlayLauncher, isSameMachine } = require('../lib/overlayLauncher');

/** 假的 child_process.spawn：返回一个可以手动"输出"和"退出"的子进程 */
function fakeSpawn() {
  const calls = [];
  const fn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    calls.push({ cmd, args, opts, child });
    return child;
  };
  return { fn, calls };
}

test('字幕浮窗：第一次要下载浮窗程序，进度报给网页；打开以后是 open', () => {
  const { fn, calls } = fakeSpawn();
  const L = new OverlayLauncher({ root: '/app', serverUrl: 'http://localhost:3000', spawnFn: fn, nodePath: 'node', log: { warn() {} } });
  assert.strictEqual(L.status().state, 'idle');
  assert.strictEqual(L.open().state, 'starting');
  assert.match(calls[0].args[0], /overlay[\\/]launch\.js$/);
  assert.deepStrictEqual(calls[0].args.slice(1), ['--server', 'http://localhost:3000']);
  // 正在打开时再点一次：不会再开一个
  L.open();
  assert.strictEqual(calls.length, 1);
  const c = calls[0].child;
  c.stdout.emit('data', '第一次使用：下载 Electron 44.4.5（约 100MB，只需要一次）…\n');
  c.stdout.emit('data', '\r  下载中… 45% 47 MB   ');
  assert.deepStrictEqual([L.status().state, L.status().progress], ['downloading', 45]);
  c.stdout.emit('data', '\n  解压中…\n');
  assert.strictEqual(L.status().state, 'unpacking');
  c.stdout.emit('data', '字幕浮窗已经打开：…\n');
  c.emit('exit', 0);
  assert.strictEqual(L.status().state, 'open');
  assert.strictEqual(L.status().busy, false);
  // 再点一次：再运行一次（小程序自己只开一个，会把已经开着的拿到最前面）
  L.open();
  assert.strictEqual(calls.length, 2);
});

test('字幕浮窗：打不开时说明原因（比如这台电脑上不了网，下载失败）', () => {
  const { fn, calls } = fakeSpawn();
  const L = new OverlayLauncher({ root: '/app', spawnFn: fn, nodePath: 'node', log: { warn() {} } });
  L.open();
  calls[0].child.stderr.emit('data', 'fetch failed\n');
  calls[0].child.emit('exit', 1);
  assert.strictEqual(L.status().state, 'error');
  assert.match(L.status().message, /下载浮窗程序失败/);
});

test('请求是不是从服务器这台电脑自己发来的', () => {
  assert.strictEqual(isSameMachine('127.0.0.1'), true);
  assert.strictEqual(isSameMachine('::ffff:127.0.0.1'), true);
  assert.strictEqual(isSameMachine('::1'), true);
  assert.strictEqual(isSameMachine('203.0.113.9'), false);
  assert.strictEqual(isSameMachine(''), false);
});

test('全屏字幕（4.11）：同一个小程序带 --full 打开；状态里说明是全屏字幕', () => {
  const { fn, calls } = fakeSpawn();
  const L = new OverlayLauncher({ root: '/app', serverUrl: 'http://localhost:3000', spawnFn: fn, nodePath: 'node', log: { warn() {} } });
  const st = L.open({ full: true });
  assert.strictEqual(st.state, 'starting');
  assert.strictEqual(st.mode, 'full');
  assert.match(st.message, /全屏字幕/);
  assert.deepStrictEqual(calls[0].args.slice(1), ['--server', 'http://localhost:3000', '--full']);
  calls[0].child.emit('exit', 0);
  assert.deepStrictEqual([L.status().state, L.status().message], ['open', '全屏字幕已经打开']);
  // 再打开字幕浮窗：不带 --full
  L.open();
  assert.deepStrictEqual(calls[1].args.slice(1), ['--server', 'http://localhost:3000']);
  assert.strictEqual(L.status().mode, 'overlay');
});
