/**
 * 服务器在另一台电脑上时，在接投影的那台 Mac 上打开字幕浮窗（4.8.1）：
 *   大屏网页上点「浮窗」，会显示一行命令：  curl -fsSL http://服务器地址:3000/overlay/mac | bash
 *   在 Mac 的「终端」里粘贴运行：下载浮窗用的 Electron（第一次，约 100MB）、从服务器取浮窗程序的几个小文件、
 *   在桌面放一个「字幕浮窗」、打开浮窗连上这个服务器。不用装 Node.js，也不用复制程序文件夹。
 * 这里生成那个脚本（overlay/mac-overlay.sh 是模板），并且列出可以从服务器取的浮窗程序文件。
 */
const fs = require('fs');
const path = require('path');
const { bashSelect } = require('../overlay/electronVersions');

// 浮窗程序（overlay/app）里，Mac 上需要的全部文件：只有这几个可以从服务器取（screens.js：4.11 全屏字幕放哪个屏幕）
const APP_FILES = ['package.json', 'main.js', 'preload.js', 'connect.html', 'screens.js'];
const APP_DIR = path.join(__dirname, '..', 'overlay', 'app');
const TEMPLATE = path.join(__dirname, '..', 'overlay', 'mac-overlay.sh');

// 请求头里的 Host（"192.168.1.20:3000"、"localhost:3000"、"[fe80::1]:3000"）：只接受这样的格式，
// 它会原样写进脚本里，所以不能有引号、空格、斜杠之类的字符
const HOST_RE = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)(:\d{1,5})?$/;

/** 请求头里的 Host → 服务器地址 "http://192.168.1.20:3000"；格式不对返回 null */
function serverFromHost(host) {
  const h = String(host || '').trim();
  return HOST_RE.test(h) ? `http://${h}` : null;
}

/** 给 Mac 用的安装 / 打开字幕浮窗的脚本（bash，macOS 自带的 bash 3.2 就能运行） */
function macOverlayScript(server) {
  if (!/^http:\/\//.test(server) || !HOST_RE.test(server.slice(7))) throw new Error(`服务器地址不对：${server}`);
  return fs
    .readFileSync(TEMPLATE, 'utf8')
    .replace(/__SERVER__/g, () => server)
    .replace(/__FILES__/g, () => APP_FILES.join(' '))
    .replace('__SELECT__', () => bashSelect());
}

/** 大屏网页上显示的那一行命令 */
function macOverlayCommand(server) {
  return `curl -fsSL ${server}/overlay/mac | bash`;
}

module.exports = { APP_FILES, APP_DIR, serverFromHost, macOverlayScript, macOverlayCommand };
