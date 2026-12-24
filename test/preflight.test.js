/** 开始前的检查、Azure 免费层用了几小时、Azure 不让用了（4.14） */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { Preflight } = require('../lib/preflight');
const { AzureHours, tierOf } = require('../lib/azureHours');
const { AzureTokenIssuer } = require('../lib/azureSpeech');
const { refusal, explainCancel } = require('../public/azure-asr.js');
const { createFakeCloud } = require('../sim/fakeCloud');

const ROOT = path.join(__dirname, '..');
const HOUR = 3600000;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ls-pre-'));
const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

test('4.14 检查：每一项都真的试一次，互不影响；没有回应的到时间就算不能用', async () => {
  let changes = 0;
  let aborted = false;
  const p = new Preflight({
    timeoutMs: 60,
    onChange: () => changes++,
    tests: [
      { name: 'azure', run: async () => 'S0' },
      { name: 'gemini', run: async () => { throw new Error('402 额度用完了'); } },
      { name: 'deepl', run: (signal) => new Promise(() => signal.addEventListener('abort', () => { aborted = true; })) },
      { name: 'x', run: () => { throw new Error('一开始就抛错'); } },
    ],
  });
  assert.strictEqual(p.due, true, '还没有查过');
  const running = p.run();
  assert.strictEqual(p.status().running, true);
  assert.strictEqual(p.due, false, '正在查');
  assert.deepStrictEqual(await p.run(), [], '正在查的时候再叫一次：不会重复查');
  const items = await running;
  assert.deepStrictEqual(items.map((x) => [x.name, x.ok]), [['azure', true], ['gemini', false], ['deepl', false], ['x', false]]);
  assert.strictEqual(items[0].note, 'S0');
  assert.match(items[1].error, /402/);
  assert.match(items[2].error, /没有回应/);
  assert.match(items[3].error, /一开始就抛错/);
  assert.ok(aborted, '到时间了，请求也取消');
  assert.strictEqual(changes, 2);
  assert.strictEqual(new Preflight({}).status(), null, '没有要查的（模拟翻译）：什么都不显示');
});

test('4.14 检查：都好的，十分钟以后才需要再查；有不行的，随时可以再查', async () => {
  let now = 1000;
  let good = false;
  const p = new Preflight({ now: () => now, tests: [{ name: 'gemini', run: async () => { if (!good) throw new Error('x'); } }] });
  await p.run();
  assert.strictEqual(p.due, true);
  good = true;
  await p.run();
  assert.strictEqual(p.due, false);
  now += 11 * 60000;
  assert.strictEqual(p.due, true);
});

test('4.14 Azure 令牌里写着是免费层还是标准层；看不懂就当不知道', () => {
  assert.strictEqual(tierOf(jwt({ 'product-id': 'SpeechServices.F0' })), 'free');
  assert.strictEqual(tierOf(jwt({ 'product-id': 'SpeechServices.S0' })), 'standard');
  for (const t of ['', undefined, 'abc', 'a.b.c', jwt({}), jwt({ 'product-id': 'Something.Else' })]) assert.strictEqual(tierOf(t), '');
});

test('4.14 Azure 免费层用了几小时：按换令牌的次数算，跨月从 0 开始，重启以后接着算', () => {
  const file = path.join(tmp(), 'h.json');
  let now = Date.UTC(2026, 11, 20, 10, 0, 0);
  const h = new AzureHours({ file, now: () => now });
  h.tick(); // 开始识别
  for (let i = 0; i < 15; i++) { now += 4 * 60000; h.tick(); } // 一小时
  assert.strictEqual(h.status().hours, 1);
  now += 5 * 60000; // 停了，5 分钟后重新开始：不把中间全算进去也没关系，差几分钟
  h.tick();
  now += 7 * 24 * HOUR;
  h.tick(); // 下个星期天：不会把一整个星期算进去
  assert.ok(h.status().hours <= 1.2, String(h.status().hours));
  const again = new AzureHours({ file, now: () => now });
  assert.strictEqual(again.status().hours, h.status().hours, '重启以后接着算');
  now = Date.UTC(2027, 0, 3, 10, 0, 0);
  assert.strictEqual(again.status().hours, 0, '新的一个月');
  again.tick();
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).month, '2027-01');
  assert.strictEqual(new AzureHours({ file, now: () => now }).status().hours, again.status().hours);
});

test('4.14 第一次用：这个月前面几场从讲道记录里算出来（只算 Azure 的，停了很久的空档不算）', () => {
  const dir = tmp();
  const t0 = Date.UTC(2026, 11, 6, 10, 0, 0);
  const rows = (engine, from, minutes) => Array.from({ length: minutes + 1 }, (_, i) => JSON.stringify({ t: from + i * 60000, type: 'asr', engine, text: '神爱世人' })).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, '2026-12-06_10-00-00_asr.jsonl'), rows('azure', t0, 60) + rows('azure', t0 + 3 * HOUR, 30));
  fs.writeFileSync(path.join(dir, '2026-12-13_10-00-00_asr.jsonl'), rows('chrome', t0, 60));
  fs.writeFileSync(path.join(dir, '2026-11-29_10-00-00_asr.jsonl'), rows('azure', t0, 60));
  const h = new AzureHours({ file: path.join(dir, 'h.json'), logDir: dir, now: () => Date.UTC(2026, 11, 20) });
  assert.strictEqual(h.status().hours, 1.5);
  assert.strictEqual(new AzureHours({ file: path.join(dir, 'h2.json'), logDir: path.join(dir, 'nope') }).status().hours, 0);
});

test('4.14 Azure 拒绝的原因分得清：免费时间用完、key 不对、设置不对；网络问题不算拒绝', () => {
  // 浏览器版 SDK：额度用完时给的代码是 BadRequestParameters，只有文字里写着 Quota exceeded
  assert.strictEqual(refusal('BadRequestParameters', 'Quota exceeded. Cid: 1 websocket error code: 1007'), 'quota');
  assert.strictEqual(refusal('Forbidden', ''), 'quota');
  assert.strictEqual(refusal('', 'Azure 说用量超过了：这个月的免费 5 小时用完了'), 'quota', '换令牌的时候就说用完了');
  assert.strictEqual(refusal('AuthenticationFailure', 'websocket error code: 1006'), 'key');
  assert.strictEqual(refusal('', 'Azure 不接受这个 key（401）：检查 .env'), 'key');
  assert.strictEqual(refusal('BadRequestParameters', 'Invalid parameter'), 'settings');
  for (const c of ['ConnectionFailure', 'ServiceTimeout', 'ServiceUnavailable', 'TooManyRequests', 'RuntimeError', '']) assert.strictEqual(refusal(c, 'websocket error code: 1006'), '', c);
  assert.match(explainCancel('BadRequestParameters', 'Quota exceeded. 1007'), /免费 5 小时用完了/);
  assert.match(explainCancel('BadRequestParameters', 'bad'), /不接受当前的识别设置/);
  assert.match(explainCancel('ConnectionFailure', 'websocket error code: 1006'), /网络断了/);
  assert.match(explainCancel('RuntimeError', 'Unable to contact server. StatusCode: 0, undefined Reason:  '), /网络断了/, '真的 SDK 断线时第一次给的是 RuntimeError');
});

test('4.14 换令牌：网络抖一下自己再试；错误写成看得懂的话，不带一段 JSON', async () => {
  const issuer = (replies) => {
    let n = 0;
    const it = new AzureTokenIssuer({
      key: 'k', region: 'westeurope',
      fetchImpl: async () => {
        const r = replies[Math.min(n++, replies.length - 1)];
        if (r instanceof Error) throw r;
        return { ok: r[0] === 200, status: r[0], text: async () => r[1] };
      },
    });
    return { it, calls: () => n };
  };
  const reset = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  const a = issuer([reset, [200, 'jwt']]);
  assert.strictEqual((await a.it.getToken()).token, 'jwt');
  assert.strictEqual(a.calls(), 2);
  const nx = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }) });
  await assert.rejects(issuer([nx]).it.getToken(), /连不上 Azure（westeurope，.*ENOTFOUND.*AZURE_SPEECH_REGION/);
  const e401 = await issuer([[401, '{"error":{"code":"401","message":"Access denied due to invalid subscription key."}}']]).it.getToken().catch((e) => e.message);
  assert.match(e401, /不接受这个 key（401）/);
  assert.doesNotMatch(e401, /[{}]|Access denied/);
  await assert.rejects(issuer([[403, '{"error":{"code":"403","message":"Access denied due to Virtual Network/Firewall rules."}}']]).it.getToken(), /403.*Firewall/);
  await assert.rejects(issuer([[403, '{"error":{"code":"403","message":"Out of call volume quota for SpeechServices.F0 pricing tier."}}']]).it.getToken(), /免费 5 小时用完了/);
  await assert.rejects(issuer([[500, '<html><body>Oops</body></html>']]).it.getToken(), /失败（500）：Oops/);
});

test('4.14 服务器：控制端一打开就看得到三样能不能用；充值以后点"再检查一次"马上恢复；检查不算进用量', async () => {
  const cloud = createFakeCloud({ latency: { gemini: () => 30, deepl: () => 20 } });
  await cloud.listen();
  cloud.azureTier = 'F0';
  cloud.faults.gemini402 = 1;
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'data'));
  for (const f of ['glossary.tsv', 'corrections.txt', 'mishearings.txt', 'common-words.txt']) fs.copyFileSync(path.join(ROOT, 'data', f), path.join(dir, 'data', f));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), DATA_DIR: path.join(dir, 'data'), LOG_DIR: path.join(dir, 'logs'), PUNCTUATION: 'off', BIBLE: 'off', TRANSLATION_PROVIDER: 'gemini', TRANSLATION_FALLBACK: 'deepl',
      GEMINI_API_KEY: 'fake', GEMINI_API_URL: `${cloud.url}/v1beta`, DEEPL_API_KEY: 'fake:fx', DEEPL_API_URL: `${cloud.url}/v2/translate`, ASR_ENGINE: 'azure',
      AZURE_SPEECH_KEY: 'fake', AZURE_SPEECH_REGION: 'westeurope', AZURE_SPEECH_TOKEN_URL: `${cloud.url}/sts/v1.0/issueToken`,
    },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  let ws;
  try {
    const until = async (fn, what) => {
      for (const t0 = Date.now(); Date.now() - t0 < 15000; await new Promise((r) => setTimeout(r, 30))) { const v = fn(); if (v) return v; }
      throw new Error(`没有等到：${what}\n${out}`);
    };
    await until(() => /讲道实时翻译已启动/.test(out), '启动');
    let st = null;
    const warnings = [];
    ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.on('message', (d) => { const m = JSON.parse(d); if (m.type === 'status') st = m; if (m.type === 'warning') warnings.push(m); });
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'register', role: 'capture' }));
    await until(() => st && st.checks && !st.checks.running && st.checks.items.length === 3 && st.engineTrouble && st.azureFree, '检查完');
    assert.deepStrictEqual(st.checks.items.map((x) => [x.name, x.ok]), [['azure', true], ['gemini', false], ['deepl', true]]);
    assert.strictEqual(st.engineTrouble.kind, 'quota');
    assert.strictEqual(st.engineTrouble.fallback, 'deepl');
    assert.strictEqual(st.engineTrouble.fallbacks, 0, '检查不算"DeepL 翻了几段"');
    assert.deepStrictEqual(st.azureFree, { hours: 0, free: 5 });
    cloud.faults.gemini402 = 0;
    ws.send(JSON.stringify({ type: 'check' }));
    await until(() => st.checks.items.every((x) => x.ok) && !st.checks.running && !st.engineTrouble, '恢复');
    assert.ok(warnings.some((w) => w.good && /恢复了/.test(w.message)));
    assert.strictEqual(st.usage.requests, 0, '检查用的请求不算进"用了多少"');
    assert.ok(!fs.existsSync(path.join(dir, 'logs')) || !fs.readdirSync(path.join(dir, 'logs')).some((f) => f.endsWith('_asr.jsonl')), '只是检查，不建讲道记录');
    // 讲道正在进行：不检查
    const asked = cloud.stats.gemini.requests;
    ws.send(JSON.stringify({ type: 'asr', sessionId: 's', utteranceId: 1, text: '神爱世人', final: false }));
    await new Promise((r) => setTimeout(r, 150));
    const items = st.checks.at;
    ws.send(JSON.stringify({ type: 'check' }));
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(st.checks.at, items);
    assert.ok(cloud.stats.gemini.requests - asked <= 3);
  } finally {
    if (ws) ws.close();
    const gone = new Promise((r) => child.on('exit', r));
    child.kill();
    await gone;
    await cloud.close();
  }
});
