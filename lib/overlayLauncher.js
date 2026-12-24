/**
 * 在服务器这台电脑上打开"字幕浮窗"（overlay/ 里的桌面小程序：半透明、没有标题栏、永远在最上层），
 * 或者"全屏字幕"（4.11：同一个小程序，整块屏幕显示字幕，放在这台电脑的第二个屏幕上，给两侧的大屏用）。
 * 大屏网页、控制端点一下「浮窗」，服务器就运行 overlay/launch.js：
 *   - 第一次会先下载浮窗程序（Electron，约 100MB，只下载一次），这里把下载进度报给网页
 *   - 已经开着的话，只是把它拿到最前面（小程序自己保证只开一个）
 */
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

class OverlayLauncher {
  /**
   * @param {object} o
   * @param {string} o.root        程序文件夹（overlay/launch.js 在里面）
   * @param {function} [o.spawnFn] 测试用
   */
  constructor({ root, serverUrl = '', spawnFn = spawn, nodePath = process.execPath, log = console, now = Date.now } = {}) {
    this.root = root;
    this.serverUrl = serverUrl; // 小窗连哪个服务器：就是这台电脑上的这个服务器（http://localhost:端口）
    this.spawnFn = spawnFn;
    this.nodePath = nodePath;
    this.log = log;
    this.now = now;
    this.child = null;
    this.state = 'idle'; // idle | starting | downloading | unpacking | open | error
    this.progress = null; // 下载进度（%）
    this.message = '';
    this.since = now();
    this.full = false; // 这一次打开的是不是全屏字幕
  }

  status() {
    return { state: this.state, progress: this.progress, message: this.message, since: this.since, busy: Boolean(this.child), mode: this.full ? 'full' : 'overlay' };
  }

  _set(state, message = this.message, progress = this.progress) {
    this.state = state;
    this.message = message;
    this.progress = progress;
    this.since = this.now();
  }

  /** 打开（或拿到最前面）。正在打开时再点一次，不会再开一个。full = true：全屏字幕 */
  open({ full = false } = {}) {
    if (this.child) return this.status();
    this.full = Boolean(full);
    const what = this.full ? '全屏字幕' : '字幕浮窗';
    this._set('starting', `正在打开${what}…`, null);
    let child;
    try {
      const args = [path.join(this.root, 'overlay', 'launch.js')];
      if (this.serverUrl) args.push('--server', this.serverUrl);
      if (this.full) args.push('--full');
      child = this.spawnFn(this.nodePath, args, {
        cwd: this.root,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: process.env,
      });
    } catch (e) {
      this._set('error', `打不开${what}：${e.message}`);
      return this.status();
    }
    this.child = child;
    let errText = '';
    let out = '';
    child.stdout.on('data', (d) => {
      out = (out + String(d)).slice(-4000);
      this._onOutput(String(d));
    });
    child.stderr.on('data', (d) => {
      errText = (errText + String(d)).slice(-2000);
    });
    child.on('error', (e) => {
      this.child = null;
      this._set('error', `打不开${what}：${e.message}`);
    });
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = null;
      if (code === 0) {
        this._set('open', `${what}已经打开`, null);
      } else {
        const why = (errText || out).trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
        this._set('error', explain(why, what));
        this.log.warn(`[${what}] 没能打开：${why}`);
      }
    });
    return this.status();
  }

  _onOutput(s) {
    for (const part of s.split(/[\r\n]+/)) {
      if (!part.trim()) continue;
      if (/第一次使用|下载中/.test(part)) {
        const m = /(\d+)%/.exec(part);
        this._set('downloading', '第一次使用：正在下载浮窗程序（约 100MB，只下载这一次）', m ? Number(m[1]) : this.progress);
      } else if (/解压中/.test(part)) {
        this._set('unpacking', '正在解压浮窗程序…', 100);
      }
    }
  }
}

/** 把 launch.js 的报错换成现场能看懂的话 */
function explain(why, what = '字幕浮窗') {
  const w = String(why || '');
  if (/下载失败|fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT|getaddrinfo/i.test(w)) {
    return `下载浮窗程序失败（这台电脑要能上网，第一次需要下载约 100MB）：${w.slice(0, 160)}`;
  }
  if (/Node\.js 18/.test(w)) return w;
  return `${what}没能打开：${w.slice(0, 200) || '原因不明'}`;
}

/** 这个请求是不是从服务器这台电脑自己发来的（大屏网页开在这台电脑上，小窗才会出现在它面前） */
function isSameMachine(remoteAddress) {
  const a = String(remoteAddress || '').replace(/^::ffff:/, '');
  if (!a) return false;
  if (a === '127.0.0.1' || a === '::1' || a.startsWith('127.')) return true;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (String(i.address).replace(/^::ffff:/, '') === a) return true;
  }
  return false;
}

module.exports = { OverlayLauncher, isSameMachine };
