const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawn } = require('child_process');
const { relayConsole } = require('../lib/consoleRelay');

const LIB = JSON.stringify(path.join(__dirname, '..', 'lib', 'consoleRelay'));

test('4.14 黑窗口卡住了（没有人在读它的输出）：服务器照常工作，窗口恢复以后接着显示', async (t) => {
  // 先猛写一通，写到真的塞满为止（小进程起得慢的时候，前面几行会先被跳过，要接着写），每 50 毫秒报一次"我还活着"；收到 'more' 再写一行
  const code = `
    const { relayConsole } = require(${LIB});
    const relay = relayConsole({ enabled: true, maxQueued: 50000 });
    let i = 0;
    const fill = () => { for (let k = 0; k < 200; k++) console.log('第 ' + (++i) + ' 行 ' + 'x'.repeat(200)); if (i < 4000 || relay.skipped < 300) setTimeout(fill, 5); };
    fill();
    setInterval(() => process.send({ i, skipped: relay.skipped }), 50);
    process.on('message', () => { console.warn('窗口恢复了', { a: 1 }); relay.stop(); console.log('最后一行'); setTimeout(() => process.exit(0), 200); });
  `;
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL')); // 中间没通过的话也不能留着它（测试会一直不结束）
  const beats = [];
  child.on('message', (m) => beats.push(m));
  const t0 = Date.now();
  while (Date.now() - t0 < 20000 && !(beats.length > 5 && beats[beats.length - 1].i >= 4000 && beats[beats.length - 1].skipped >= 300)) await new Promise((r) => setTimeout(r, 50));
  const last = beats[beats.length - 1];
  assert.ok(last && last.i >= 4000, `没有卡住：${JSON.stringify(last)}`);
  assert.ok(last.skipped > 0, '攒太多的先跳过');
  // 窗口恢复：把攒着的读出来
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  await new Promise((r) => setTimeout(r, 400));
  child.send('more');
  await new Promise((r) => child.stdout.on('end', r));
  assert.match(out, /^第 1 行 x/);
  assert.match(out, /中间 \d+ 行没有显示[\s\S]*窗口恢复了 { a: 1 }/);
  assert.match(out, /最后一行/);
});

test('小进程开不起来：改回自己写；平时（不是 Windows 的命令行窗口）不用它', () => {
  const before = console.log;
  const r = relayConsole({ enabled: true, spawnFn: () => { throw new Error('no'); } });
  assert.strictEqual(r.active, false);
  assert.strictEqual(console.log, before);
  assert.strictEqual(relayConsole({ enabled: false }).active, false);
  assert.strictEqual(console.log, before);
});
