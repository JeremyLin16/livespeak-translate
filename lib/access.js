/**
 * 谁能连服务器（4.13）：
 *  - 控制端：默认局域网里的电脑都能用（和以前一样）。.env 里写 CONTROL_LOCAL_ONLY=on，就只有服务器这台电脑能用——
 *    会众的手机和大屏连的是同一个 Wi-Fi 时，建议打开：别人打开控制端的网址也清空不了大屏、换不到 Azure 令牌
 *  - 别的网站：浏览器里开着的别的网页也能悄悄连 ws://localhost:3000，所以只接受从这个服务器自己的网页连过来的
 */
const { isSameMachine } = require('./overlayLauncher');

function createAccess({ controlLocalOnly = false, isLocal = isSameMachine } = {}) {
  return {
    controlLocalOnly,
    /** 这个地址能不能当控制端 */
    mayControl: (ip) => !controlLocalOnly || isLocal(ip),
    /** 浏览器连 WebSocket 时会带上网页的地址（Origin）：要和服务器的地址一样。不是浏览器的程序不带，照常 */
    sameOrigin(req) {
      const origin = req.headers.origin;
      if (!origin) return true;
      try {
        return new URL(origin).host === String(req.headers.host || '').toLowerCase();
      } catch {
        return false;
      }
    },
  };
}

module.exports = { createAccess };
