#!/usr/bin/env node
/**
 * 打开字幕浮窗：半透明、没有标题栏、永远在最上层的字幕条（像同传软件那样浮在 PPT 上面）。
 *
 *   npm run overlay                         （Windows 也可以双击程序文件夹里的「字幕浮窗.bat」）
 *   node overlay/launch.js --full           全屏字幕（4.11）：整块屏幕显示字幕，放在第二个屏幕上，给两侧的大屏用
 *                                           （Windows 双击「字幕全屏.bat」）
 *   node overlay/launch.js --server 192.168.1.20:3000    服务器在另一台电脑上（只要第一次指定，会记住；
 *                                                         也可以在浮窗里直接改）
 *   node overlay/launch.js --reset          位置、大小、服务器地址都恢复默认
 *
 * 第一次运行会自动下载 Electron（开源的桌面程序外壳，约 100MB），放在 overlay/.electron 里，以后直接用。
 * 只需要 Node.js（和服务器一样），不用 npm install。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { electronVersion } = require('./electronVersions');

const PLATFORM = process.platform; // win32 / darwin / linux
// 旧的 Mac（macOS 12 以前）用它还能跑的那一版 Electron（见 electronVersions.js）
const VERSION = electronVersion(PLATFORM, os.release()) || '';
const ARCH = process.arch === 'arm64' ? 'arm64' : 'x64';
const CACHE = path.join(__dirname, '.electron');
const DIR = path.join(CACHE, `v${VERSION}-${PLATFORM}-${ARCH}`);
const ZIP_NAME = `electron-v${VERSION}-${PLATFORM}-${ARCH}.zip`;
const MIRROR = (process.env.ELECTRON_MIRROR || 'https://github.com/electron/electron/releases/download/').replace(/\/?$/, '/');

function binaryPath() {
  if (PLATFORM === 'win32') return path.join(DIR, 'electron.exe');
  if (PLATFORM === 'darwin') return path.join(DIR, 'Electron.app', 'Contents', 'MacOS', 'Electron');
  return path.join(DIR, 'electron');
}

const STALL_MS = 30000; // 连不上、下载到一半这么久没有动静：算失败（下次运行重新下载），不一直等

async function fetchOk(url, signal = AbortSignal.timeout(STALL_MS)) {
  const res = await fetch(url, { redirect: 'follow', signal });
  if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）：${url}`);
  return res;
}

async function downloadTo(url, file) {
  const stalled = new AbortController();
  let timer = null;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(new Error('下载失败：网络停住了，请再运行一次')), STALL_MS);
  };
  alive();
  const res = await fetchOk(url, stalled.signal);
  const total = Number(res.headers.get('content-length')) || 0;
  let got = 0;
  let shown = -1;
  const progress = new Transform({
    transform(chunk, _enc, cb) {
      alive();
      got += chunk.length;
      const pct = total ? Math.floor((got / total) * 100) : -1;
      if (pct !== shown && (pct % 5 === 0 || pct === 100)) {
        shown = pct;
        process.stdout.write(`\r  下载中… ${pct >= 0 ? `${pct}%` : ''} ${(got / 1048576).toFixed(0)} MB   `);
      }
      cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(res.body), progress, fs.createWriteStream(file));
  } catch (e) {
    throw stalled.signal.aborted ? stalled.signal.reason : e;
  } finally {
    clearTimeout(timer);
  }
  process.stdout.write('\n');
}

function sha256(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

function unzip(zip, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const tries =
    PLATFORM === 'darwin'
      ? [['ditto', ['-x', '-k', zip, dest]]]
      : PLATFORM === 'win32'
        ? [
            ['tar', ['-xf', zip, '-C', dest]],
            ['powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`]],
          ]
        : [
            ['unzip', ['-q', '-o', zip, '-d', dest]],
            ['python3', ['-m', 'zipfile', '-e', zip, dest]],
          ];
  for (const [cmd, args] of tries) {
    const r = spawnSync(cmd, args, { stdio: 'ignore' });
    if (r.status === 0) return;
  }
  throw new Error(`解压失败：${zip}`);
}

async function ensureElectron() {
  if (fs.existsSync(binaryPath())) return binaryPath();
  console.log(`第一次使用：下载 Electron ${VERSION}（约 100MB，只需要一次）…`);
  fs.mkdirSync(CACHE, { recursive: true });
  const zip = path.join(CACHE, ZIP_NAME);
  const sums = await (await fetchOk(`${MIRROR}v${VERSION}/SHASUMS256.txt`)).text();
  const line = sums.split('\n').find((l) => l.trim().endsWith(`*${ZIP_NAME}`) || l.trim().endsWith(` ${ZIP_NAME}`));
  if (!line) throw new Error(`没有找到 ${ZIP_NAME} 的校验码：这台电脑的系统（${PLATFORM}-${ARCH}）可能不支持`);
  const expected = line.trim().split(/\s+/)[0].toLowerCase();
  if (!fs.existsSync(zip) || sha256(zip) !== expected) await downloadTo(`${MIRROR}v${VERSION}/${ZIP_NAME}`, zip);
  if (sha256(zip) !== expected) {
    fs.rmSync(zip, { force: true });
    throw new Error('下载的文件不完整（校验码不对），请重新运行一次');
  }
  const tmp = `${DIR}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('  解压中…');
  unzip(zip, tmp);
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.renameSync(tmp, DIR);
  fs.rmSync(zip, { force: true });
  if (PLATFORM !== 'win32') fs.chmodSync(binaryPath(), 0o755);
  console.log('  好了。');
  return binaryPath();
}

/** "--server 地址" 写成 "--server=地址"：浮窗已经开着时，参数转交过去顺序会变，分开写就认不出来了 */
function joinServer(argv) {
  const i = argv.indexOf('--server');
  if (i < 0 || i + 1 >= argv.length) return argv;
  return [...argv.slice(0, i), `--server=${argv[i + 1]}`, ...argv.slice(i + 2)];
}

async function main() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) throw new Error(`需要 Node.js 18 或以上（现在是 ${process.versions.node}）`);
  if (!VERSION) throw new Error('这台 Mac 的系统太旧（字幕浮窗至少要 macOS 10.13）：请用大屏网页（按 F 全屏）');
  const bin = await ensureElectron();
  const args = [path.join(__dirname, 'app'), ...joinServer(process.argv.slice(2))];
  if (PLATFORM === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) args.unshift('--no-sandbox');
  // 浮窗独立运行：这个命令行窗口关掉也没关系；出错信息写在日志里
  const logFile = path.join(CACHE, 'overlay-launch.log');
  const out = fs.openSync(logFile, 'w');
  const child = spawn(bin, args, { detached: true, stdio: ['ignore', out, out], windowsHide: false });
  child.on('error', (e) => {
    console.error(`打不开字幕浮窗：${e.message}`);
    process.exit(1);
  });
  // 等几秒：如果马上就退出了，说明出了问题，把原因打印出来
  const exited = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), 4000);
    child.on('exit', (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });
  if (exited !== null && exited !== 0) {
    const text = fs.readFileSync(logFile, 'utf8').slice(-2000);
    console.error(`字幕浮窗没能打开（退出码 ${exited}）：\n${text}`);
    process.exit(1);
  }
  const full = process.argv.includes('--full');
  if (exited === 0) {
    console.log(full ? '全屏字幕已经打开（字幕程序本来就在运行，交给它打开了）。' : '字幕浮窗已经在运行了（只能开一个）。');
  } else {
    child.unref();
    console.log(
      full
        ? '全屏字幕已经打开：在第二个屏幕上（只有一个屏幕时在屏幕中间，接好第二个屏幕后会自动换过去）。放错了屏幕：鼠标移上去点「换屏幕」。这个命令行窗口可以关掉。'
        : '字幕浮窗已经打开：鼠标移到字幕上会出现工具栏，按住字幕可以拖动，拖边缘改大小。这个命令行窗口可以关掉。',
    );
  }
  process.exit(0);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}

module.exports = { ensureElectron, binaryPath, joinServer, VERSION };
