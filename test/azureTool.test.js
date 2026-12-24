/**
 * 录音测试工具（sim/azure-asr.js）的测试：用假的 Azure SDK"识别"一段录音，
 * 检查送声音、保存识别记录、和对照稿比较（错字率、术语、常见错误）这一整套流程。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { main, alignSemiGlobal } = require('../sim/azure-asr');
const { writeWav } = require('../sim/audio');

function fakeSdk(script) {
  const sdk = {
    PropertyId: { Speech_SegmentationSilenceTimeoutMs: 31, Speech_SegmentationStrategy: 33, SpeechServiceResponse_PostProcessingOption: 40, SpeechServiceResponse_StablePartialResultThreshold: 42 },
    ProfanityOption: { Raw: 2 },
    OutputFormat: { Simple: 0, Detailed: 1 },
    ResultReason: { NoMatch: 0, RecognizedSpeech: 3 },
    CancellationReason: { Error: 1, EndOfStream: 2 },
    AudioStreamFormat: { getWaveFormatPCM: () => ({}) },
    AudioInputStream: {
      createPushStream() {
        return {
          bytes: 0,
          listeners: [],
          write(buf) { this.bytes += buf.byteLength; this.listeners.forEach((f) => f(this.bytes / 32)); },
          close() { this.closed = true; this.listeners.forEach((f) => f(Infinity)); },
        };
      },
    },
    AudioConfig: { fromStreamInput: (stream) => ({ stream }) },
    SpeechConfig: {
      fromAuthorizationToken: () => ({ props: {}, setProperty(k, v) { this.props[k] = v; }, setProfanity() {}, requestWordLevelTimestamps() { this.words = true; } }),
    },
    SpeechRecognizer: class {
      constructor(sc, ac) {
        this.stream = ac.stream;
        this.queue = script.slice();
      }
      startContinuousRecognitionAsync(ok) {
        this.stream.listeners.push((ms) => {
          while (this.queue.length && this.queue[0].at <= ms) {
            const ev = this.queue.shift();
            const result = { text: ev.text, offset: ev.offset * 1e4, duration: (ev.at - ev.offset) * 1e4, reason: ev.final ? 3 : undefined };
            if (ev.final) this.recognized(this, { result });
            else this.recognizing(this, { result });
          }
          if (ms === Infinity) this.canceled(this, { reason: 2 });
        });
        ok();
      }
      stopContinuousRecognitionAsync(ok) { ok(); }
      close() {}
    },
    PhraseListGrammar: { fromRecognizer: () => ({ addPhrases() {}, setWeight() {} }) },
  };
  return sdk;
}

test('录音测试工具：按速度送声音、保存识别记录、和对照稿比较', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azt-'));
  const wav = path.join(dir, 'sermon.wav');
  writeWav(wav, new Int16Array(16000 * 4));
  fs.writeFileSync(path.join(dir, 'demo_reference.txt'), '# 对照稿\n\n00:00  其实梦游在医学上跟心理学上呢叫做状态解离\n00:03  当人处在一个深度睡眠的时候\n');
  const script = [
    { at: 800, offset: 0, text: '其实梦游' },
    { at: 1500, offset: 0, text: '其实梦游在医学上' },
    { at: 2600, offset: 0, text: '其实梦游在医学上跟心理学上呢，叫做状态解离。', final: true },
    { at: 3200, offset: 2800, text: '当人处在' },
    { at: 3900, offset: 2800, text: '当人处在一个深度水面的时候。', final: true },
  ];
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  let out;
  try {
    out = await main([wav, '--name', 'demo', '--speed', '8', '--minutes', '1', '--ref', path.join(dir, 'demo_reference.txt')], {
      sdk: fakeSdk(script),
      issuer: { getToken: async () => ({ token: 't', region: 'westeurope' }) },
      env: { AZURE_SPEECH_KEY: 'k', AZURE_SPEECH_REGION: 'westeurope' },
      outDir: dir,
    });
  } finally {
    console.log = origLog;
  }
  const rows = fs.readFileSync(out.outFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(path.basename(out.outFile), 'demo_azure_asr.jsonl');
  assert.deepStrictEqual(rows.map((r) => [r.utteranceId, r.final, r.text]), script.map((e, k) => [k < 3 ? 1 : 2, Boolean(e.final), e.text]));
  assert.ok(rows.every((r, k) => k === 0 || r.t >= rows[k - 1].t), '时间要按顺序');
  assert.strictEqual(rows[2].audioMs, 2600);
  const report = fs.readFileSync(out.reportFile, 'utf8');
  assert.match(report, /识别错字率：6\.1%\*\*（对照稿 33 字，错 2 处/);
  assert.match(report, /度睡眠的 → 度水面的/);
  assert.ok(logs.some((l) => l.includes('node sim/compare.js')));
});

test('对齐：对照稿两头多出来的部分不算错', () => {
  const r = alignSemiGlobal('前面的话其实梦游在医学上后面的话', '其实梦游在一学上');
  assert.strictEqual(r.dist, 1);
  assert.strictEqual(r.refLen, 8);
  assert.deepStrictEqual(r.pairs[0], ['在医学 → 在一学', 1]);
});

test('录音测试工具 --translate：边识别边断句、翻译，算出每一步的延迟', async () => {
  const { realClock } = require('../lib/clock');
  const MockProvider = require('../translationProviders/mock');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azt-lat-'));
  const wav = path.join(dir, 'sermon.wav');
  writeWav(wav, new Int16Array(16000 * 3));
  const script = [
    { at: 500, offset: 0, text: '其实梦游' },
    { at: 1000, offset: 0, text: '其实梦游在医学上' },
    { at: 1500, offset: 0, text: '其实梦游在医学上跟心理学上呢，叫做状态解离。', final: true },
    { at: 1900, offset: 1600, text: '当人处在' },
    { at: 2400, offset: 1600, text: '当人处在一个深度睡眠的时候。', final: true },
  ];
  const primary = new MockProvider({ clock: realClock, latencyMs: 120, jitterMs: 0, translateFn: (t) => `ES(${t})` });
  const origLog = console.log;
  console.log = () => {};
  let out;
  try {
    out = await main([wav, '--name', 'lat', '--minutes', '1', '--translate'], {
      sdk: fakeSdk(script),
      issuer: { getToken: async () => ({ token: 't', region: 'westeurope' }) },
      env: { AZURE_SPEECH_KEY: 'k', AZURE_SPEECH_REGION: 'westeurope', TRANSLATION_PROVIDER: 'mock', TRANSLATION_FALLBACK: 'none' },
      outDir: dir,
      primary,
      punctuator: null,
    });
  } finally {
    console.log = origLog;
  }
  assert.ok(out.latencyFile, '要生成延迟报告');
  const md = fs.readFileSync(out.latencyFile, 'utf8');
  assert.match(md, /识别出字 → 切成一段/);
  assert.match(md, /切成一段 → 翻译好/);
  assert.ok(out.captions.length >= 2, `至少两段字幕，实际 ${out.captions.length}`);
  assert.ok(out.captions.every((c) => c.es.startsWith('ES(')));
  const lines = fs.readFileSync(path.join(dir, 'lat_azure_captions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.every((c) => c.committedAt && c.translatedAt && c.shownAt >= c.committedAt));
});

test('录音测试工具 --translate --manuscript：先预译讲章，再按讲章模式翻译', async () => {
  const { realClock } = require('../lib/clock');
  const MockProvider = require('../translationProviders/mock');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azt-ms-'));
  const wav = path.join(dir, 'sermon.wav');
  writeWav(wav, new Int16Array(16000 * 3));
  const msFile = path.join(dir, '讲章.txt');
  fs.writeFileSync(msFile, '其实梦游在医学上跟心理学上，叫做状态解离。当人处在一个深度睡眠的时候，大脑会突然半开机。\n“你这睡着的人当醒过来，从死里复活，基督就要光照你了。”');
  const script = [
    { at: 500, offset: 0, text: '其实梦游' },
    { at: 1000, offset: 0, text: '其实梦游在医学上' },
    { at: 1500, offset: 0, text: '其实梦游在医学上跟心理学上呢，叫做状态解离。', final: true },
    { at: 1900, offset: 1600, text: '当人处在' },
    { at: 2400, offset: 1600, text: '当人处在一个深度睡眠的时候。', final: true },
  ];
  const seen = [];
  const primary = new MockProvider({ clock: realClock, latencyMs: 50, jitterMs: 0, translateFn: (t) => `ES(${t})` });
  const origTranslate = primary.translate.bind(primary);
  primary.translate = (text, s, t, opts) => {
    seen.push(opts && opts.context && opts.context.manuscript);
    return origTranslate(text, s, t, opts);
  };
  const prepProvider = {
    name: 'fake',
    async complete({ user }) {
      const lines = user.split('\n').filter((l) => /^\d+\. /.test(l));
      return JSON.stringify({ lines: lines.map((l) => `ES:${l.replace(/^\d+\. /, '').slice(0, 4)}`) });
    },
  };
  const origLog = console.log;
  console.log = () => {};
  let out;
  try {
    out = await main([wav, '--name', 'lat', '--minutes', '1', '--translate', '--manuscript', msFile], {
      sdk: fakeSdk(script),
      issuer: { getToken: async () => ({ token: 't', region: 'westeurope' }) },
      env: { AZURE_SPEECH_KEY: 'k', AZURE_SPEECH_REGION: 'westeurope', TRANSLATION_PROVIDER: 'mock', TRANSLATION_FALLBACK: 'none' },
      outDir: dir,
      primary,
      prepProvider,
      punctuator: null,
    });
  } finally {
    console.log = origLog;
  }
  assert.ok(fs.existsSync(path.join(dir, '讲章.es.json')), '讲章预译存在讲章旁边');
  assert.ok(out.latencyFile.includes('lat_azure-manuscript'));
  assert.ok(out.captions.length >= 2);
  assert.ok(seen.length >= 2 && seen.every((m) => m && m.lines.length), '每段翻译都带着讲章参考');
  assert.ok(seen.some((m) => m.lines.some((l) => l.es && l.es.startsWith('ES:'))), '讲章参考里有预先翻好的西语');
  const lines = fs.readFileSync(path.join(dir, 'lat_azure-manuscript_captions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.some((c) => c.manuscript && c.manuscript.following));
});

test('录音测试工具 --translate --mixed always：每一段的声音和文字一起交给翻译引擎；Azure 没认出文字的那截声音也交给它听', async () => {
  const { realClock } = require('../lib/clock');
  const MockProvider = require('../translationProviders/mock');
  const { inspectWav } = require('../sim/fakeCloud');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azt-mixed-'));
  const wav = path.join(dir, 'mixed.wav');
  // 6 秒的声音：一直有人"说话"（正弦波）
  const pcm = new Int16Array(16000 * 6);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(6000 * Math.sin(i / 6));
  writeWav(wav, pcm);
  const sdk = fakeSdk([
    { at: 600, offset: 100, text: '我们的vida' },
    { at: 1200, offset: 100, text: '我们的vida espiritual esta relacionada' },
    { at: 1800, offset: 100, text: '我们的vida espiritual esta relacionada a每天的读经灵修祷告。', final: true },
    { at: 4300, offset: 2200, text: '', nomatch: true },
    { at: 5000, offset: 4500, text: '这是每一个基督徒都要做的' },
    { at: 5500, offset: 4500, text: '这是每一个基督徒都要做的。', final: true },
  ]);
  // 假 SDK：加上"没认出来"的结果
  sdk.NoMatchReason = { 0: 'NotRecognized' };
  sdk.NoMatchDetails = { fromResult: () => ({ reason: 0 }) };
  const Rec = sdk.SpeechRecognizer;
  sdk.SpeechRecognizer = class extends Rec {
    startContinuousRecognitionAsync(ok) {
      const self = this;
      const recognized = (s, e) => self.recognized(s, e);
      const queue = this.queue;
      this.stream.listeners.push((ms) => {
        while (queue.length && queue[0].at <= ms && queue[0].nomatch) {
          const ev = queue.shift();
          recognized(self, { result: { text: '', offset: ev.offset * 1e4, duration: (ev.at - 300 - ev.offset) * 1e4, reason: 0 } });
        }
      });
      super.startContinuousRecognitionAsync(ok);
    }
  };
  const seen = [];
  const primary = new MockProvider({ clock: realClock, latencyMs: 80, jitterMs: 0, hearsAudio: true });
  const orig = primary.translate.bind(primary);
  primary.translate = (text, s, t, options) => {
    if (options.audio) seen.push({ text, ms: inspectWav(options.audio).ms, only: Boolean(options.audioOnly) });
    return orig(text, s, t, options);
  };
  const origLog = console.log;
  console.log = () => {};
  let out;
  try {
    out = await main([wav, '--name', 'mx', '--minutes', '1', '--translate', '--mixed', 'always'], {
      sdk,
      issuer: { getToken: async () => ({ token: 't', region: 'westeurope' }) },
      env: { AZURE_SPEECH_KEY: 'k', AZURE_SPEECH_REGION: 'westeurope', TRANSLATION_PROVIDER: 'mock', TRANSLATION_FALLBACK: 'none' },
      outDir: dir,
      primary,
      punctuator: null,
    });
  } finally {
    console.log = origLog;
  }
  assert.strictEqual(out.captions.length, 3, JSON.stringify(out.captions.map((c) => c.zhRaw)));
  assert.ok(out.captions.every((c) => c.clip), '每一条都带着声音');
  assert.deepStrictEqual(out.captions.map((c) => Boolean(c.audioOnly)), [false, true, false]);
  assert.strictEqual(out.noMatches.length, 1);
  assert.strictEqual(out.noMatches[0].handled, true);
  assert.ok(seen.some((x) => x.only && x.ms >= 1500), `只有声音的那一段：${JSON.stringify(seen)}`);
  assert.ok(seen.some((x) => x.text.includes('读经灵修祷告') && x.ms >= 1500));
  const md = fs.readFileSync(out.mixedFile, 'utf8');
  assert.match(md, /识别：我们的vida espiritual esta relacionada a每天的读经灵修祷告/);
  assert.match(md, /识别：（没有识别出文字）/);
  assert.match(md, /听了 \d+\.\d 秒/);
  // --mixed 一定要和 --translate 一起用
  await assert.rejects(() => main([wav, '--name', 'mx', '--mixed', 'always'], { sdk, issuer: { getToken: async () => ({}) }, env: { AZURE_SPEECH_KEY: 'k', AZURE_SPEECH_REGION: 'westeurope' }, outDir: dir }), /--translate/);
});
