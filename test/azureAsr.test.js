/**
 * Azure 识别（public/azure-asr.js）的测试：用一个"假的微软语音 SDK"模拟识别事件，
 * 检查发给服务器的消息、热词、识别设置、断线重连、换令牌。不需要联网，也不需要 Azure key。
 */
const test = require('node:test');
const assert = require('node:assert');
const { AzureAsrEngine, applySettings, continuesPending } = require('../public/azure-asr');
const { AzureTokenIssuer, buildPhraseList } = require('../lib/azureSpeech');
const { Glossary } = require('../lib/glossary');
const { PassageMatcher } = require('../lib/passage');
const path = require('path');

function fakeSdk() {
  const created = [];
  const sdk = {
    PropertyId: {
      Speech_SegmentationSilenceTimeoutMs: 31,
      Speech_SegmentationStrategy: 33,
      SpeechServiceResponse_PostProcessingOption: 40,
      SpeechServiceResponse_StablePartialResultThreshold: 42,
    },
    ProfanityOption: { Masked: 0, Removed: 1, Raw: 2 },
    ResultReason: { NoMatch: 0, RecognizedSpeech: 3 },
    CancellationReason: { Error: 1, EndOfStream: 2 },
    CancellationErrorCode: { 0: 'NoError', 1: 'AuthenticationFailure', 4: 'ConnectionFailure' },
    SpeechConfig: {
      fromAuthorizationToken(token, region) {
        return {
          token,
          region,
          props: {},
          setProperty(k, v) { this.props[k] = v; },
          setProfanity(p) { this.profanity = p; },
        };
      },
    },
    SpeechRecognizer: class {
      constructor(speechConfig, audioConfig) {
        this.speechConfig = speechConfig;
        this.audioConfig = audioConfig;
        this.started = false;
        this.closed = false;
        created.push(this);
      }
      startContinuousRecognitionAsync(ok) { this.started = true; if (ok) ok(); }
      stopContinuousRecognitionAsync(ok) { this.stopped = true; if (ok) ok(); }
      close() { this.closed = true; }
    },
    PhraseListGrammar: {
      fromRecognizer(r) {
        const g = { phrases: [], weight: null, addPhrases(p) { this.phrases.push(...p); }, setWeight(w) { this.weight = w; }, clear() { this.phrases = []; } };
        r.grammar = g;
        return g;
      },
    },
  };
  return { sdk, created };
}

function fakeTimers() {
  let now = 0;
  let seq = 0;
  const jobs = new Map();
  const t = {
    now: () => now,
    setTimeout(f, ms) { const id = ++seq; jobs.set(id, { at: now + ms, f }); return id; },
    clearTimeout(id) { jobs.delete(id); },
    setInterval(f, ms) { const id = ++seq; jobs.set(id, { at: now + ms, f, every: ms }); return id; },
    clearInterval(id) { jobs.delete(id); },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...jobs.entries()].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, j] = due;
        now = j.at;
        if (j.every) j.at += j.every;
        else jobs.delete(id);
        await j.f();
        await new Promise((r) => setImmediate(r));
      }
      now = end;
    },
  };
  return t;
}

const flush = () => new Promise((r) => setImmediate(r));

function setup(settings = {}) {
  const { sdk, created } = fakeSdk();
  const timers = fakeTimers();
  const sent = [];
  const statuses = [];
  let tokenN = 0;
  const engine = new AzureAsrEngine({
    sdk,
    getToken: async () => ({ token: `tok${++tokenN}`, region: 'westeurope' }),
    getAudioConfig: async () => ({ mic: true }),
    // 声音时间（audioStartMs / audioEndMs）另外单独测，这里只看发给服务器的文字和编号
    send: ({ audioStartMs, audioEndMs, words, ...m }) => sent.push(m),
    onStatus: (k, d) => statuses.push([k, d]),
    settings: { phrases: ['以弗所书', '悖逆之子'], ...settings },
    timers,
  });
  return { sdk, created, timers, sent, statuses, engine };
}

// offset、duration 的单位是 100 纳秒（和 SDK 一样）；这里用毫秒写，再换算
const partial = (text, offsetMs = 0, durMs = 1000) => ({ result: { text, offset: offsetMs * 1e4, duration: durMs * 1e4 } });
const final = (sdk, text, offset = 0) => ({ result: { text, offset, reason: sdk.ResultReason.RecognizedSpeech } });

test('Azure：启动时用临时令牌、中文、不遮挡"不雅"词、带上热词', async () => {
  const { engine, created, sdk } = setup({ segmentation: 'semantic', postProcessing: 'PostRefinement', stablePartial: 3, phraseWeight: 1.5 });
  await engine.start();
  const rec = created[0];
  assert.ok(rec.started);
  assert.strictEqual(rec.speechConfig.token, 'tok1');
  assert.strictEqual(rec.speechConfig.region, 'westeurope');
  assert.strictEqual(rec.speechConfig.speechRecognitionLanguage, 'zh-CN');
  assert.strictEqual(rec.speechConfig.profanity, sdk.ProfanityOption.Raw);
  assert.strictEqual(rec.speechConfig.props[33], 'Semantic');
  assert.strictEqual(rec.speechConfig.props[31], undefined, '按意思断句时不能再设置停顿时长');
  assert.strictEqual(rec.speechConfig.props[40], 'PostRefinement');
  assert.strictEqual(rec.speechConfig.props[42], '3');
  assert.deepStrictEqual(rec.grammar.phrases, ['以弗所书', '悖逆之子']);
  assert.strictEqual(rec.grammar.weight, 1.5);
  await engine.stop();
});

test('Azure：停顿时长可以设成毫秒数；没设置的项不发送', () => {
  const { sdk } = fakeSdk();
  const sc = applySettings(sdk, sdk.SpeechConfig.fromAuthorizationToken('t', 'r'), { segmentation: '400' });
  assert.strictEqual(sc.props[31], '400');
  assert.strictEqual(sc.props[33], undefined);
  assert.strictEqual(sc.props[40], undefined);
  const sc2 = applySettings(sdk, sdk.SpeechConfig.fromAuthorizationToken('t', 'r'), { postProcessing: 'none' });
  assert.strictEqual(sc2.props[40], undefined);
  assert.strictEqual(sc2.endpointId, undefined);
});

test('Azure：设置了自定义语音模型（Custom Speech）的 endpoint ID 时用它', () => {
  const { sdk } = fakeSdk();
  const sc = applySettings(sdk, sdk.SpeechConfig.fromAuthorizationToken('t', 'r'), { endpointId: 'abc-123' });
  assert.strictEqual(sc.endpointId, 'abc-123');
});

test('Azure：中间结果和定稿转成和 Chrome 一样的消息，句子编号依次增加', async () => {
  const { engine, created, sent, sdk } = setup();
  await engine.start();
  const rec = created[0];
  rec.recognizing(rec, partial('其实梦游', 100));
  rec.recognizing(rec, partial('其实梦游在医学上', 100));
  rec.recognized(rec, final(sdk, '其实梦游在医学上，', 100));
  rec.recognizing(rec, partial('叫做状态', 900));
  assert.deepStrictEqual(sent, [
    { utteranceId: 1, text: '其实梦游', final: false },
    { utteranceId: 1, text: '其实梦游在医学上', final: false },
    { utteranceId: 1, text: '其实梦游在医学上，', final: true },
    { utteranceId: 2, text: '叫做状态', final: false },
  ]);
  await engine.stop();
  assert.deepStrictEqual(sent[sent.length - 1], { utteranceId: 2, text: '叫做状态', final: true, reason: 'stop' }, '停止时没定稿的那句也要发出去');
  assert.ok(rec.stopped && rec.closed);
});

test('Azure：没等到定稿就开始了下一句 / 定稿是空的 → 按中间结果定稿，不丢字', async () => {
  const { engine, created, sent, sdk } = setup();
  await engine.start();
  const rec = created[0];
  rec.recognizing(rec, partial('第一句', 0, 1200));
  rec.recognizing(rec, partial('第二句', 5000, 800));
  rec.recognized(rec, { result: { text: '', reason: sdk.ResultReason.NoMatch, offset: 5000 } });
  assert.deepStrictEqual(sent.filter((m) => m.final), [
    { utteranceId: 1, text: '第一句', final: true, reason: 'lost-final' },
    { utteranceId: 2, text: '第二句', final: true, reason: 'nomatch' },
  ]);
  await engine.stop();
});

test('Azure：断线后自动重连（换新令牌、逐步拉长间隔），重连后句子编号接着往下', async () => {
  const { engine, created, sent, sdk, timers, statuses } = setup();
  await engine.start();
  const rec1 = created[0];
  rec1.recognizing(rec1, partial('说到一半', 0));
  rec1.canceled(rec1, { reason: sdk.CancellationReason.Error, errorCode: 4, errorDetails: 'socket closed' });
  assert.deepStrictEqual(sent[sent.length - 1], { utteranceId: 1, text: '说到一半', final: true, reason: 'canceled' });
  assert.ok(statuses.some(([k, d]) => k === 'error' && /连不上 Azure/.test(d)));
  assert.ok(rec1.closed);
  // 旧识别器迟到的事件不能再发出去
  rec1.recognizing(rec1, partial('迟到的', 0));
  assert.strictEqual(sent.length, 2);
  await timers.advance(999);
  assert.strictEqual(created.length, 1);
  await timers.advance(1);
  await flush();
  assert.strictEqual(created.length, 2);
  const rec2 = created[1];
  assert.strictEqual(rec2.speechConfig.token, 'tok2');
  assert.deepStrictEqual(rec2.grammar.phrases, ['以弗所书', '悖逆之子'], '重连后热词还在');
  rec2.recognizing(rec2, partial('接着说', 0));
  assert.deepStrictEqual(sent[sent.length - 1], { utteranceId: 2, text: '接着说', final: false });
  // 再断一次：这次等 2 秒
  rec2.canceled(rec2, { reason: sdk.CancellationReason.Error, errorCode: 4 });
  await timers.advance(1999);
  assert.strictEqual(created.length, 2);
  await timers.advance(1);
  await flush();
  assert.strictEqual(created.length, 3);
  await engine.stop();
});

test('Azure：每 4 分钟换一次令牌；热词可以随时更新', async () => {
  const { engine, created, timers } = setup();
  await engine.start();
  const rec = created[0];
  await timers.advance(4 * 60 * 1000);
  await flush();
  assert.strictEqual(rec.authorizationToken, 'tok2');
  engine.updatePhrases(['以弗所书', '光明的子女']);
  assert.deepStrictEqual(rec.grammar.phrases, ['以弗所书', '光明的子女']);
  await engine.stop();
});

test('Azure 令牌：同一个令牌只在 3 分钟内重复给出（保证控制端手上的令牌还有足够的有效期）、同时请求只换一次、key 不对时给出看得懂的错误', async () => {
  let now = 0;
  let calls = 0;
  let status = 200;
  const issuer = new AzureTokenIssuer({
    key: 'k',
    region: 'westeurope',
    now: () => now,
    fetchImpl: async (url, init) => {
      calls++;
      assert.strictEqual(url, 'https://westeurope.api.cognitive.microsoft.com/sts/v1.0/issueToken');
      assert.strictEqual(init.headers['Ocp-Apim-Subscription-Key'], 'k');
      return { ok: status === 200, status, text: async () => (status === 200 ? `jwt${calls}` : 'Access denied') };
    },
  });
  const [a, b] = await Promise.all([issuer.getToken(), issuer.getToken()]);
  assert.strictEqual(a.token, 'jwt1');
  assert.strictEqual(b.token, 'jwt1');
  assert.strictEqual(calls, 1);
  assert.strictEqual(a.expiresAt, 10 * 60 * 1000);
  now += 2 * 60 * 1000;
  assert.strictEqual((await issuer.getToken()).token, 'jwt1');
  now += 2 * 60 * 1000;
  assert.strictEqual((await issuer.getToken()).token, 'jwt2', '换来超过 3 分钟的令牌不再给出去');
  now += 10 * 60 * 1000;
  status = 401;
  await assert.rejects(issuer.getToken(), /AZURE_SPEECH_KEY/);
  await assert.rejects(new AzureTokenIssuer({}).getToken(), /没有设置 Azure/);
});

test('Azure：停止时 Azure 给出的最后一句定稿照常发出（不是用较短的中间结果代替）', async () => {
  const { engine, created, sent, sdk } = setup();
  await engine.start();
  const rec = created[0];
  rec.stopContinuousRecognitionAsync = function (ok) {
    this.recognized(this, final(sdk, '最后一句话说完了。', 0));
    if (ok) ok();
  };
  rec.recognizing(rec, partial('最后一句', 0));
  await engine.stop();
  assert.deepStrictEqual(sent.filter((m) => m.final), [{ utteranceId: 1, text: '最后一句话说完了。', final: true }]);
});

test('Azure：会话一连上就结束 → 按越来越长的间隔重连，不会狂连', async () => {
  const { engine, created, timers } = setup();
  await engine.start();
  created[0].sessionStopped();
  await timers.advance(999);
  assert.strictEqual(created.length, 1);
  await timers.advance(1);
  await flush();
  assert.strictEqual(created.length, 2);
  created[1].sessionStopped();
  await timers.advance(1999);
  assert.strictEqual(created.length, 2);
  await timers.advance(1);
  await flush();
  assert.strictEqual(created.length, 3);
  await engine.stop();
});

test('热词：经文按原文标点拆成短句 + 术语表 + 纠错表，去重、不超过上限', () => {
  const glossary = Glossary.load({
    glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
    correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
  });
  const pm = new PassageMatcher();
  pm.setText('经文：以弗所书 5:6-14\n6 不要被人虚浮的话欺哄；因这些事，神的忿怒必临到那悖逆之子。\n7 所以，你们不要与他们同伙。');
  const phrases = buildPhraseList({ glossary, clauses: pm.clauses() });
  assert.ok(phrases.includes('不要被人虚浮的话欺哄'));
  assert.ok(phrases.includes('神的忿怒必临到那悖逆之子'));
  assert.ok(phrases.includes('以弗所书'));
  assert.ok(phrases.includes('以马内利'));
  assert.ok(!phrases.includes('所以'), '少于 4 个字的经文片段不算');
  assert.strictEqual(new Set(phrases).size, phrases.length);
  assert.ok(phrases.length > 300 && phrases.length <= 1500);
  assert.ok(phrases.every((p) => p.replace(/[^㐀-鿿]/g, '').length <= 16));
});

test('Azure：正常识别了一段时间才断线 → 1 秒后就重连（不沿用越来越长的间隔）', async () => {
  const { engine, created, sdk, timers } = setup();
  await engine.start();
  for (let k = 0; k < 3; k++) {
    const rec = created[created.length - 1];
    rec.canceled(rec, { reason: sdk.CancellationReason.Error, errorCode: 4 });
    await timers.advance(20000);
    await flush();
  }
  assert.strictEqual(created.length, 4);
  await timers.advance(30000); // 这一次连上后正常工作了 30 秒
  const rec = created[created.length - 1];
  rec.canceled(rec, { reason: sdk.CancellationReason.Error, errorCode: 4 });
  await timers.advance(1000);
  await flush();
  assert.strictEqual(created.length, 5);
  await engine.stop();
});

test('Azure：网络不通、一直连不上（SDK 不回调）→ 15 秒后报错并重试', async () => {
  const { engine, created, timers, statuses, sdk } = setup();
  sdk.SpeechRecognizer.prototype.startContinuousRecognitionAsync = function () { this.started = true; }; // 永远不回调
  await engine.start();
  assert.strictEqual(created.length, 1);
  await timers.advance(15000);
  assert.ok(statuses.some(([k, d]) => k === 'error' && /超时/.test(d)));
  await timers.advance(1000);
  await flush();
  assert.strictEqual(created.length, 2);
  await engine.stop();
});

test('Azure：同一句话的中间结果起点（offset）会被 Azure 调整，不能当成新的一句（4.0 版的重复字 bug）', async () => {
  const { engine, created, sent, sdk } = setup();
  await engine.start();
  const rec = created[0];
  rec.recognizing(rec, partial('其实', 0, 430));
  rec.recognizing(rec, partial('其实梦游', 120, 1270)); // 起点从 0 调成了 120 毫秒
  rec.recognizing(rec, partial('其实梦游在医学上', 90, 1860));
  rec.recognized(rec, final(sdk, '其实梦游在医学上，', 90));
  assert.deepStrictEqual(sent.map((m) => [m.utteranceId, m.final, m.text]), [
    [1, false, '其实'],
    [1, false, '其实梦游'],
    [1, false, '其实梦游在医学上'],
    [1, true, '其实梦游在医学上，'],
  ]);
  assert.strictEqual(sent.filter((m) => m.reason === 'lost-final').length, 0);
  await engine.stop();
});

test('Azure：中间结果带上这段声音的起止时间（录音测试工具用来算延迟）', async () => {
  const { sdk, created } = setup();
  const got = [];
  const engine = new AzureAsrEngine({
    sdk,
    getToken: async () => ({ token: 't', region: 'r' }),
    getAudioConfig: async () => ({}),
    send: (m) => got.push(m),
    timers: fakeTimers(),
  });
  await engine.start();
  const rec = created[0];
  rec.recognizing(rec, partial('其实梦游', 120, 1270));
  assert.strictEqual(got[0].audioStartMs, 120);
  assert.strictEqual(got[0].audioEndMs, 1390);
  await engine.stop();
});

test('4.12：刚开口的头一个字，下一条结果的起点挪到它后面了——还是同一句，不能当成"丢了定稿"（上上帝、好好道成肉身）', async () => {
  const { engine, created, sent, sdk, timers } = setup();
  await engine.start();
  const rec = created[0];
  // 现场的真实顺序：好[301820-301940] → 好大[302660…] → 好道成肉身[301650…] → 定稿
  rec.recognizing(rec, partial('好', 301820, 120));
  await timers.advance(400);
  rec.recognizing(rec, partial('好大', 302660, 400));
  await timers.advance(800);
  rec.recognizing(rec, partial('好道成肉身', 301650, 2720));
  rec.recognized(rec, final(sdk, '好道成肉身。', 301650));
  // 到[447140-447300] → 是[447420…]（0.5 秒后改成了别的字） → 道成肉身
  rec.recognizing(rec, partial('到', 447140, 160));
  await timers.advance(485);
  rec.recognizing(rec, partial('是', 447420, 440));
  rec.recognizing(rec, partial('道成肉身', 446890, 1080));
  rec.recognized(rec, final(sdk, '道成肉身，是个人。', 446890));
  assert.strictEqual(sent.filter((m) => m.reason === 'lost-final').length, 0);
  assert.deepStrictEqual(sent.filter((m) => m.final).map((m) => [m.utteranceId, m.text]), [[1, '好道成肉身。'], [2, '道成肉身，是个人。']]);
  await engine.stop();
});

test('4.12：真的丢了定稿（停了一阵、换了别的话）照旧补发，不丢字', async () => {
  const { engine, created, sent, timers } = setup();
  await engine.start();
  const rec = created[0];
  // 现场：说到一半停下，2.4 秒后换了一句
  rec.recognizing(rec, partial('它那个灯不是固定一个时间就是开起来了', 497970, 4320));
  await timers.advance(2398);
  rec.recognizing(rec, partial('你要', 504670, 230));
  await timers.advance(6503); // "你要"以后停了 6.5 秒，又换了一句
  rec.recognizing(rec, partial('十二月份', 510260, 700));
  assert.deepStrictEqual(sent.filter((m) => m.reason === 'lost-final').map((m) => m.text), ['它那个灯不是固定一个时间就是开起来了', '你要']);
  await engine.stop();
  assert.ok(continuesPending('约', '约束', 5000), '接着原来的字往下写：不管隔了多久都是同一句');
  assert.ok(continuesPending('ok', 'OK，所以', 2100), '大小写、标点不算');
  assert.ok(continuesPending('嗯', '呃', 102));
  assert.ok(!continuesPending('今天', '爱', 2704), '停了 2.7 秒换了别的字：上一句真的没有定稿');
  assert.ok(!continuesPending('这个灯不是有', '你要', 300), '已经说了好几个字的：不能扔掉');
});

test('4.12：中途换了热词，等 SDK 真的发给 Azure（speech.context）那一刻记一笔：有几个、等了多久', async () => {
  const { engine, created, statuses, sdk, timers } = setup();
  const conns = [];
  sdk.Connection = { fromRecognizer(rec) { const c = { rec, messageSent: null }; conns.push(c); return c; } };
  await engine.start();
  const conn = conns[0];
  const send = (p) => conn.messageSent({ message: { path: p } });
  send('speech.context'); // 刚连上时发的：不是中途换的，不记
  assert.ok(!statuses.some(([k]) => k === 'phrases'));
  engine.updatePhrases(['马槽', '牧羊人', '婴孩']);
  assert.deepStrictEqual(created[0].grammar.phrases, ['马槽', '牧羊人', '婴孩']);
  await timers.advance(4200);
  send('audio');
  assert.ok(!statuses.some(([k]) => k === 'phrases'), '还没发给 Azure');
  send('speech.context');
  send('speech.context');
  assert.deepStrictEqual(statuses.filter(([k]) => k === 'phrases').map(([, d]) => d), [{ count: 3, waitedMs: 4200 }], '只记一次');
  await engine.stop();
});

test('4.12：SDK 没有 Connection（旧版）也不影响识别', async () => {
  const { engine, created, sent } = setup();
  await engine.start();
  created[0].recognizing(created[0], partial('我们一起'));
  engine.updatePhrases(['马槽']);
  assert.strictEqual(sent.length, 1);
  await engine.stop();
});

test('4.12：用真正的微软 SDK 连本机假的语音服务：识别照常，中途换的热词在下一轮 speech.context 里发出去', async (t) => {
  let sdk;
  try {
    sdk = require('microsoft-cognitiveservices-speech-sdk');
  } catch {
    return t.skip('没有安装 SDK');
  }
  const { WebSocketServer } = require('ws');
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.on('listening', r));
  const contexts = [];
  wss.on('connection', (ws) => {
    const reply = (p, id, body) => ws.readyState === 1 && ws.send(`X-RequestId:${id}\r\nPath:${p}\r\nContent-Type:application/json; charset=utf-8\r\n\r\n${JSON.stringify(body)}`);
    ws.on('message', (d, bin) => {
      if (bin) return;
      const [head, body] = d.toString().split('\r\n\r\n');
      if (!/Path:\s*speech\.context/i.test(head)) return;
      const id = /X-RequestId:\s*(\S+)/i.exec(head)[1];
      contexts.push(JSON.parse(body));
      reply('turn.start', id, { context: { serviceTag: 'x' } });
      setTimeout(() => reply('speech.hypothesis', id, { Text: '我们', Offset: 1e6, Duration: 5e6 }), 60);
      setTimeout(() => reply('speech.phrase', id, { RecognitionStatus: 'Success', DisplayText: '我们。', Offset: 1e6, Duration: 9e6 }), 140);
      setTimeout(() => reply('turn.end', id, {}), 400);
    });
  });
  const push = sdk.AudioInputStream.createPushStream();
  const feed = setInterval(() => push.write(new ArrayBuffer(3200)), 50);
  const url = new URL(`ws://127.0.0.1:${wss.address().port}/speech/recognition/conversation/cognitiveservices/v1`);
  const sent = [];
  const statuses = [];
  const engine = new AzureAsrEngine({
    sdk: { ...sdk, SpeechConfig: { fromAuthorizationToken: () => sdk.SpeechConfig.fromEndpoint(url, 'k') } },
    getToken: async () => ({ token: 't', region: 'westeurope' }),
    getAudioConfig: async () => sdk.AudioConfig.fromStreamInput(push),
    send: (m) => sent.push(m),
    onStatus: (k, d) => statuses.push([k, d]),
    settings: { phrases: ['以弗所书'] },
  });
  try {
    await engine.start();
    await new Promise((r) => setTimeout(r, 250));
    engine.updatePhrases(['马槽', '牧羊人']);
    // 状态报出来以后，下一轮的 speech.context 还要过几毫秒才真的发到
    for (let i = 0; i < 80 && !(statuses.some(([k]) => k === 'phrases') && contexts.length >= 2); i++) await new Promise((r) => setTimeout(r, 50));
  } finally {
    clearInterval(feed);
    await engine.stop();
    for (const c of wss.clients) c.terminate();
    wss.close();
  }
  assert.ok(sent.some((m) => m.final && m.text === '我们。'));
  assert.match(JSON.stringify(contexts[0]), /以弗所书/);
  assert.match(JSON.stringify(contexts[1]), /马槽.*牧羊人/);
  assert.strictEqual(statuses.find(([k]) => k === 'phrases')[1].count, 2);
});

// ---------------- 4.14：有声音、Azure 却什么都不回 ----------------

test('4.14 一直有声音、Azure 20 秒什么都没回：自己重新连接；没用的话越来越少试；一有回应就恢复', async () => {
  const { engine, created, timers, statuses, sdk } = setup();
  await engine.start();
  const talk = async (ms, loud = () => true) => {
    for (let t = 0; t < ms; t += 500) {
      await timers.advance(500);
      engine.noteSound(loud(t));
    }
  };
  created[0].recognizing(created[0], partial('我们一起'));
  await talk(19500);
  assert.strictEqual(created.length, 1, '还不到 20 秒');
  await talk(500);
  await flush();
  await timers.advance(0);
  assert.strictEqual(created.length, 2, '20 秒没回应：重新连接');
  assert.ok(created[0].closed);
  assert.deepStrictEqual(statuses.find(([k]) => k === 'stalled')[1], { silentMs: 20000, tries: 1 });
  // 还是没有回应（在唱诗）：1 分钟以后才再试，再下一次 2 分钟
  await talk(59000);
  assert.strictEqual(created.length, 2);
  await talk(1500);
  await timers.advance(0);
  assert.strictEqual(created.length, 3);
  await talk(119000);
  assert.strictEqual(created.length, 3);
  // 有回应了：恢复成 20 秒
  created[2].recognized(created[2], final(sdk, '阿们。'));
  await talk(20500);
  await timers.advance(0);
  assert.strictEqual(created.length, 4);
  // 讲员停下来（大半时间没有声音）：Azure 不回应是正常的，不重新连接
  created[3].recognizing(created[3], partial('我们祷告'));
  await talk(200000, (t) => t % 2000 === 0);
  assert.strictEqual(created.length, 4);
  await engine.stop();
  engine.noteSound(true);
});

test('4.14：真正的微软 SDK，连着的语音服务突然不再回应（连接没有断）：重新连上以后接着识别', async (t) => {
  let sdk;
  try {
    sdk = require('microsoft-cognitiveservices-speech-sdk');
  } catch {
    return t.skip('没有安装 SDK');
  }
  const { WebSocketServer } = require('ws');
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.on('listening', r));
  let conns = 0;
  wss.on('connection', (ws) => {
    const n = ++conns;
    const reply = (p, id, body) => ws.readyState === 1 && ws.send(`X-RequestId:${id}\r\nPath:${p}\r\nContent-Type:application/json; charset=utf-8\r\n\r\n${JSON.stringify(body)}`);
    ws.on('message', (d, bin) => {
      if (bin) return;
      const [head] = d.toString().split('\r\n\r\n');
      if (!/Path:\s*speech\.context/i.test(head)) return;
      const id = /X-RequestId:\s*(\S+)/i.exec(head)[1];
      reply('turn.start', id, { context: { serviceTag: 'x' } });
      setTimeout(() => reply('speech.hypothesis', id, { Text: n === 1 ? '第一次' : '又连上了', Offset: 1e6, Duration: 5e6 }), 40);
      // 第一条连接：说完这一句就再也不回应了
    });
  });
  const push = () => sdk.AudioInputStream.createPushStream();
  let stream = push();
  const feed = setInterval(() => stream.write(new ArrayBuffer(3200)), 50);
  const url = new URL(`ws://127.0.0.1:${wss.address().port}/speech/recognition/conversation/cognitiveservices/v1`);
  const sent = [];
  const statuses = [];
  const engine = new AzureAsrEngine({
    sdk: { ...sdk, SpeechConfig: { fromAuthorizationToken: () => sdk.SpeechConfig.fromEndpoint(url, 'k') } },
    getToken: async () => ({ token: 't', region: 'westeurope' }),
    getAudioConfig: async () => { stream = push(); return sdk.AudioConfig.fromStreamInput(stream); },
    send: (m) => sent.push(m),
    onStatus: (k) => statuses.push(k),
    settings: {},
    stallWaitMs: [600, 5000],
  });
  const level = setInterval(() => engine.noteSound(true), 20);
  try {
    await engine.start();
    for (let i = 0; i < 100 && !sent.some((m) => m.text === '又连上了'); i++) await new Promise((r) => setTimeout(r, 50));
  } finally {
    clearInterval(level);
    clearInterval(feed);
    for (const c of wss.clients) c.terminate();
    wss.close();
    await engine.stop();
  }
  assert.ok(statuses.includes('stalled'));
  assert.ok(conns >= 2);
  assert.ok(sent.some((m) => m.final && m.text === '第一次'), '断开前说的那半句按现有文字定稿');
  assert.ok(sent.some((m) => m.text === '又连上了'), JSON.stringify(sent));
});

test('4.14 换新令牌的时候网络刚好断了：半分钟后再试，不等下一个 4 分钟；停止以后不再试', async () => {
  const { engine, created, timers, statuses } = setup();
  await engine.start();
  let calls = 0;
  let broken = true;
  engine.getToken = async () => { calls++; if (broken) throw new Error('连不上 Azure'); return { token: 'fresh', region: 'westeurope' }; };
  await timers.advance(4 * 60 * 1000);
  assert.strictEqual(calls, 1);
  assert.match(statuses.filter(([k]) => k === 'error').pop()[1], /更新 Azure 令牌失败/);
  await timers.advance(29000);
  assert.strictEqual(calls, 1);
  broken = false;
  await timers.advance(2000);
  assert.strictEqual(calls, 2);
  assert.strictEqual(created[0].authorizationToken, 'fresh');
  assert.strictEqual(created.length, 1, '识别没有断开重连');
  await timers.advance(3 * 60 * 1000);
  assert.strictEqual(calls, 2, '换成了就按平时的节奏');
  broken = true;
  await timers.advance(40 * 1000);
  assert.strictEqual(calls, 3);
  await engine.stop();
  await timers.advance(10 * 60 * 1000);
  assert.strictEqual(calls, 3, '停止以后不再换');
});

test('4.14 网络断了：最多隔 3 秒就再试一次，网一通马上接上；别的错误还是越隔越久，不会狂连', async () => {
  const gaps = async (code, details) => {
    const { engine, created, timers, sdk } = setup();
    await engine.start();
    const out = [];
    for (let i = 0; i < 6; i++) {
      const rec = created[created.length - 1];
      const from = timers.now();
      rec.canceled(rec, { reason: sdk.CancellationReason.Error, errorCode: code, errorDetails: details });
      const n = created.length;
      while (created.length === n && timers.now() - from < 60000) await timers.advance(100);
      out.push(Math.round((timers.now() - from) / 1000));
    }
    await engine.stop();
    return out;
  };
  assert.deepStrictEqual(await gaps('RuntimeError', 'Unable to contact server. StatusCode: 0'), [1, 2, 3, 3, 3, 3]);
  assert.deepStrictEqual(await gaps('BadRequestParameters', 'Quota exceeded.'), [1, 2, 4, 8, 15, 15]);
});
