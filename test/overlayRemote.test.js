/**
 * 4.8.1：服务器在另一台电脑上时，在 Mac 上用一行命令打开字幕浮窗（lib/overlayRemote.js、overlay/mac-overlay.sh），
 * 以及按 macOS 版本选 Electron（overlay/electronVersions.js）。
 * 脚本本身在 Linux 上用假的 macOS 命令（sw_vers、ditto、open……）真的跑一遍（Windows 上跳过）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync, spawn } = require('child_process');
const { serverFromHost, macOverlayScript, macOverlayCommand, APP_FILES, APP_DIR } = require('../lib/overlayRemote');
const { electronVersion, forMac, macFromDarwin, DEFAULT } = require('../overlay/electronVersions');

test('Electron 版本：Windows 用默认的；旧的 Mac 用它还能跑的那一版；太旧的不支持', () => {
  assert.strictEqual(electronVersion('win32', '10.0.22631'), DEFAULT);
  assert.strictEqual(electronVersion('darwin', '25.0.0'), '44.4.5'); // macOS 26
  assert.strictEqual(electronVersion('darwin', '22.6.0'), '44.4.5'); // macOS 13
  assert.strictEqual(electronVersion('darwin', '21.6.0'), '43.8.6'); // macOS 12
  assert.strictEqual(electronVersion('darwin', '20.6.0'), '37.10.3'); // macOS 11
  assert.strictEqual(electronVersion('darwin', '19.6.0'), '32.3.3'); // macOS 10.15
  assert.strictEqual(electronVersion('darwin', '17.7.0'), '26.6.10'); // macOS 10.13
  assert.strictEqual(electronVersion('darwin', '16.7.0'), null); // macOS 10.12
  assert.deepStrictEqual(macFromDarwin('22.1.0'), [13, 0]);
  assert.deepStrictEqual(macFromDarwin('19.6.0'), [10, 15]);
  assert.strictEqual(forMac(10, 14), '26.6.10');
  assert.strictEqual(forMac(15, 6), '44.4.5');
});

test('服务器地址从请求头的 Host 来：只接受正常的地址（会原样写进脚本里）', () => {
  assert.strictEqual(serverFromHost('192.168.1.20:3000'), 'http://192.168.1.20:3000');
  assert.strictEqual(serverFromHost('localhost:3000'), 'http://localhost:3000');
  assert.strictEqual(serverFromHost('[fe80::1]:3000'), 'http://[fe80::1]:3000');
  for (const bad of ['', 'a b:3000', 'x";rm -rf ~;"', "x':3000", 'x/y:3000', 'x$(id):3000', '-x:3000']) {
    assert.strictEqual(serverFromHost(bad), null, bad);
  }
  assert.throws(() => macOverlayScript('http://x";id;"'));
});

test('Mac 安装脚本：写进了服务器地址和按系统选 Electron 的那几行，语法正确；命令是一行', () => {
  const s = macOverlayScript('http://192.168.1.20:3000');
  assert.ok(s.includes("SERVER='http://192.168.1.20:3000'"));
  assert.ok(!s.includes('__SERVER__') && !s.includes('__SELECT__'));
  assert.ok(s.includes('EV=44.4.5') && s.includes('EV=26.6.10'));
  assert.ok(s.trimEnd().endsWith('main'), '整个脚本下载完才运行');
  assert.strictEqual(macOverlayCommand('http://192.168.1.20:3000'), 'curl -fsSL http://192.168.1.20:3000/overlay/mac | bash');
  for (const f of APP_FILES) assert.ok(fs.existsSync(path.join(APP_DIR, f)), f);
  const bash = spawnSync('bash', ['-n'], { input: s });
  if (bash.error || process.platform === 'win32') return; // Windows 上没有 bash，或者那个 bash 是 WSL 的入口（没装 Linux 时一运行就报错）：不检查语法
  assert.strictEqual(bash.status, 0, String(bash.stderr));
});

// ---------- 在 Linux 上用假的 macOS 命令真的跑一遍 ----------

const have = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;
const canRun = process.platform === 'linux' && ['bash', 'curl', 'zip', 'unzip', 'sha256sum'].every(have);

const FAKE = {
  uname: '#!/bin/bash\nif [ "$1" = "-s" ]; then echo Darwin; else /usr/bin/env -u PATH uname "$@"; fi\n',
  sw_vers: '#!/bin/bash\n[ "$1" = "-productVersion" ] && echo "${FAKE_MACOS:-14.5}"\n',
  sysctl: '#!/bin/bash\n[ "$2" = "hw.optional.arm64" ] && echo "${FAKE_ARM:-1}"\n',
  shasum: '#!/bin/bash\nsha256sum "$3"\n',
  ditto: '#!/bin/bash\nmkdir -p "$4" && unzip -q -o "$3" -d "$4"\n',
  xattr: '#!/bin/bash\nexit 0\n',
  osacompile: '#!/bin/bash\nout=""; scr=""; while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; -e) scr="$2"; shift 2;; *) shift;; esac; done\nmkdir -p "$out/Contents" && printf "%s" "$scr" > "$out/Contents/script.txt"\n',
  open: '#!/bin/bash\nprintf "%s\\n" "$*" >> "$HOME/open.log"\n',
};

function makeMirror(dir, version) {
  const build = path.join(dir, 'build');
  const bin = path.join(build, 'Electron.app', 'Contents', 'MacOS');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'Electron'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  const rel = path.join(dir, `v${version}`);
  fs.mkdirSync(rel, { recursive: true });
  const zip = `electron-v${version}-darwin-arm64.zip`;
  spawnSync('zip', ['-qr', path.join(rel, zip), 'Electron.app'], { cwd: build });
  const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(rel, zip))).digest('hex');
  fs.writeFileSync(path.join(rel, 'SHASUMS256.txt'), `${sha} *${zip}\n${'0'.repeat(64)} *electron-v${version}-win32-x64.zip\n`);
}

test('Mac 上运行的脚本：变量后面紧跟着汉字时要写成 ${…}（Mac 自带的 bash 3.2 会把汉字当成变量名的一部分，变成乱码）', () => {
  const root = path.join(__dirname, '..');
  for (const f of ['overlay/mac-overlay.sh', '字幕浮窗.command', '字幕全屏.command']) {
    const bad = fs.readFileSync(path.join(root, f), 'utf8').split('\n').filter((l) => /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7f]/.test(l));
    assert.deepStrictEqual(bad, [], f);
  }
});

test('Mac 安装脚本真的跑一遍：第一次下载、核对、解压，取浮窗程序，桌面放「字幕浮窗」，打开并连上服务器；第二次不再下载', { skip: !canRun && '需要 Linux 上的 bash、curl、zip、unzip、sha256sum' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'macoverlay-'));
  const fakebin = path.join(tmp, 'bin');
  fs.mkdirSync(fakebin);
  for (const [name, body] of Object.entries(FAKE)) fs.writeFileSync(path.join(fakebin, name), body, { mode: 0o755 });
  const mirror = path.join(tmp, 'mirror');
  makeMirror(mirror, '44.4.5');
  let downloads = 0;
  const srv = http.createServer((req, res) => {
    const u = decodeURIComponent(req.url.split('?')[0]);
    if (u === '/overlay/mac') return res.end(macOverlayScript(`http://127.0.0.1:${srv.address().port}`));
    if (u === '/api/status') return res.end('{}');
    if (u.startsWith('/overlay-app/') && APP_FILES.includes(u.slice(13))) return res.end(fs.readFileSync(path.join(APP_DIR, u.slice(13))));
    if (u.startsWith('/mirror/')) {
      const f = path.join(mirror, u.slice(8));
      if (f.startsWith(mirror) && fs.existsSync(f)) {
        if (f.endsWith('.zip')) downloads++;
        return res.end(fs.readFileSync(f));
      }
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, 'Desktop'), { recursive: true });
  const env = { ...process.env, HOME: home, PATH: `${fakebin}:${process.env.PATH}`, ELECTRON_MIRROR: `http://127.0.0.1:${port}/mirror/`, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
  delete env.http_proxy;
  delete env.HTTP_PROXY;
  const run = () =>
    new Promise((resolve) => {
      const p = spawn('bash', ['-c', `curl -fsSL http://127.0.0.1:${port}/overlay/mac | bash`], { env });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('exit', (code) => resolve({ code, out }));
    });
  try {
    const r1 = await run();
    assert.strictEqual(r1.code, 0, r1.out);
    const base = path.join(home, 'Library', 'Application Support', 'livespeak-overlay-app');
    assert.ok(fs.existsSync(path.join(base, 'electron-v44.4.5-darwin-arm64', 'Electron.app', 'Contents', 'MacOS', 'Electron')));
    for (const f of APP_FILES) assert.deepStrictEqual(fs.readFileSync(path.join(base, 'app', f)), fs.readFileSync(path.join(APP_DIR, f)), f);
    assert.ok(fs.existsSync(path.join(home, 'Desktop', '字幕浮窗.app')), '桌面上的「字幕浮窗」');
    // 4.11：还有「两侧字幕（全屏）」，打开时带 --full
    const fullApp = path.join(home, 'Desktop', '两侧字幕（全屏）.app');
    assert.ok(fs.existsSync(fullApp), '桌面上的「两侧字幕（全屏）」');
    assert.match(fs.readFileSync(path.join(fullApp, 'Contents', 'script.txt'), 'utf8'), /open-overlay\.sh" & " --full"$/);
    assert.match(fs.readFileSync(path.join(home, 'Desktop', '字幕浮窗.app', 'Contents', 'script.txt'), 'utf8'), /open-overlay\.sh"$/);
    const opened = fs.readFileSync(path.join(home, 'open.log'), 'utf8').trim().split('\n');
    assert.match(opened[0], /^-n .*Electron\.app --args .*livespeak-overlay-app\/app --server=http:\/\/127\.0\.0\.1:\d+$/);
    assert.strictEqual(downloads, 1);
    // 4.11：桌面图标用的小脚本：服务器开着就先取最新的浮窗程序文件，再打开（带上 --full）
    const opener = path.join(base, 'open-overlay.sh');
    fs.writeFileSync(path.join(base, 'app', 'main.js'), '// 旧版\n');
    // （要用不阻塞的方式运行：服务器就在这个测试进程里）
    const runOpener = (...a) =>
      new Promise((resolve) => {
        const p = spawn('bash', [opener, ...a], { env });
        let err = '';
        p.stderr.on('data', (d) => (err += d));
        p.on('exit', (status) => resolve({ status, stderr: err }));
      });
    const r3 = await runOpener('--full');
    assert.strictEqual(r3.status, 0, r3.stderr);
    assert.deepStrictEqual(fs.readFileSync(path.join(base, 'app', 'main.js')), fs.readFileSync(path.join(APP_DIR, 'main.js')), '取到了服务器上最新的 main.js');
    assert.match(fs.readFileSync(path.join(home, 'open.log'), 'utf8').trim().split('\n').pop(), /^-n .*Electron\.app --args .*livespeak-overlay-app\/app --full$/);
    const r2 = await run();
    assert.strictEqual(r2.code, 0, r2.out);
    assert.strictEqual(downloads, 1, '第二次不再下载');
    assert.strictEqual(fs.readFileSync(path.join(home, 'open.log'), 'utf8').trim().split('\n').length, 3);
    // 太旧的 macOS：说明原因，不下载、不打开
    const old = await new Promise((resolve) => {
      const p = spawn('bash', ['-c', `curl -fsSL http://127.0.0.1:${port}/overlay/mac | bash`], { env: { ...env, HOME: path.join(tmp, 'home-old'), FAKE_MACOS: '10.12.6', FAKE_ARM: '0' } });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.on('exit', (code) => resolve({ code, out }));
    });
    assert.strictEqual(old.code, 1);
    assert.match(old.out, /系统太旧/);
    // 服务器没开（还没运行 npm start）：小脚本很快就直接打开（用上次的文件），不会卡住
    await new Promise((r) => srv.close(r));
    const t0 = Date.now();
    const r4 = await runOpener();
    assert.strictEqual(r4.status, 0, r4.stderr);
    assert.ok(Date.now() - t0 < 6000, `用了 ${Date.now() - t0} 毫秒`);
    assert.ok(fs.readFileSync(path.join(base, 'app', 'main.js'), 'utf8').length > 1000, '上次的文件还在');
  } finally {
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
