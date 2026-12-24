/**
 * 字幕浮窗用哪个版本的 Electron（开源的桌面程序外壳，launch.js 和 Mac 上的一行安装命令都用这里的表）。
 *
 * 新版 Electron 不支持旧的 macOS：Electron 44 要 macOS 13 以上，43 是支持 macOS 12 的最后一版，
 * 37 → macOS 11，32 → macOS 10.15，26 → macOS 10.13 / 10.14（见 electronjs.org 各版本的发布说明）。
 * 接大屏的 Mac 如果比较旧，就自动用它能跑的那一版（浮窗用到的功能这些版本都有）。
 * 只依赖 Node.js 自带的模块（launch.js 不用 npm install 也能运行）。
 */
const DEFAULT = '44.4.5'; // Windows、Linux，以及 macOS 13 以上

const MAC = [
  { min: [13, 0], version: '44.4.5' },
  { min: [12, 0], version: '43.8.6' },
  { min: [11, 0], version: '37.10.3' },
  { min: [10, 15], version: '32.3.3' },
  { min: [10, 13], version: '26.6.10' },
];

/** macOS 版本（major, minor）能用的 Electron；太旧（10.12 以前）返回 null */
function forMac(major, minor = 0) {
  const n = Number(major) * 100 + Number(minor);
  for (const e of MAC) if (n >= e.min[0] * 100 + e.min[1]) return e.version;
  return null;
}

/** Node.js 的 os.release()（Darwin 内核版本，例如 "22.6.0"）→ macOS 版本 [major, minor] */
function macFromDarwin(release) {
  const d = parseInt(String(release || ''), 10);
  if (!Number.isFinite(d)) return [0, 0];
  if (d >= 20) return [d - 9, 0]; // Darwin 20 = macOS 11 Big Sur，21 = 12，22 = 13 Ventura……
  return [10, d - 4]; // Darwin 19 = macOS 10.15，18 = 10.14，17 = 10.13
}

/** 这台电脑用哪个版本（platform = process.platform，release = os.release()） */
function electronVersion(platform, release) {
  if (platform !== 'darwin') return DEFAULT;
  const [major, minor] = macFromDarwin(release);
  return forMac(major, minor);
}

/** 生成 Mac 安装命令（bash）里按 macOS 版本选 Electron 的那几行：OSNUM = 主版本 × 100 + 次版本 */
function bashSelect() {
  return MAC.map((e, i) => `${i ? 'elif' : 'if'} [ "$OSNUM" -ge ${e.min[0] * 100 + e.min[1]} ]; then EV=${e.version}`).join('\n  ') + '\n  fi';
}

module.exports = { DEFAULT, MAC, forMac, macFromDarwin, electronVersion, bashSelect };
