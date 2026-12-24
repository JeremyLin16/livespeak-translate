/** 真的启动服务器（模拟翻译，不联网）：重复启动、端口被占、收到乱七八糟的内容时怎么样（4.14） */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const VERSION = require('../package.json').version;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-server-'));
fs.mkdirSync(path.join(dir, 'data'));
for (const f of ['glossary.tsv', 'corrections.txt', 'mishearings.txt', 'common-words.txt']) fs.copyFileSync(path.join(ROOT, 'data', f), path.join(dir, 'data', f));

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function start(port, env = {}) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), TRANSLATION_PROVIDER: 'mock', TRANSLATION_FALLBACK: 'none', MOCK_LATENCY_MS: '20', PUNCTUATION: 'off', BIBLE: 'off', AZURE_SPEECH_KEY: '', DATA_DIR: path.join(dir, 'data'), LOG_DIR: path.join(dir, 'logs'), ...env },
  });
  const s = { child, out: '', code: null };
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.out += d; });
  s.exited = new Promise((r) => child.on('exit', (code) => { s.code = code; r(code); }));
  s.until = (re, ms = 15000) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const t = setInterval(() => {
      if (re.test(s.out)) { clearInterval(t); resolve(); } else if (Date.now() - t0 > ms || s.code !== null) { clearInterval(t); reject(new Error(`没有等到 ${re}：\n${s.out}`)); }
    }, 25);
  });
  return s;
}
const within = (p, ms, what) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error(`${what}：${ms} 毫秒还没有`)), ms).unref())]);

test('4.14 服务器重复启动、端口被别的程序占用：说清楚怎么办，马上退出（以前打一段英文、一直挂着）', async () => {
  const port = await freePort();
  const a = start(port);
  try {
    await a.until(/讲道实时翻译已启动/);
    const b = start(port);
    assert.strictEqual(await within(b.exited, 10000, '第二个服务器退出'), 0);
    assert.match(b.out, /已经开着了，用原来那个就行/);
    assert.doesNotMatch(b.out, /EADDRINUSE|意外错误/);
  } finally {
    a.child.kill();
    await a.exited;
  }
  // 端口上是旧版本的服务器 / 完全不相干的程序
  const reply = { status: { type: 'status', version: '4.1.0' } };
  const other = http.createServer((req, res) => res.end(JSON.stringify(reply.status))).listen(port);
  try {
    await new Promise((r) => other.once('listening', r));
    const c = start(port);
    assert.strictEqual(await within(c.exited, 10000, '退出'), 1);
    assert.match(c.out, /旧版本的服务器（4\.1\.0）还开着/);
    assert.ok(c.out.includes(VERSION));
    reply.status = 'hello';
    const d = start(port);
    assert.strictEqual(await within(d.exited, 10000, '退出'), 1);
    assert.match(d.out, new RegExp(`端口 ${port} 被别的程序占用了`));
  } finally {
    other.close();
  }
});

test('4.14 收到乱七八糟的内容（不是 JSON、类型不对、超大、突然断开）：服务器照常，字幕照常', async () => {
  const port = await freePort();
  const s = start(port);
  try {
    await s.until(/讲道实时翻译已启动/);
    const open = (role, extra = {}) => new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      ws.got = [];
      ws.on('message', (m) => ws.got.push(JSON.parse(m.toString())));
      ws.on('error', () => {});
      ws.on('open', () => { if (role) ws.send(JSON.stringify({ type: 'register', role, sessionId: 'abc', ...extra })); resolve(ws); });
      setTimeout(() => reject(new Error('连不上')), 5000).unref();
    });
    const display = await open('display');
    const cap = await open('capture');
    const TYPES = ['register', 'asr', 'asr-nomatch', 'asr-phrases', 'mixed', 'display-cmd', 'control', 'sermon-info', 'sermon-passage', 'manuscript', 'caption-ack', 'hb-ack', 'ping', 'toString', '__proto__', ''];
    const VALUES = [null, true, -1, 1e99, '', '\u0000', '圣'.repeat(500), [], {}, [[]], { a: { b: 1 } }, 'NaN'];
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const KEYS = ['role', 'sessionId', 'text', 'final', 'utteranceId', 'engine', 'audioStartMs', 'audioEndMs', 'stream', 'mode', 'id', 'cmd', 'action', 'book', 'spec', 'boot', 'lastId', 'gapMs', 'late', 't', 'at', 'cid', 'kind', 'name', 'count', 'why'];
    for (let round = 0; round < 6; round++) {
      const ws = await open(round % 3 === 0 ? null : round % 3 === 1 ? 'display' : 'capture', { sessionId: 'fuzz' });
      ws.send('not json');
      ws.send('null');
      ws.send('[]');
      ws.send('"x"');
      ws.send('5');
      ws.send(Buffer.from([1, 2, 3]));
      for (let i = 0; i < 120; i++) {
        const type = TYPES[rnd(TYPES.length)];
        if (type === 'asr' || type === 'control' || type === 'manuscript' || type === 'sermon-info') continue; // 有副作用的（占住识别、清空）单独测
        const msg = { type };
        for (let k = 0; k < 4; k++) msg[KEYS[rnd(KEYS.length)]] = VALUES[rnd(VALUES.length)];
        ws.send(JSON.stringify(msg));
      }
      ws._socket.destroy(); // 突然断开
    }
    const big = await open('display');
    big.send('x'.repeat(5 * 1024 * 1024)); // 比允许的最大一条还大：只断开这一条连接
    await new Promise((r) => big.once('close', r));
    // 不合规矩的 WebSocket 数据
    const raw = net.connect(port, '127.0.0.1');
    raw.on('error', () => {});
    raw.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    await new Promise((r) => setTimeout(r, 100));
    raw.write(Buffer.from([0xff, 0xff, 0xff, 0xff, 0x00, 0x13]));
    await new Promise((r) => setTimeout(r, 100));
    raw.destroy();
    for (const url of ['/%E0%A4%A', '/../server.js', '/api/overlay/open?mode[]=x', '/overlay-app/..%2f..%2f.env', '/.env', '/overlay/mac']) {
      const res = await fetch(`http://127.0.0.1:${port}${url}`).catch(() => null);
      if (res) assert.ok(!/API_KEY=/.test(await res.text()), url);
    }

    // 正常的一句照样出字幕
    for (const text of [undefined, 5, null, {}]) cap.send(JSON.stringify({ type: 'asr', sessionId: 'abc', text, final: true }));
    cap.send(JSON.stringify({ type: 'asr', sessionId: 'abc', engine: 'azure', utteranceId: 1, text: '神爱世人，甚至把他的独生子赐给我们。', final: true }));
    await within((async () => { while (!display.got.some((m) => m.type === 'caption')) await new Promise((r) => setTimeout(r, 20)); })(), 5000, '字幕');
    assert.doesNotMatch(s.out, /意外错误|处理消息出错/, s.out);
    assert.strictEqual(s.code, null);
    display.close();
    cap.close();
  } finally {
    s.child.kill();
    await s.exited;
  }
});
