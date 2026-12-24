/**
 * 黑窗口（命令行窗口）被点了一下，字幕也不会停（4.14）。
 *
 * Windows 的命令行窗口，用鼠标在里面点一下、选中几个字，就进入"选择"状态：这时程序往窗口里写字会一直卡着，
 * 直到有人按 Esc 或回车。服务器每上一条字幕都要往窗口里写一行，所以有人碰一下黑窗口，整个服务器就停住、字幕全停；
 * 按了键以后，攒着的字幕又一下子全涌出来。
 *
 * 所以往窗口里写字交给另一个小进程：窗口卡住时卡的是它，服务器照常工作。攒得太多就先跳过（记录文件里都有）。
 * 小进程开不起来、中途没了：改回自己写，和以前一样。Mac 的「终端」没有这个问题，不用它。
 */
const { spawn } = require('child_process');
const { format } = require('util');

const MAX_QUEUED = 256 * 1024; // 攒着没写出去的最多这么多（约两千条字幕）
const KINDS = ['log', 'info', 'warn', 'error'];
// 收到什么就往窗口里写什么。Ctrl+C 会同时发给它：不理，等服务器走了（管道关了）自己退出
const CHILD = "for(const s of ['SIGINT','SIGTERM','SIGHUP','SIGBREAK']){try{process.on(s,()=>{})}catch{}};process.stdin.pipe(process.stdout)";

/** 平时在 Windows 的命令行窗口里运行才需要；LIVESPEAK_CONSOLE_RELAY=1 / 0 可以强制打开、关掉 */
function wanted(env = process.env) {
  const v = String(env.LIVESPEAK_CONSOLE_RELAY || '').trim();
  if (v) return /^(1|on|yes|true)$/i.test(v);
  return process.platform === 'win32' && Boolean(process.stdout.isTTY);
}

function relayConsole({ enabled = wanted(), spawnFn = spawn, maxQueued = MAX_QUEUED } = {}) {
  const own = Object.fromEntries(KINDS.map((k) => [k, console[k].bind(console)]));
  const relay = { active: false, skipped: 0, stop() {} };
  if (!enabled) return relay;
  let child;
  try {
    child = spawnFn(process.execPath, ['-e', CHILD], { stdio: ['pipe', 'inherit', 'inherit'] });
  } catch {
    return relay;
  }
  const pipe = child.stdin;
  const off = () => {
    relay.active = false;
  };
  child.on('error', off);
  child.on('exit', off);
  pipe.on('error', off);
  relay.active = true;
  for (const k of KINDS) {
    console[k] = (...args) => {
      if (!relay.active) return own[k](...args);
      if (pipe.writableLength > maxQueued) {
        relay.skipped++;
        return;
      }
      const gap = relay.skipped ? `……（这个窗口刚才停住了，中间 ${relay.skipped} 行没有显示，记录文件里都有）\n` : '';
      relay.skipped = 0;
      pipe.write(`${gap}${format(...args)}\n`);
    };
  }
  /** 要退出了：改回自己写，最后几行才来得及显示 */
  relay.stop = () => {
    for (const k of KINDS) console[k] = own[k];
    relay.active = false;
    pipe.end();
  };
  return relay;
}

module.exports = { relayConsole, wanted };
