#!/usr/bin/env node
/**
 * 中西文混合讲道的整条链路测试（4.9，不联网、不需要 key）：
 *
 *   真的 Chrome（假的麦克风：一段每半秒换一个音高的声音）
 *     → 真的控制端网页：自己取 16 kHz 的声音，一包一包同时交给"Azure"和服务器
 *     → 假的 Azure SDK（在网页里）：按"已经收到第几毫秒的声音"发识别结果，时间和收到的声音是同一把尺子
 *     → 真的服务器：断句、按时间切出每一段的声音，和文字一起发给翻译引擎
 *     → 假的 Gemini：检查收到的是不是完好的 WAV，记下每一段声音里每 0.1 秒是什么音高
 *
 * 核对的是最容易出错的那件事：服务器切给翻译引擎听的那一截，是不是正好是那句话的声音。
 * 做法：假 Azure 在网页里记下"第 N 包声音是什么音高"；服务器切出来的每一段声音，音高的顺序应该和
 * 它的起止时间对应的那几包一模一样。
 *
 * 运行：npm run mixed-e2e        （要先装过 playwright：npm install --no-save playwright）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { createFakeCloud } = require('./fakeCloud');
const { wavHeader } = require('../lib/audioTap');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const ok = (cond, msg) => {
  console.log(`${cond ? '  ✓' : '  ✗'} ${msg}`);
  if (!cond) fails.push(msg);
};

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** 假麦克风的声音：48 kHz，每半秒换一个音高（400、480、560……Hz），一共 20 秒，循环播放 */
function makeMicWav(file) {
  const rate = 48000;
  const n = rate * 20;
  const pcm = Buffer.alloc(n * 2);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const f = 400 + 80 * Math.floor(i / (rate / 2));
    phase += (2 * Math.PI * f) / rate;
    pcm.writeInt16LE(Math.round(9000 * Math.sin(phase)), i * 2);
  }
  const head = wavHeader(pcm.length, rate);
  fs.writeFileSync(file, Buffer.concat([head, pcm]));
}

/** 一段 16 kHz 的 PCM 里，每 0.1 秒的音高（数过零点） */
function pitches(pcm) {
  const out = [];
  for (let off = 0; off + 3200 <= pcm.length; off += 3200) {
    let crossings = 0;
    let prev = pcm.readInt16LE(off);
    for (let i = 2; i < 3200; i += 2) {
      const v = pcm.readInt16LE(off + i);
      if ((prev < 0 && v >= 0) || (prev >= 0 && v < 0)) crossings++;
      prev = v;
    }
    out.push(Math.round((crossings / 2) * 10));
  }
  return out;
}

// 在控制端网页里运行：假的 Azure SDK。识别结果按"收到的声音到了第几毫秒"来发（script 里的时间都是声音的位置）
function installFakeSdk(script) {
  const state = { streams: [], recs: [], timeline: [], fired: 0, events: [] };
  window.__azure = state;
  const fire = (stream) => {
    const rec = state.recs[state.recs.length - 1];
    if (!rec || rec.audioConfig.input !== stream) return;
    const ms = (stream.samples * 1000) / 16000;
    while (state.fired < script.length && script[state.fired].at <= ms) {
      const ev = script[state.fired++];
      const result = { text: ev.text || '', offset: ev.start * 1e4, duration: (ev.end - ev.start) * 1e4 };
      state.events.push({ ...ev, sentAtAudioMs: ms });
      if (ev.kind === 'partial') rec.recognizing(rec, { result });
      else if (ev.kind === 'final') rec.recognized(rec, { result: { ...result, reason: 3 } });
      else if (ev.kind === 'nomatch') rec.recognized(rec, { result: { ...result, reason: 0, noMatch: 0 } });
    }
  };
  window.SpeechSDK = {
    PropertyId: {},
    ProfanityOption: { Raw: 2 },
    ResultReason: { NoMatch: 0, RecognizedSpeech: 3 },
    NoMatchReason: { 0: 'NotRecognized', 1: 'InitialSilenceTimeout' },
    NoMatchDetails: { fromResult: (r) => ({ reason: r.noMatch }) },
    CancellationReason: { Error: 1, EndOfStream: 2 },
    CancellationErrorCode: {},
    SpeechConfig: { fromAuthorizationToken: (token, region) => ({ token, region, setProperty() {}, setProfanity() {} }) },
    AudioStreamFormat: { getWaveFormatPCM: (rate, bits, channels) => ({ rate, bits, channels }) },
    AudioInputStream: {
      createPushStream(format) {
        const s = {
          format,
          samples: 0,
          writes: 0,
          sizes: {},
          closed: false,
          write(buf) {
            if (!(buf instanceof ArrayBuffer)) throw new Error('write 要的是 ArrayBuffer');
            const pcm = new Int16Array(buf);
            // 这一包的音高（数过零点）
            let crossings = 0;
            for (let i = 1; i < pcm.length; i++) if ((pcm[i - 1] < 0 && pcm[i] >= 0) || (pcm[i - 1] >= 0 && pcm[i] < 0)) crossings++;
            if (this === state.streams[state.streams.length - 1]) state.timeline.push(Math.round((crossings / 2) * (16000 / pcm.length)));
            this.sizes[pcm.length] = (this.sizes[pcm.length] || 0) + 1;
            this.samples += pcm.length;
            this.writes++;
            fire(this);
          },
          close() {
            this.closed = true;
          },
        };
        state.streams.push(s);
        return s;
      },
    },
    AudioConfig: { fromStreamInput: (input) => ({ input }) },
    SpeechRecognizer: class {
      constructor(speechConfig, audioConfig) {
        this.speechConfig = speechConfig;
        this.audioConfig = audioConfig;
        state.recs.push(this);
      }
      startContinuousRecognitionAsync(done) {
        this.started = true;
        if (done) done();
      }
      stopContinuousRecognitionAsync(done) {
        if (done) done();
      }
      close() {}
    },
    PhraseListGrammar: { fromRecognizer: () => ({ addPhrases() {}, clear() {}, setWeight() {} }) },
  };
}

// 识别结果的剧本（时间 = 声音的第几毫秒）：一句中文夹西语 → 一截没认出来的声音（NoMatch）→ 一句中文 → 一长串"西语"
function buildScript() {
  const s = [];
  const say = (text, start, end, { step = 250, finalText } = {}) => {
    const toks = text.match(/[A-Za-zÀ-ɏ'’-]+\s*|[^A-Za-zÀ-ɏ'’-]{1,2}/g);
    let pos = 0;
    toks.forEach((tk, i) => {
      pos += tk.length;
      const audioEnd = Math.round(start + ((end - start) * (i + 1)) / toks.length);
      s.push({ kind: 'partial', at: audioEnd + 250, text: text.slice(0, pos).trimEnd(), start, end: audioEnd });
    });
    s.push({ kind: 'final', at: end + 700, text: finalText || text, start, end });
  };
  say('我们的vida espiritual esta relacionada a每天的读经灵修祷告', 1000, 4200, { finalText: '我们的vida espiritual esta relacionada a每天的读经灵修祷告。' });
  s.push({ kind: 'nomatch', at: 8300, start: 5000, end: 7600 });
  say('这是每一个基督徒都要做的', 9000, 10800, { finalText: '这是每一个基督徒都要做的。' });
  say('diya primeto el mes septimo el sacred otezdras yabo ali and de la sablia questava composta vomres in mujeres des de la va astel mevio via', 12000, 21000);
  return s.sort((a, b) => a.at - b.at);
}

(async () => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    console.log('没有安装 playwright：先运行 npm install --no-save playwright');
    process.exit(2);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mixed-e2e-'));
  const mic = path.join(tmp, 'mic.wav');
  makeMicWav(mic);
  const logDir = path.join(tmp, 'logs');
  const dataDir = path.join(tmp, 'data');
  fs.cpSync(path.join(ROOT, 'data'), dataDir, { recursive: true, filter: (src) => !/\.cache|learned-phrases|sermon-info|manuscript/.test(src) });
  const cloud = createFakeCloud({ latency: { gemini: () => 250 } });
  await cloud.listen();
  // 假的 Gemini 把每一段声音留下来（createFakeCloud 只记长度和音量）：这里包一层，记音高
  const clips = [];
  const port = await freePort();
  const env = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    LOG_DIR: logDir,
    TRANSLATION_PROVIDER: 'gemini',
    TRANSLATION_FALLBACK: 'none',
    GEMINI_API_KEY: 'fake-gemini-key',
    GEMINI_API_URL: `${cloud.url}/v1beta`,
    DEEPL_API_KEY: '',
    AZURE_SPEECH_KEY: 'fake-azure-key',
    AZURE_SPEECH_REGION: 'westeurope',
    AZURE_SPEECH_TOKEN_URL: `${cloud.url}/sts/v1.0/issueToken`,
    ASR_ENGINE: 'azure',
    MIXED_SPEECH: 'off',
    MIXED_E2E_KEEP_CLIPS: '1',
  };
  delete env.GOOGLE_API_KEY;
  cloud.onClip = (pcm, segment) => clips.push({ pitches: pitches(pcm), ms: Math.round(pcm.length / 32), segment });
  let srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env });
  let out = '';
  srv.stdout.on('data', (d) => (out += d));
  srv.stderr.on('data', (d) => (out += d));
  const base = `http://127.0.0.1:${port}`;
  let browser;
  const pageErrors = [];
  try {
    for (let i = 0; i < 80 && !out.includes('讲道实时翻译已启动'); i++) await sleep(250);
    if (!out.includes('讲道实时翻译已启动')) throw new Error(`服务器没有启动：\n${out}`);
    browser = await chromium.launch({
      args: ['--no-proxy-server', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${mic}`, '--autoplay-policy=no-user-gesture-required'],
    });
    const ctx = await browser.newContext({ permissions: ['microphone'] });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push(e.message));
    page.on('console', (m) => {
      // （测试里故意重启服务器，那几秒钟浏览器连不上是正常的）
      if (m.type() === 'error' && !/favicon|WebSocket connection to .* failed/.test(m.text())) pageErrors.push(`console: ${m.text()}`);
      else if (process.env.DEBUG_PAGE) console.log(`    [网页 ${m.type()}] ${m.text()}`);
    });
    const script = buildScript();
    await page.addInitScript(installFakeSdk, script);
    await page.goto(`${base}/capture.html`);
    // 等服务器的状态到了（知道服务器设置了 Azure）再操作
    // （服务器的状态到了才会显示"翻译：Gemini"；在那之前点开始，页面还不知道服务器设置了 Azure）
    await page.waitForFunction(() => /翻译：Gemini/.test(document.body.innerText) && /Azure 会优先认出/.test(document.getElementById('engineHint').textContent), null, { timeout: 15000 });
    await sleep(300);

    console.log('\n== 控制端：选"中文里夹着西班牙语"，开始识别 ==');
    await page.click('#more summary'); // 识别引擎、讲员的语言在「更多设置」里
    await page.selectOption('#engineSel', 'azure');
    ok((await page.inputValue('#mixedSel')) === 'off', '讲员的语言默认是"只说中文"');
    await page.selectOption('#mixedSel', 'always');
    ok(/声音会和识别出来的文字一起交给翻译引擎/.test(await page.textContent('#mixedHint')), '选了以后有一句说明');
    await page.waitForFunction(() => /中西文混合/.test(document.getElementById('moreNote').textContent), null, { timeout: 5000 }).catch(() => {});
    ok(/中西文混合/.test(await page.textContent('#moreNote')), '「更多设置」标题旁边写着正在用混合模式');
    if (process.env.DEBUG_PAGE) console.log('    点开始之前：', await page.evaluate(() => ({ cfg: (() => { try { return JSON.stringify(asrConfig).slice(0, 300); } catch (e) { return String(e); } })(), engine: document.getElementById('engineSel').value, sdk: Object.keys(window.SpeechSDK || {}).length, azureState: typeof window.__azure })));
    await page.click('#toggleBtn');
    if (process.env.DEBUG_PAGE) {
      await sleep(2500);
      console.log('    点开始之后：', await page.evaluate(() => ({ rec: document.getElementById('recStatus').textContent, note: document.getElementById('asrNote').textContent, hint: document.getElementById('mixedHint').textContent.slice(0, 60), az: { recs: window.__azure.recs.length, streams: window.__azure.streams.length } })));
    }
    await page.waitForFunction(() => window.__azure && window.__azure.recs.length && window.__azure.streams.length && window.__azure.streams[0].writes > 5, null, { timeout: 15000 });
    ok(true, '识别开始了：声音在一包一包地交给 Azure（推送流）');
    const fmt = await page.evaluate(() => window.__azure.streams[0].format);
    ok(fmt.rate === 16000 && fmt.bits === 16 && fmt.channels === 1, `交给 Azure 的格式：${JSON.stringify(fmt)}`);
    ok(await page.evaluate(() => document.getElementById('mixedSel').disabled), '识别的时候"讲员的语言"不能改');

    // 等剧本走完（声音到 23 秒）并且字幕都出来
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      const ms = await page.evaluate(() => (window.__azure.streams[0].samples * 1000) / 16000);
      if (ms > 23500) break;
      await sleep(500);
    }
    await sleep(2500);
    const st = await page.evaluate(() => ({
      streams: window.__azure.streams.map((s) => ({ samples: s.samples, writes: s.writes, sizes: s.sizes, closed: s.closed })),
      timeline: window.__azure.timeline,
      fired: window.__azure.fired,
      entries: [...document.querySelectorAll('#log .entry')].map((e) => ({ cls: e.className, meta: e.querySelector('.meta').textContent, zh: e.querySelector('.zh').textContent, es: e.querySelector('.es').textContent })),
    }));
    ok(st.fired === script.length, `剧本里的 ${script.length} 个识别结果都发出去了`);
    const s0 = st.streams[0];
    ok(Object.keys(s0.sizes).length === 1 && s0.sizes['1600'] === s0.writes, `每一包都是 1600 个采样（0.1 秒）：${JSON.stringify(s0.sizes)}`);
    const elapsed = (Date.now() - t0) / 1000;
    ok(s0.samples / 16000 > 23 && s0.samples / 16000 < elapsed + 30, `声音是按实际的速度来的：${(s0.samples / 16000).toFixed(1)} 秒`);
    // 假麦克风的音高每半秒变一次：网页取到的声音里应该看得出来（说明取到的真的是麦克风的声音，不是静音）
    const distinct = new Set(st.timeline.filter((f) => f > 300)).size;
    ok(distinct >= 10, `取到的声音里有 ${distinct} 种音高（麦克风的声音每半秒换一个音高）`);

    console.log('\n== 服务器：每一段切出来的声音 ==');
    const segFile = fs.readdirSync(logDir).find((f) => f.endsWith('_segments.jsonl'));
    const rows = fs.readFileSync(path.join(logDir, segFile), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    for (const r of rows) console.log(`    #${r.id} [${r.reason}] ${r.zhRaw || '（没有文字）'}  声音 ${r.audio ? r.audio.join('–') : '无'}  听 ${r.clip ? r.clip.join('–') : '无'}  → ${r.es}`);
    ok(rows.length >= 5, `出了 ${rows.length} 条字幕`);
    ok(rows.every((r) => r.clip), '每一条都带着声音');
    const first = rows[0];
    ok(first.zhRaw.includes('vida espiritual') && first.zhRaw.includes('读经灵修祷告'), '第一句（中文夹西语）是完整的一段');
    ok(Math.abs(first.clip[0] - 700) <= 150 && Math.abs(first.clip[1] - 4500) <= 150, `第一句的声音：${first.clip.join('–')}（应该约 700–4500）`);
    const only = rows.find((r) => r.audioOnly);
    ok(only && only.reason === 'audio-only' && !only.zhRaw, '那截没认出文字的声音，单独成了一条字幕');
    ok(only && Math.abs(only.clip[0] - 4700) <= 350 && Math.abs(only.clip[1] - 7900) <= 150, `它的声音：${only && only.clip.join('–')}（应该约 4700–7900）`);
    ok(only && /Oído en el audio/.test(only.es), `翻译引擎"听"出来的字幕上了大屏：${only && only.es}`);
    const third = rows.find((r) => r.zhRaw.includes('基督徒'));
    // （假麦克风的声音一直不停，所以"那截声音"和下一句之间也算有人说话：下一句从那截声音结束的地方接着听，只重叠 0.2 秒）
    ok(third && third.clip[0] >= only.clip[1] - 600, `下一句不会把那截声音再听一遍：从 ${third && third.clip[0]} 听起（那截声音到 ${only && only.clip[1]}）`);
    const latinRows = rows.filter((r) => /primeto|sablia|mujeres/.test(r.zhRaw));
    ok(latinRows.length >= 2 && latinRows.length <= 4, `一长串"西语"切成了 ${latinRows.length} 段（不是十几段）`);
    for (let i = 1; i < latinRows.length; i++) ok(Math.abs(latinRows[i].clip[0] - (latinRows[i - 1].audio[1] - 300)) <= 150, `第 ${i + 1} 段的声音接着上一段：${latinRows[i].clip[0]}（上一段到 ${latinRows[i - 1].audio[1]}）`);

    console.log('\n== 翻译引擎收到的声音，是不是正好是那一段 ==');
    const g = cloud.stats.gemini;
    ok(g.badRequests.length === 0, `请求格式都对${g.badRequests.length ? `：${[...new Set(g.badRequests)].join('；')}` : ''}`);
    ok(g.withAudio >= rows.length && g.audioOnly === 1, `带声音的请求 ${g.withAudio} 个（其中只有声音的 ${g.audioOnly} 个）`);
    // 每一条字幕：服务器切的那一截 [a, b]，音高的顺序应该和网页记下的第 a/100 … b/100 包一样
    let checked = 0;
    for (const r of rows) {
      const want = st.timeline.slice(Math.round(r.clip[0] / 100), Math.round(r.clip[1] / 100));
      const cands = clips.filter((c) => Math.abs(c.ms - (r.clip[1] - r.clip[0])) <= 5);
      // 预判和正式翻译可能各发了一次（一样长的声音）：找音高对得上的那一个
      const score = (c) => {
        const n = Math.min(c.pitches.length, want.length);
        let same = 0;
        for (let i = 0; i < n; i++) if (Math.abs(c.pitches[i] - want[i]) <= 45) same++;
        return n ? same / n : 0;
      };
      const best = cands.map(score).sort((x, y) => y - x)[0] || 0;
      if (best < 0.9 && process.env.DEBUG_PAGE) console.log(`      应该是 ${JSON.stringify(want)}\n      收到的 ${JSON.stringify(cands.map((c) => c.pitches))}`);
      ok(best >= 0.9, `#${r.id}：切出来的 ${((r.clip[1] - r.clip[0]) / 1000).toFixed(1)} 秒声音，和那段时间麦克风的声音对得上（${Math.round(best * 100)}%）`);
      checked++;
    }
    ok(checked >= 5, `核对了 ${checked} 段`);

    console.log('\n== 控制端的显示 ==');
    ok(st.entries.some((e) => /翻译引擎听了声音/.test(e.meta)), '带声音翻译的字幕标着"翻译引擎听了声音"');
    ok(st.entries.some((e) => /没识别出文字，翻译引擎直接听的声音/.test(e.meta) && /oído/.test(e.zh)), '只有声音的那一条标着"没识别出文字，翻译引擎直接听的声音"，中文那一行是翻译引擎听到的原话');

    console.log('\n== 讲道中途服务器重启：控制端重新连上以后，服务器还是"中文里夹着西班牙语"，声音也接着收 ==');
    srv.kill('SIGKILL');
    await new Promise((r) => srv.once('exit', r));
    await sleep(1500);
    let out2 = '';
    srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env });
    srv.stdout.on('data', (d) => (out2 += d));
    srv.stderr.on('data', (d) => (out2 += d));
    for (let i = 0; i < 80 && !out2.includes('讲道实时翻译已启动'); i++) await sleep(250);
    let mode = '';
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      try {
        mode = (await (await fetch(`${base}/api/status`)).json()).asr.mixed.mode;
      } catch {
        mode = '';
      }
      if (mode === 'always') break;
    }
    ok(mode === 'always', `服务器重启以后的"讲员的语言"：${mode}`);
    await sleep(3000);
    const after2 = fs.readdirSync(logDir).filter((f) => f.endsWith('_audio.jsonl')).map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('');
    ok((after2.match(/"type":"stream"/g) || []).length >= 2, '重启以后服务器又收到了控制端的声音');

    console.log('\n== 停止，再用"只说中文"开始：和以前一样，Azure 自己取声音，服务器收不到声音 ==');
    await page.click('#toggleBtn');
    await sleep(800);
    await page.selectOption('#mixedSel', 'off');
    const before = await page.evaluate(() => window.__azure.streams.length);
    const reqBefore = g.withAudio;
    await page.click('#toggleBtn');
    await page.waitForFunction((n) => window.__azure.recs.length > n, 1, { timeout: 15000 }).catch(() => {});
    await sleep(1500);
    const after = await page.evaluate(() => ({ streams: window.__azure.streams.length, input: Object.prototype.toString.call(window.__azure.recs[window.__azure.recs.length - 1].audioConfig.input) }));
    ok(after.streams === before && after.input === '[object MediaStream]', `没有再建推送流，交给 Azure 的是麦克风本身（${after.input}）`);
    ok(g.withAudio === reqBefore, '没有新的带声音的请求');

    console.log('\n== 4.14：USB 声卡碰掉了又插回来 → 自动接着识别 ==');
    await page.evaluate(() => {
      const md = navigator.mediaDevices;
      window.__enum = md.enumerateDevices.bind(md);
    });
    // 拔掉（列表里没有了，正在用的那一路结束）→ 过一会儿插回来。which：用的是系统默认的、还是自己选的那一个
    const unplug = async (which, statusRe) => {
      const n = await page.evaluate(() => {
        navigator.mediaDevices.enumerateDevices = async () => (await window.__enum()).filter((d) => d.kind !== 'audioinput');
        audio.raw.getAudioTracks()[0].dispatchEvent(new Event('ended'));
        return window.__azure.recs.length;
      });
      await sleep(1200);
      const said = await page.textContent('#recStatus');
      ok(statusRe.test(said), `${which}，控制端写着：${said}`);
      ok((await page.textContent('#toggleBtn')) === '开始识别', '识别停下来了，正在等声音回来');
      await sleep(2500);
      ok((await page.evaluate(() => window.__azure.recs.length)) === n, '设备还没回来：不会一直重试');
      await page.evaluate(() => { navigator.mediaDevices.enumerateDevices = window.__enum; });
      const backAt = Date.now();
      await page.waitForFunction((k) => window.__azure.recs.length > k && listening, n, { timeout: 8000 }).catch(() => {});
      ok(await page.evaluate(() => listening), `设备回来以后 ${((Date.now() - backAt) / 1000).toFixed(1)} 秒，自动接着识别`);
    };
    await unplug('用系统默认的声音来源', /声音来源断开了：检查一下线。接回来以后会自动继续/);
    await page.click('#toggleBtn');
    await page.waitForFunction(() => !listening && !document.getElementById('micSel').disabled, null, { timeout: 5000 });
    await sleep(600);
    const chosen = await page.evaluate(() => {
      const o = [...document.getElementById('micSel').options].find((x) => x.value);
      return o && { value: o.value, label: o.textContent };
    });
    await page.selectOption('#micSel', chosen.value);
    await page.click('#toggleBtn');
    await page.waitForFunction(() => listening && audio, null, { timeout: 8000 });
    await sleep(500);
    await unplug('选好的声音来源', new RegExp(`声音来源断开了（${chosen.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}）`));
    ok((await page.evaluate(() => audio.deviceId)) === chosen.value, `接回来以后用的还是原来那一个（${chosen.label}）`);

    console.log('\n== 4.14：一直有声音，Azure 却什么都不回（假的 SDK 剧本已经放完）→ 20 秒后自己重新连接 ==');
    const recsNow = await page.evaluate(() => window.__azure.recs.length);
    const quietAt = Date.now();
    await page.waitForFunction((n) => window.__azure.recs.length > n, recsNow, { timeout: 30000 }).catch(() => {});
    const waited = (Date.now() - quietAt) / 1000;
    ok((await page.evaluate(() => window.__azure.recs.length)) === recsNow + 1 && waited > 15, `等了 ${waited.toFixed(1)} 秒重新连接`);
    // 连上以后站稳了 5 秒（或者又认得出字了）才记"重新连上了"
    let notes = '';
    for (let i = 0; i < 80 && !/重新连上了/.test(notes); i++) {
      await sleep(100);
      notes = fs.readdirSync(logDir).filter((f) => f.endsWith('_transcript.txt')).map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('');
    }
    for (const re of [/⚠ 声音来源断开了/, /声音来源接回来了，自动继续识别（断了 \d+ 秒）/, /和 Azure 的连接断过，重新连上了（断了 \d+ 秒：有声音，但是一直没有回应）/]) ok(re.test(notes), `讲道记录里记着：${(re.exec(notes) || [])[0]}`);
    await page.click('#toggleBtn');
    await sleep(500);
    ok(!(await page.evaluate(() => listening || Boolean(waitSound))), '点「停止识别」就停，不会自己又开始');
    // （服务器中途重启过：有两份记录）
    const audioRows = fs
      .readdirSync(logDir)
      .filter((f) => f.endsWith('_audio.jsonl'))
      .flatMap((f) => fs.readFileSync(path.join(logDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    ok(audioRows.some((r) => r.type === 'mode' && r.mode === 'always') && audioRows.some((r) => r.type === 'nomatch' && r.handled === true) && audioRows.some((r) => r.type === 'mode' && r.mode === 'off'), `logs 里的 _audio.jsonl 记下了模式的变化和那次"没认出来"（${audioRows.length} 行）`);
  } catch (e) {
    fails.push(e.message);
    console.error(e);
    // 出错时把控制端网页当时的样子打出来，方便查
    try {
      const pg = browser && browser.contexts()[0] && browser.contexts()[0].pages()[0];
      if (pg) {
        console.log('控制端当时：', await pg.evaluate(() => ({
          status: document.body.innerText.slice(0, 400),
          hint: document.getElementById('mixedHint').textContent,
          azure: window.__azure ? { recs: window.__azure.recs.length, streams: window.__azure.streams.map((x) => ({ samples: x.samples, writes: x.writes })), fired: window.__azure.fired } : null,
        })));
      }
    } catch (e2) {
      console.log('（读不到控制端网页）', e2.message);
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    srv.kill();
    await cloud.close();
  }
  if (pageErrors.length) {
    console.log('网页报错：', pageErrors);
    fails.push(...pageErrors);
  }
  if (fails.length) {
    console.log(`\n失败 ${fails.length} 项。服务器的输出：\n${out.split('\n').slice(-40).join('\n')}`);
    process.exit(1);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\n全部通过');
  process.exit(0);
})();
