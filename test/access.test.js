/** 谁能连服务器（4.13）：CONTROL_LOCAL_ONLY、只接受自己的网页连 WebSocket */
const test = require('node:test');
const assert = require('node:assert');
const { createAccess } = require('../lib/access');
const { loadConfig } = require('../lib/config');

test('控制端：默认局域网里都能用；CONTROL_LOCAL_ONLY=on 时只有服务器这台电脑能用', () => {
  const isLocal = (ip) => ip === '127.0.0.1' || ip === '192.168.1.20';
  const open = createAccess({ controlLocalOnly: loadConfig({}).controlLocalOnly, isLocal });
  assert.ok(open.mayControl('127.0.0.1') && open.mayControl('192.168.1.77'));
  const strict = createAccess({ controlLocalOnly: loadConfig({ CONTROL_LOCAL_ONLY: 'on' }).controlLocalOnly, isLocal });
  assert.ok(strict.mayControl('127.0.0.1') && strict.mayControl('192.168.1.20'));
  assert.ok(!strict.mayControl('192.168.1.77'));
  assert.strictEqual(loadConfig({ CONTROL_LOCAL_ONLY: 'off' }).controlLocalOnly, false);
});

test('WebSocket：自己的网页、不是浏览器的程序可以连；别的网站的网页不行', () => {
  const { sameOrigin } = createAccess();
  const req = (host, origin) => ({ headers: { host, ...(origin ? { origin } : {}) } });
  assert.ok(sameOrigin(req('localhost:3000', 'http://localhost:3000')));
  assert.ok(sameOrigin(req('192.168.1.20:3000', 'http://192.168.1.20:3000')));
  assert.ok(sameOrigin(req('mi-iglesia.example', 'https://mi-iglesia.example')));
  assert.ok(sameOrigin(req('localhost:3000')), '没有 Origin（桌面程序、测试工具）');
  assert.ok(!sameOrigin(req('localhost:3000', 'https://evil.example')));
  assert.ok(!sameOrigin(req('localhost:3000', 'http://localhost:8080')));
  assert.ok(!sameOrigin(req('localhost:3000', 'null')));
});
