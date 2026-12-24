/** 用电脑默认的浏览器打开网页、结果文件（Windows、Mac）；打不开就算了，屏幕上会写着在哪里 */
const { spawn } = require('child_process');

function openUrl(target) {
  const cmd = { win32: ['cmd', ['/c', 'start', '', target]], darwin: ['open', [target]] }[process.platform];
  if (!cmd) return;
  try {
    spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {
    /* 打不开也没关系 */
  }
}

module.exports = { openUrl };
