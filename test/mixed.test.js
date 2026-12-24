/**
 * 4.9 中西文混合讲道的测试（不联网、不需要 key）：
 *  - 夹着外文的文字怎么算长度、怎么断句（不再三四个词切一段，不从词中间切开）
 *  - 每一段对应声音的第几毫秒到第几毫秒
 *  - 服务器留着的声音（lib/audioTap.js）：收包、切片、WAV
 *  - 流水线：什么时候把声音交给翻译引擎、切哪一截；识别引擎一个字都没写出来的声音
 *  - 翻译外壳和 Gemini：带着声音的请求、模型听不了声音时退回只看文字
 *  - Azure 的"有人说话但没认出来"（NoMatch）
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const { VirtualClock } = require('../lib/clock');
const { Segmenter, alignAudioTimes } = require('../lib/segmenter');
const { Glossary } = require('../lib/glossary');
const { Pipeline } = require('../lib/pipeline');
const { Translator } = require('../lib/translator');
const { AudioTap, wavHeader } = require('../lib/audioTap');
const { unitPrefix, unitLength, looksForeign, foreignWords } = require('../lib/textUtils');
const { buildUserMessage } = require('../translationProviders/prompt');
const GeminiProvider = require('../translationProviders/gemini');
const MockProvider = require('../translationProviders/mock');
const { AzureAsrEngine } = require('../public/azure-asr');
const PcmTap = require('../public/pcm-tap');
const { inspectWav } = require('../sim/fakeCloud');
const { loadConfig } = require('../lib/config');

const glossary = Glossary.load({
  glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
  correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
});
const AZURE = loadConfig({}).segmenterProfiles.azure;
const quietLog = { log() {}, warn() {} };

// ---------- 长度、像不像外语 ----------

test('长度：纯中文就是字数（null = 和以前完全一样）；拉丁字母一个算 0.3，空格不算', () => {
  assert.strictEqual(unitPrefix('神爱世人，甚至将他的独生子赐给他们'), null);
  // 只有 ok、PPT、no 这种短词：也和以前一样（有的讲员一场说上百次 ok，断句的节奏不能变）
  assert.strictEqual(unitPrefix('立刻去做OK要有行动OK还有吗'), null);
  assert.strictEqual(unitPrefix('我们来看PPT no no'), null);
  assert.strictEqual(unitLength('给大家听ok'), 6);
  assert.strictEqual(unitLength('神爱世人'), 4);
  assert.strictEqual(unitLength('vida espiritual'), 4.2); // 14 个字母
  assert.strictEqual(unitLength('我们的vida espiritual esta relacionada a每天的读经'), 17); // 6 + 5 个汉字，30 个字母
  const U = unitPrefix('我们的vida');
  assert.deepStrictEqual(Array.from(U), [0, 1, 2, 3, 3.3, 3.6, 3.9, 4.2]);
  assert.strictEqual(unitLength("kuzemo's"), 2.1, "词里面的 ' 不算");
});

test('像不像夹着外语：两个以上不认识的外文词才算；PPT、OK、amen 这些讲道里常见的不算', () => {
  assert.ok(looksForeign('contoto to corazon'));
  assert.ok(looksForeign('我们的vida espiritual esta relacionada a每天的读经'));
  assert.ok(looksForeign('就是relacionada'), '一个很长的词也算');
  assert.ok(!looksForeign('我们来看PPT'));
  assert.ok(!looksForeign('OK好我们开始'));
  assert.ok(!looksForeign('阿们amen'));
  assert.ok(!looksForeign('吃jamon'), '只有一个短词：不算（太容易误判）');
  assert.ok(!looksForeign('今天我们要一起来看路加福音'));
  assert.deepStrictEqual(foreignWords('ok la Puerto de lagua'), ['Puerto', 'lagua']);
});

// ---------- 断句 ----------

function setupSeg(config = {}) {
  const clock = new VirtualClock(0);
  const commits = [];
  const previews = [];
  const seg = new Segmenter({
    clock,
    config: { ...AZURE, ...config },
    onCommit: (c) => commits.push({ ...c, t: clock.now() }),
    onPreview: (p) => previews.push(p),
    protectedSpans: (t) => glossary.protectedSpans(t),
  });
  const tick = clock.setInterval(() => seg.tick(), 150);
  return { clock, seg, commits, previews, stop: () => clock.clearInterval(tick) };
}

/** 模拟 Azure 的中间结果：每隔 stepMs 多出一截（中文按字、外文按词），带着声音的位置 */
function speak(clock, seg, { key = 1, text, start = 0, stepMs = 250, final = true, finalText, finalDelay = 600, stream = 7, audio = true }) {
  const steps = [];
  const re = /[A-Za-zÀ-ɏ'’-]+\s*|[^A-Za-zÀ-ɏ'’-]{1,2}/g;
  let m;
  let pos = 0;
  while ((m = re.exec(text))) {
    pos += m[0].length;
    steps.push(pos);
  }
  let t = start;
  steps.forEach((p, i) => {
    t = start + (i + 1) * stepMs;
    const at = t;
    const meta = audio ? { audioStartMs: start, audioEndMs: at - 100, stream } : {};
    clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: key, text: text.slice(0, p).trimEnd(), final: false, ...meta }), at);
  });
  const end = t + finalDelay;
  if (final) {
    const meta = audio ? { audioStartMs: start, audioEndMs: t - 100, stream } : {};
    clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: key, text: finalText || text, final: true, ...meta }), end);
  }
  return { end, lastAudioMs: t - 100 };
}

test('断句：一长串西语（识别引擎写成的字母）按说话的时间切，不再三四个词一段，也不从词中间切开', async () => {
  const { clock, seg, commits, stop } = setupSeg();
  const text = 'diya primeto el mes septimo el sacred otezdras yabo ali and de la sablia questava composta vomres in mujeres des de la va astel mevio via and la plata quesa frenda la puerto de lauwa total pueblo esta miyatua';
  const { end } = speak(clock, seg, { text, stepMs: 300 });
  await clock.runUntil(end + 3000);
  stop();
  const words = text.split(' ');
  assert.strictEqual(commits.map((c) => c.text).join(' '), text, '一个词都不丢、不重复，词也没有被切开');
  for (const c of commits) for (const w of c.text.split(' ')) assert.ok(words.includes(w), `"${w}" 不是完整的词`);
  assert.ok(commits.length >= 2 && commits.length <= 5, `${words.length} 个词应该切成两到五段，实际 ${commits.length} 段`);
  for (const c of commits.slice(0, -1)) assert.ok(unitLength(c.text) >= 12, `不是最后一段的话不应该太短：${c.text}`);
  for (const c of commits) assert.ok(unitLength(c.text) <= 37, `一段不应该太长：${c.text}`);
});

test('断句：文字正好停在一个外文词后面时不在那里切（那个词可能还没写完："puert" → "puerto"）', async () => {
  const { clock, seg, commits, stop } = setupSeg();
  const base = 'antonis total pueblo comonso lombre ceremony and la plaza quista frenda la';
  // 识别结果先停在半个词上，等了很久（超过"放宽断点"的时间）才写完
  clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: base, final: false }), 100);
  clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: `${base} puert`, final: false }), 400);
  clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: `${base} puerto de lagua`, final: false }), 2600);
  clock.setTimeout(() => seg.handleAsr({ sessionId: 's', utteranceId: 1, text: `${base} puerto de lagua de la`, final: true }), 3200);
  await clock.runUntil(8000);
  stop();
  const all = commits.map((c) => c.text);
  assert.ok(!all.some((t) => /puert$/.test(t) || /^o de/.test(t)), `"puerto" 被切开了：${JSON.stringify(all)}`);
  assert.strictEqual(all.join(' '), `${base} puerto de lagua de la`);
});

test('断句：中文里夹着一小段西语，是完整的一句就整句提交；长度按时间算（不会因为字母多就拆开）', async () => {
  const { clock, seg, commits, stop } = setupSeg();
  const text = '我们的vida espiritual esta relacionada a每天的读经灵修祷告';
  const { end } = speak(clock, seg, { text });
  await clock.runUntil(end + 3000);
  stop();
  assert.deepStrictEqual(commits.map((c) => c.text), [text]);
});

test('断句：留着的短尾巴以外文词结尾，和下一句接起来时中间有空格（"Israel" + "diya" 不能变成 "Israeldiya"）', async () => {
  const { clock, seg, commits, stop } = setupSeg();
  const a = speak(clock, seg, { key: 1, text: 'Israel', finalText: 'Israel。' });
  const b = speak(clock, seg, { key: 2, text: 'diya primeto el mes septimo', start: a.end + 300 });
  await clock.runUntil(b.end + 3000);
  stop();
  assert.deepStrictEqual(commits.map((c) => c.text), ['Israel diya primeto el mes septimo']);
});

test('断句：纯中文的讲道，带不带声音位置切出来的都一样', async () => {
  const text = '我们来看第三个比喻就是浪子的比喻一个人有两个儿子小儿子对父亲说父亲请你把我应得的家业分给我但是结果呢他花尽了一切所以弟兄姊妹我们要回到以马内利的神面前';
  const run = async (audio) => {
    const { clock, seg, commits, stop } = setupSeg();
    const { end } = speak(clock, seg, { text, stepMs: 180, audio });
    await clock.runUntil(end + 3000);
    stop();
    return commits.map((c) => [c.text, c.reason, c.t]);
  };
  assert.deepStrictEqual(await run(true), await run(false));
});

// ---------- 每一段对应的声音 ----------

test('每个字的时间：相同的字沿用原来的，定稿里新加的标点算在前一个字上，新出现的字在两头之间平均', () => {
  let t = alignAudioTimes('', null, '我们', 1000, 0);
  assert.deepStrictEqual(t, [500, 1000]);
  t = alignAudioTimes('我们', t, '我们今天', 2000, 0);
  assert.deepStrictEqual(t, [500, 1000, 1500, 2000]);
  // 定稿：中间加了逗号、结尾加了句号
  t = alignAudioTimes('我们今天', t, '我们，今天。', 2000, 0);
  assert.deepStrictEqual(t, [500, 1000, 1000, 1500, 2000, 2000]);
  // 只改了一个字：别的字的时间不动
  t = alignAudioTimes('我们今天', [500, 1000, 1500, 2000], '我门今天', 2100, 0);
  assert.deepStrictEqual(t, [500, 1000, 1500, 2000]);
  // 识别结果没有带声音位置（比如重连时补发的定稿）：新出现的字跟着最后一个知道的时间
  t = alignAudioTimes('我们', [500, 1000], '我们今天', null, 0);
  assert.deepStrictEqual(t, [500, 1000, 1000, 1000]);
});

test('切出来的每一段都带着它对应的声音；一句话拆成几段时首尾相接', async () => {
  const { clock, seg, commits, stop } = setupSeg();
  const text = '我们来看第三个比喻就是浪子的比喻一个人有两个儿子小儿子对父亲说父亲请你把我应得的家业分给我但是结果呢他花尽了一切';
  const { end, lastAudioMs } = speak(clock, seg, { text, stepMs: 300, start: 5000, stream: 42 });
  await clock.runUntil(end + 3000);
  stop();
  assert.ok(commits.length >= 3);
  for (const c of commits) {
    assert.ok(c.audio && c.audio.stream === 42, `这一段没有声音：${c.text}`);
    assert.ok(c.audio.endMs > c.audio.startMs);
  }
  assert.strictEqual(commits[0].audio.startMs, 5000, '第一段从这句话开始的地方算起');
  for (let i = 1; i < commits.length; i++) assert.strictEqual(commits[i].audio.startMs, commits[i - 1].audio.endMs, '后一段从前一段结束的地方开始');
  assert.strictEqual(commits[commits.length - 1].audio.endMs, lastAudioMs);
  // 每一段的时间和它的字数大致成比例（这里每 300 毫秒两个字）
  for (const c of commits) {
    const expected = (c.text.length / 2) * 300;
    assert.ok(Math.abs(c.audio.endMs - c.audio.startMs - expected) <= 450, `${c.text}：${c.audio.endMs - c.audio.startMs}ms，应该约 ${expected}ms`);
  }
});

test('识别结果没有带声音位置（Chrome 识别、旧的记录）：audio 是 null，别的照常', async () => {
  const { clock, seg, commits, previews, stop } = setupSeg();
  const { end } = speak(clock, seg, { text: '今天我们要一起来看路加福音第十五章', audio: false });
  await clock.runUntil(end + 3000);
  stop();
  assert.strictEqual(commits.length, 1);
  assert.strictEqual(commits[0].audio, null);
  assert.ok(previews.every((p) => p.audio === null));
});

test('提前翻译的那一段（预判）也带着声音，和后来真的切下来的那一段是同一截', async () => {
  const { clock, seg, commits, previews, stop } = setupSeg();
  const { end } = speak(clock, seg, { text: '我们的vida espiritual esta relacionada a每天的读经灵修祷告', stream: 3 });
  await clock.runUntil(end + 3000);
  stop();
  const hit = previews.find((p) => p.text.replace(/[。，]/g, '') === commits[0].text.replace(/[。，]/g, ''));
  assert.ok(hit, '整句应该预判过');
  assert.deepStrictEqual(hit.audio, commits[0].audio);
});

// ---------- 服务器留着的声音 ----------

/** 一段正弦波（amp = 音量，0 = 静音），16 位 PCM */
function tone(ms, amp = 8000, rate = 16000) {
  const n = Math.round((ms * rate) / 1000);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 440 * i) / rate)), i * 2);
  return buf;
}

/** 把一段 PCM 像控制端那样 100 毫秒一包地发给 tap */
function feed(tap, stream, pcm, startSample = 0) {
  for (let off = 0; off < pcm.length; off += 3200) {
    const part = pcm.subarray(off, Math.min(pcm.length, off + 3200));
    assert.ok(tap.push(AudioTap.frame(stream, startSample + off / 2, part)));
  }
  return startSample + pcm.length / 2;
}

test('声音：控制端的包（浏览器里打的包和服务器认的是同一种格式）收下来，按毫秒切出来的正好是那一段', () => {
  const tap = new AudioTap();
  // 浏览器那边的打包函数
  const browserFrame = Buffer.from(PcmTap.frame(9, 0, new Int16Array([1, -2, 3, -4])));
  assert.ok(AudioTap.isAudioFrame(browserFrame));
  assert.deepStrictEqual(browserFrame, AudioTap.frame(9, 0, Buffer.from(new Int16Array([1, -2, 3, -4]).buffer)));
  // 3 秒：每个采样的值就是它的序号（看得出切得准不准）
  const n = 48000;
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) pcm.writeInt16LE(i % 30000, i * 2);
  feed(tap, 5, pcm);
  assert.strictEqual(tap.latestMs(5), 3000);
  const s = tap.slice(5, 1000, 1500);
  assert.strictEqual(s.pcm.length, 8000 * 2);
  assert.strictEqual(s.pcm.readInt16LE(0), 16000);
  assert.strictEqual(s.pcm.readInt16LE(s.pcm.length - 2), 23999);
  // 超出手上有的范围：只给有的
  const tail = tap.slice(5, 2800, 9999);
  assert.deepStrictEqual([tail.startMs, tail.endMs], [2800, 3000]);
  assert.strictEqual(tap.slice(5, 4000, 5000), null);
  assert.strictEqual(tap.slice(6, 0, 1000), null, '别的一路没有声音');
  // 不是声音包的二进制消息：不收
  assert.strictEqual(tap.push(Buffer.from('hello world, not audio')), null);
  assert.strictEqual(tap.stats.bad, 1);
});

test('声音：WAV 的文件头是对的（16 kHz、单声道、16 位），假的 Gemini 也认', () => {
  const tap = new AudioTap();
  feed(tap, 1, tone(2000));
  const w = tap.wav(1, 500, 1500);
  assert.strictEqual(w.ms, 1000);
  const file = Buffer.from(w.base64, 'base64');
  assert.strictEqual(file.length, 44 + 32000);
  assert.deepStrictEqual(file.subarray(0, 44), wavHeader(32000, 16000));
  const info = inspectWav({ mimeType: 'audio/wav', data: w.base64 });
  assert.strictEqual(info.ms, 1000);
  assert.ok(info.rms > 5000, `正弦波的音量 ${info.rms}`);
});

test('声音：中间缺了几包（网络断过）补成静音，位置不会错；只留最近一段时间的；最多留三路', () => {
  const tap = new AudioTap({ keepMs: 5000 });
  let at = feed(tap, 1, tone(1000));
  at += 16000; // 缺了 1 秒
  feed(tap, 1, tone(1000), at);
  const s = tap.slice(1, 0, 3000);
  assert.strictEqual(s.pcm.length, 48000 * 2);
  assert.strictEqual(s.pcm.readInt16LE(24000 * 2), 0, '缺的那一秒是静音');
  assert.notStrictEqual(s.pcm.readInt16LE((32000 + 9) * 2), 0);
  // 再来 10 秒：最早的被丢掉
  feed(tap, 1, tone(10000), at + 16000);
  assert.ok(tap.earliestMs(1) >= 13000 - 5000 - 200, `最早的声音 ${tap.earliestMs(1)}`);
  assert.strictEqual(tap.slice(1, 0, 1000), null);
  for (const id of [2, 3, 4]) feed(tap, id, tone(300));
  assert.ok(!tap.has(1) && tap.has(2) && tap.has(4));
});

test('声音：开头的停顿可以去掉——从第一处有人说话的地方（前面留 150 毫秒）听起', () => {
  const tap = new AudioTap();
  let at = feed(tap, 1, tone(2000, 20)); // 很安静的背景声
  at = feed(tap, 1, tone(1500, 6000), at); // 说话
  assert.strictEqual(tap.firstSoundMs(1, 0, 3500), 1850);
  assert.strictEqual(tap.firstSoundMs(1, 300, 1900), 1900, '这一截里一直很安静');
  assert.strictEqual(tap.firstSoundMs(1, 2500, 3400), 2500, '一开始就有人说话');
});

test('声音：上一段后面还有没有"没写成文字的话"——紧接着一直在说：从上一段结束的地方听起；停了一下又说：从又开始说的地方；只是停顿：不用听', () => {
  // 0–2 秒说话（上一段字幕到 1.9 秒）；2–4 秒安静；4–6 秒又说话；6–8 秒安静
  const tap = new AudioTap();
  let at = feed(tap, 1, tone(2000, 6000));
  at = feed(tap, 1, tone(2000, 20), at);
  at = feed(tap, 1, tone(2000, 6000), at);
  feed(tap, 1, tone(2000, 20), at);
  assert.strictEqual(tap.resumeMs(1, 1700, 3800), 3800, '后面只是停顿');
  assert.strictEqual(tap.resumeMs(1, 1700, 7500), 3850, '停了一下又说：从 4 秒前 150 毫秒听起');
  assert.strictEqual(tap.resumeMs(1, 6100, 7900), 7900);
  // 上一段字幕只到 0.5 秒，后面还连着说了 1.5 秒：从 0.5 秒听起
  assert.strictEqual(tap.resumeMs(1, 500, 3800), 500, '紧接着一直在说');
});

// ---------- 流水线 ----------

function setupPipeline({ mixed = 'always', hears = true, fallback = null } = {}) {
  const clock = new VirtualClock(0);
  const calls = [];
  const primary = new MockProvider({ clock, latencyMs: 300, jitterMs: 0, glossary, hearsAudio: hears });
  const orig = primary.translate.bind(primary);
  primary.translate = (text, s, t, options) => {
    calls.push({ text, options, at: clock.now() });
    return orig(text, s, t, options);
  };
  const tap = new AudioTap();
  const translator = new Translator({ primary, fallback, clock });
  const pipeline = new Pipeline({ clock, glossary, translator, segmenterConfig: {}, minGapMs: 0, catchUpGapMs: 0, speculate: true, mixed, audioTap: tap });
  pipeline.setAsrEngine('azure', loadConfig({}).segmenterProfiles);
  const captions = [];
  const skipped = [];
  pipeline.on('caption', (c) => captions.push(c));
  pipeline.on('caption-skipped', (c) => skipped.push(c));
  const tick = clock.setInterval(() => pipeline.tick(), 150);
  return { clock, pipeline, tap, calls, captions, skipped, primary, stop: () => clock.clearInterval(tick) };
}

/** 讲员说了 ms 毫秒：声音一包一包进来（每 100 毫秒），到 fromMs + ms 为止 */
function streamAudio(clock, tap, stream, fromMs, ms, amp = 6000) {
  for (let t = 0; t < ms; t += 100) {
    clock.setTimeout(() => tap.pushPcm(stream, ((fromMs + t) * 16000) / 1000, tone(100, amp)), fromMs + t + 100);
  }
}

test('每一句都听：切下来的每一段，都把它对应的那截声音（前后各多一点）和文字一起交给翻译引擎', async () => {
  const { clock, pipeline, tap, calls, captions, stop } = setupPipeline({ mixed: 'always' });
  const text = '我们的vida espiritual esta relacionada a每天的读经灵修祷告';
  streamAudio(clock, tap, 7, 0, 8000);
  const { end, lastAudioMs } = speak(clock, pipeline, { text, start: 1000, stream: 7 });
  await clock.runUntil(end + 3000);
  stop();
  assert.strictEqual(captions.length, 1);
  const c = captions[0];
  assert.ok(c.clip, '这一段应该带着声音');
  assert.ok(c.es.includes('[oído'), c.es);
  // 从这句话开始前 0.3 秒，到结束后 0.3 秒
  assert.ok(Math.abs(c.clip.startMs - 700) <= 100, `开头 ${c.clip.startMs}`);
  // 结尾多留 0.3 秒；提前翻译（预判）的那一次，声音才刚到服务器，能多留多少留多少（这里是 0.1 秒）
  assert.ok(c.clip.endMs >= lastAudioMs + 100 && c.clip.endMs <= lastAudioMs + 300, `结尾 ${c.clip.endMs}，应该在 ${lastAudioMs + 100}–${lastAudioMs + 300}`);
  const req = calls.find((x) => x.options.audio && x.text.includes('读经灵修祷告'));
  assert.strictEqual(req.options.audio.mimeType, 'audio/wav');
  assert.strictEqual(inspectWav(req.options.audio).ms, req.options.audio.ms);
  assert.ok(!req.options.noFallback, '中文占大部分：主引擎出错时还可以用备用引擎');
});

test('每一句都听：上一段和这一段之间没有识别出文字的声音（讲员说了西语、识别引擎没写）也在这一段的声音里；安静的停顿不带', async () => {
  const { clock, pipeline, tap, captions, stop } = setupPipeline({ mixed: 'always' });
  // 0–3 秒：第一句中文；3–6.5 秒：讲员说西语，识别引擎什么都没写；7–10 秒：第二句中文
  streamAudio(clock, tap, 7, 0, 10500);
  const a = speak(clock, pipeline, { key: 1, text: '如果我们想要属灵生命进步', start: 500, stream: 7 });
  const b = speak(clock, pipeline, { key: 2, text: '这是每一个基督徒都要做的', start: 7000, stream: 7 });
  await clock.runUntil(b.end + 3000);
  assert.strictEqual(captions.length, 2);
  assert.ok(captions[1].clip.startMs <= a.lastAudioMs + 100, `第二段的声音应该从第一段结束的地方（${a.lastAudioMs}）听起，实际 ${captions[1].clip.startMs}`);
  assert.ok(captions[1].clip.ms >= 5500);
  stop();

  // 同样的两句话，中间是安静的停顿：第二段的声音只从它自己开始的地方听起
  const q = setupPipeline({ mixed: 'always' });
  streamAudio(q.clock, q.tap, 7, 0, 2000);
  streamAudio(q.clock, q.tap, 7, 2000, 4800, 15); // 安静
  streamAudio(q.clock, q.tap, 7, 6800, 4000);
  speak(q.clock, q.pipeline, { key: 1, text: '如果我们想要属灵生命进步', start: 500, stream: 7 });
  const b2 = speak(q.clock, q.pipeline, { key: 2, text: '这是每一个基督徒都要做的', start: 7000, stream: 7 });
  await q.clock.runUntil(b2.end + 3000);
  q.stop();
  assert.strictEqual(q.captions.length, 2);
  assert.ok(q.captions[1].clip.startMs >= 6500, `安静的停顿不用带：${q.captions[1].clip.startMs}`);
});

test('只说中文（默认）：不带声音，请求和以前一样；偶尔夹一句：只有出现一串外文字母的那几段带声音', async () => {
  const off = setupPipeline({ mixed: 'off' });
  streamAudio(off.clock, off.tap, 7, 0, 6000);
  const o = speak(off.clock, off.pipeline, { text: '我们的vida espiritual esta relacionada a每天的读经灵修祷告', start: 500, stream: 7 });
  await off.clock.runUntil(o.end + 3000);
  off.stop();
  assert.ok(off.calls.length && off.calls.every((x) => !x.options.audio));
  assert.ok(off.calls.every((x) => x.options.foreign === true), '没有声音，但告诉翻译引擎那串字母是识别引擎记下的读音');
  assert.strictEqual(off.captions[0].clip, undefined);

  const auto = setupPipeline({ mixed: 'auto' });
  streamAudio(auto.clock, auto.tap, 7, 0, 16000);
  const a1 = speak(auto.clock, auto.pipeline, { key: 1, text: '今天我们要一起来看路加福音第十五章', start: 500, stream: 7 });
  const a2 = speak(auto.clock, auto.pipeline, { key: 2, text: '你要contoto to corazon爱主你的神', start: a1.end + 500, stream: 7 });
  const a3 = speak(auto.clock, auto.pipeline, { key: 3, text: '这是第一条也是最大的诫命', start: a2.end + 500, stream: 7 });
  const a4 = speak(auto.clock, auto.pipeline, { key: 4, text: '所以弟兄姊妹我们要回到神的面前', start: a3.end + 500, stream: 7 });
  await auto.clock.runUntil(a4.end + 3000);
  auto.stop();
  const heard = auto.captions.filter((c) => c.clip).map((c) => c.zhRaw);
  assert.ok(heard.length >= 2 && heard.some((t) => t.includes('corazon')), `夹着外文的那一段要带声音：${JSON.stringify(heard)}`);
  assert.ok(auto.captions.filter((c) => /路加福音|回到神的面前/.test(c.zhRaw)).every((c) => !c.clip), '离得远的纯中文段不带');
  const after = auto.captions[auto.captions.findIndex((c) => c.zhRaw.includes('corazon')) + 1];
  assert.ok(after.clip, `夹着外文的那一段后面紧跟的一段也带（讲员可能还在说西语）：${after.zhRaw}`);
  assert.ok(auto.calls.filter((x) => x.text.includes('路加福音')).every((x) => !x.options.audio && !x.options.foreign));
});

test('翻译引擎听不了声音（不是 Gemini）：不切声音，只按文字翻（带上那条说明）', async () => {
  const { clock, pipeline, tap, calls, captions, stop } = setupPipeline({ mixed: 'always', hears: false });
  assert.strictEqual(pipeline.canHear(), false);
  streamAudio(clock, tap, 7, 0, 6000);
  const { end } = speak(clock, pipeline, { text: '你要contoto to corazon爱主你的神', start: 500, stream: 7 });
  await clock.runUntil(end + 3000);
  stop();
  assert.strictEqual(captions.length, 1);
  assert.ok(calls.every((x) => !x.options.audio && x.options.foreign));
  assert.strictEqual(pipeline.handleUnrecognized({ stream: 7, startMs: 1000, endMs: 4000 }), false);
});

test('一大段都是那种字母（中文很少）：主引擎出错时不用备用引擎（它只会照着字母翻）', async () => {
  const clock = new VirtualClock(0);
  const fallback = { name: 'deepl', calls: 0, translate() { this.calls++; return Promise.resolve('basura'); } };
  const p = setupPipeline({ mixed: 'always' });
  const req = p.pipeline._request('diya primeto el mes septimo el sacred otezdras', '', { audio: null });
  assert.strictEqual(req.noFallback, undefined, '没有声音时不设');
  streamAudio(p.clock, p.tap, 7, 0, 5000);
  await p.clock.runUntil(5200);
  const withAudio = p.pipeline._request('diya primeto el mes septimo el sacred otezdras', '', { audio: { stream: 7, startMs: 1000, endMs: 4000 } });
  assert.ok(withAudio.audio && withAudio.noFallback === true);
  const mostlyChinese = p.pipeline._request('我们的vida espiritual每天都要读经灵修祷告', '', { audio: { stream: 7, startMs: 1000, endMs: 4000 } });
  assert.ok(mostlyChinese.audio && !mostlyChinese.noFallback);
  p.stop();
  // 翻译外壳：noFallback 的请求，主引擎失败就是失败
  const primary = { name: 'gemini', supportsAudio: true, translate: () => Promise.reject(new Error('Gemini 接口报错 500')) };
  const tr = new Translator({ primary, fallback, clock });
  let err;
  tr.translate('diya primeto', { audio: { data: 'x', ms: 1000 }, noFallback: true }).catch((e) => { err = e; });
  await clock.runUntil(9000);
  assert.ok(err && /500/.test(err.message));
  assert.strictEqual(fallback.calls, 0);
});

test('带着声音的请求：多给主引擎 2 秒、不同时请求备用引擎；主引擎真的超时了才用备用引擎（不带声音）', async () => {
  const clock = new VirtualClock(0);
  const seen = [];
  const mk = (name, ms, hang = false) => ({
    name,
    supportsAudio: name === 'gemini',
    translate(text, s, t, options) {
      seen.push({ name, at: clock.now(), audio: Boolean(options.audio), foreign: options.foreign });
      return new Promise((resolve) => { if (!hang) clock.setTimeout(() => resolve(`${name}:${text}`), ms); });
    },
  });
  // 主引擎 3.5 秒才回（平时 2 秒就会同时请求备用引擎）：带着声音时等它
  let tr = new Translator({ primary: mk('gemini', 3500), fallback: mk('deepl', 300), clock, timeoutMs: 4000, hedgeAfterMs: 2000 });
  let result;
  tr.translate('我们的vida', { audio: { data: 'x', ms: 3000 } }).then((r) => { result = r; });
  await clock.runUntil(10000);
  assert.strictEqual(result.provider, 'gemini');
  assert.deepStrictEqual(seen.map((x) => x.name), ['gemini']);
  // 主引擎一直不回：6 秒（4 + 2）后才用备用引擎，交给它的请求不带声音
  seen.length = 0;
  tr = new Translator({ primary: mk('gemini', 0, true), fallback: mk('deepl', 300), clock, timeoutMs: 4000, hedgeAfterMs: 2000 });
  const t0 = clock.now();
  result = null;
  tr.translate('我们的vida', { audio: { data: 'x', ms: 3000 } }).then((r) => { result = r; });
  await clock.runUntil(t0 + 10000);
  assert.strictEqual(result.provider, 'deepl');
  assert.strictEqual(result.latencyMs, 6300);
  assert.deepStrictEqual(seen.map((x) => [x.name, x.audio]), [['gemini', true], ['deepl', false]]);
});

test('识别引擎一个字都没写出来的声音（Azure 的 NoMatch）：选了"每一句都听"时单独交给翻译引擎听，字幕按顺序出来', async () => {
  const { clock, pipeline, tap, calls, captions, stop } = setupPipeline({ mixed: 'always' });
  streamAudio(clock, tap, 7, 0, 12000);
  const a = speak(clock, pipeline, { key: 1, text: '如果我们想要属灵生命进步', start: 500, stream: 7 });
  // 3.5–7 秒讲员说了一句西语，Azure 在 7.6 秒时说"没认出来"
  let handled;
  clock.setTimeout(() => { handled = pipeline.handleUnrecognized({ stream: 7, startMs: 3500, endMs: 7000 }); }, 7600);
  const b = speak(clock, pipeline, { key: 2, text: '这是每一个基督徒都要做的', start: 8000, stream: 7 });
  await clock.runUntil(b.end + 3000);
  stop();
  assert.strictEqual(handled, true);
  assert.deepStrictEqual(captions.map((c) => c.reason === 'audio-only'), [false, true, false]);
  const only = captions[1];
  assert.strictEqual(only.zhRaw, '');
  assert.ok(only.clip.startMs >= a.lastAudioMs - 300 && only.clip.startMs <= 3500, `从第一句结束（${a.lastAudioMs}）到那句西语开始之间听起：${only.clip.startMs}`);
  assert.ok(Math.abs(only.clip.endMs - 7300) <= 100);
  const req = calls.find((x) => x.options.audioOnly);
  assert.ok(req.options.audio && req.options.noFallback && req.text === '');
  // 第三句的声音不会把那句西语再听一遍
  assert.ok(captions[2].clip.startMs >= 7000 - 300, `第三句从 ${captions[2].clip.startMs} 听起`);
});

test('没认出来的声音：太短的（咳嗽、杂音）、已经算在前面字幕里的、没选"每一句都听"的，都不处理', async () => {
  const { clock, pipeline, tap, stop } = setupPipeline({ mixed: 'always' });
  streamAudio(clock, tap, 7, 0, 6000);
  await clock.runUntil(6200);
  assert.strictEqual(pipeline.handleUnrecognized({ stream: 7, startMs: 2000, endMs: 2300 }), false, '太短');
  assert.strictEqual(pipeline.handleUnrecognized({ stream: 99, startMs: 1000, endMs: 4000 }), false, '没有这一路声音');
  assert.strictEqual(pipeline.handleUnrecognized({ stream: 7, startMs: 1000, endMs: 4000 }), true);
  assert.strictEqual(pipeline.handleUnrecognized({ stream: 7, startMs: 1500, endMs: 4100 }), false, '已经听过了');
  pipeline.setMixed('auto');
  assert.strictEqual(pipeline.handleUnrecognized({ stream: 7, startMs: 4500, endMs: 5900 }), false);
  await clock.runUntil(9000);
  stop();
});

// ---------- 提示词、Gemini ----------

test('提示词：带声音 / 只有声音 / 只有文字里的字母，各有一段说明；纯中文的请求没有（和以前一样）', () => {
  const plain = buildUserMessage({ text: '今天我们来看路加福音' });
  assert.ok(!/Mixed-language|Latin-letter/.test(plain));
  assert.ok(plain.endsWith('Segment to translate:\n今天我们来看路加福音'));
  const heard = buildUserMessage({ text: '我们的vida', audio: true });
  assert.ok(/an audio clip of this segment is attached/.test(heard) && heard.endsWith('Segment to translate:\n我们的vida'));
  const only = buildUserMessage({ text: '', audio: true, audioOnly: true });
  assert.ok(/NO text for it/.test(only) && only.endsWith('(no text — listen to the audio clip)'));
  const letters = buildUserMessage({ text: 'contoto to corazon', foreign: true });
  assert.ok(/Note on the Latin-letter words/.test(letters) && !/audio clip/.test(letters));
  // 4.10.1：英文词翻成西语（"different" 原样留在了字幕里）；唱诗时零星的几个字母不出字幕（"Steve"、"beyond"）
  assert.ok(/Words he said in English: translate them into Spanish/.test(heard));
  assert.ok(/only a few Latin letters \(no Chinese\) and the clip is singing, music or has no clear speech from the pastor, return an empty translation/.test(heard));
  assert.ok(!/Words he said in English/.test(plain) && !/Words he said in English/.test(letters));
});

function fakeServer(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        const rec = { url: req.url, body: body ? JSON.parse(body) : null };
        requests.push(rec);
        const [status, payload] = handler(rec, requests);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      });
    });
    server.listen(0, () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}` }));
  });
}
const geminiReply = (obj) => ({ candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(obj) }] }, finishReason: 'STOP' }] });

test('Gemini：带着声音的请求——声音（inlineData，audio/wav）放在文字前面，文字里有说明；回复里的 zh 是它听到的原话', async () => {
  const { server, requests, url } = await fakeServer(() => [200, geminiReply({ zh: '我们的 vida espiritual está relacionada a 每天的读经', translation: 'Nuestra vida espiritual está relacionada con la lectura diaria de la Biblia' })]);
  try {
    const p = new GeminiProvider({ apiKey: 'k', apiUrl: url, log: quietLog });
    assert.strictEqual(p.supportsAudio, true);
    const tap = new AudioTap();
    feed(tap, 1, tone(3000));
    const w = tap.wav(1, 0, 3000);
    const out = await p.translate('我们的vida espiritual esta relacionada a每天的读经', 'ZH', 'ES', { context: {}, hints: [], audio: { mimeType: 'audio/wav', data: w.base64, ms: w.ms } });
    assert.strictEqual(out.text, 'Nuestra vida espiritual está relacionada con la lectura diaria de la Biblia');
    assert.strictEqual(out.source, '我们的 vida espiritual está relacionada a 每天的读经');
    const parts = requests[0].body.contents[0].parts;
    assert.strictEqual(parts.length, 2);
    assert.deepStrictEqual(Object.keys(parts[0]), ['inlineData']);
    assert.strictEqual(parts[0].inlineData.mimeType, 'audio/wav');
    assert.strictEqual(inspectWav(parts[0].inlineData).ms, 3000);
    assert.ok(/an audio clip of this segment is attached/.test(parts[1].text));
    // 系统提示词不变（纯中文的讲道完全不受影响）
    assert.ok(!/Mixed-language/.test(requests[0].body.systemInstruction.parts[0].text));
    // 不带声音的请求：还是只有一段文字
    await p.translate('今天我们来看路加福音', 'ZH', 'ES', { context: {}, hints: [] });
    assert.strictEqual(requests[1].body.contents[0].parts.length, 1);
    assert.ok(!/Mixed-language|Latin-letter/.test(requests[1].body.contents[0].parts[0].text));
  } finally {
    server.close();
  }
});

test('Gemini：模型不接受声音（400）→ 自动改成只看文字重试（带上"那串字母是读音"的说明），这次运行不再发声音；只有声音的段翻不了', async () => {
  const warns = [];
  const { server, requests, url } = await fakeServer((req) => {
    const parts = req.body.contents[0].parts;
    if (parts.some((x) => x.inlineData)) return [400, { error: { code: 400, message: 'Audio input modality is not enabled for models/gemini-x', status: 'INVALID_ARGUMENT' } }];
    return [200, geminiReply({ zh: 'x', translation: 'Con todo tu corazón' })];
  });
  try {
    const p = new GeminiProvider({ apiKey: 'k', apiUrl: url, log: { log() {}, warn: (m) => warns.push(m) } });
    const audio = { mimeType: 'audio/wav', data: Buffer.concat([wavHeader(3200, 16000), tone(100)]).toString('base64'), ms: 100 };
    const out = await p.translate('contoto to corazon', 'ZH', 'ES', { context: {}, hints: [], audio });
    assert.strictEqual(out.text, 'Con todo tu corazón');
    assert.strictEqual(requests.length, 2);
    assert.strictEqual(requests[1].body.contents[0].parts.length, 1);
    assert.ok(/Note on the Latin-letter words/.test(requests[1].body.contents[0].parts[0].text));
    assert.strictEqual(p.supportsAudio, false);
    assert.strictEqual(warns.length, 1);
    await p.translate('contoto to corazon', 'ZH', 'ES', { context: {}, hints: [], audio });
    assert.strictEqual(requests.length, 3, '以后直接不带声音');
    await assert.rejects(() => p.translate('', 'ZH', 'ES', { context: {}, hints: [], audio, audioOnly: true }), /不能听声音/);
    assert.strictEqual(requests.length, 3);
  } finally {
    server.close();
  }
});

// ---------- Azure：有人说话但没认出来 ----------

function fakeSdk() {
  const created = [];
  const sdk = {
    PropertyId: {},
    ResultReason: { NoMatch: 0, RecognizedSpeech: 3 },
    NoMatchReason: { 0: 'NotRecognized', 1: 'InitialSilenceTimeout', 2: 'InitialBabbleTimeout', NotRecognized: 0, InitialSilenceTimeout: 1, InitialBabbleTimeout: 2 },
    NoMatchDetails: { fromResult: (r) => ({ reason: r.noMatch }) },
    CancellationReason: { Error: 1, EndOfStream: 2 },
    SpeechConfig: { fromAuthorizationToken: () => ({ setProperty() {} }) },
    SpeechRecognizer: class {
      constructor() { created.push(this); }
      startContinuousRecognitionAsync(ok) { if (ok) ok(); }
      stopContinuousRecognitionAsync(ok) { if (ok) ok(); }
      close() {}
    },
    PhraseListGrammar: { fromRecognizer: () => ({ addPhrases() {}, clear() {} }) },
  };
  return { sdk, created };
}

test('Azure：有人说话、但一个字都没认出来（NoMatch · NotRecognized）→ 告诉外面这段声音在哪里；一直没人说话、只有杂音的不算', async () => {
  const { sdk, created } = fakeSdk();
  const sent = [];
  const unrec = [];
  const engine = new AzureAsrEngine({
    sdk,
    getToken: async () => ({ token: 't', region: 'westeurope' }),
    getAudioConfig: async () => ({}),
    send: (m) => sent.push(m),
    onUnrecognized: (m) => unrec.push(m),
  });
  await engine.start();
  const rec = created[0];
  const ms = (v) => v * 1e4;
  rec.recognized(rec, { result: { text: '', reason: sdk.ResultReason.NoMatch, noMatch: 0, offset: ms(12300), duration: ms(3500) } });
  rec.recognized(rec, { result: { text: '', reason: sdk.ResultReason.NoMatch, noMatch: 1, offset: ms(20000), duration: ms(5000) } });
  rec.recognized(rec, { result: { text: '', reason: sdk.ResultReason.NoMatch, noMatch: 2, offset: ms(30000), duration: ms(5000) } });
  assert.deepStrictEqual(unrec, [{ audioStartMs: 12300, audioEndMs: 15800, why: 'NotRecognized' }]);
  assert.strictEqual(sent.length, 0);
  // 之前有中间结果的话，照旧按中间结果定稿（那段声音会跟着文字走，不用另外报）
  rec.recognizing(rec, { result: { text: '我们的', offset: ms(40000), duration: ms(800) } });
  rec.recognized(rec, { result: { text: '', reason: sdk.ResultReason.NoMatch, noMatch: 0, offset: ms(40000), duration: ms(900) } });
  assert.strictEqual(unrec.length, 1);
  assert.deepStrictEqual(sent.map((m) => [m.text, m.final]), [['我们的', false], ['我们的', true]]);
  assert.strictEqual(sent[0].audioEndMs, 40800);
  await engine.stop();
});

test('识别引擎给的时间和声音对不上时（一大段字只给了零点几秒，或者说的位置声音还没到）：改成"从上一段结束的地方听到现在"', async () => {
  const p = setupPipeline({ mixed: 'always' });
  streamAudio(p.clock, p.tap, 7, 0, 9000);
  await p.clock.runUntil(9100);
  // 正常：按识别引擎给的时间切
  const ok = p.pipeline._clip('我们如果想要属灵生命进步就要每天读经', '', { stream: 7, startMs: 2000, endMs: 5200 });
  assert.ok(Math.abs(ok.startMs - 1700) <= 100 && Math.abs(ok.endMs - 5500) <= 100 && !ok.fallback);
  // ① 十几个字只给了 0.2 秒：不可能，改成听到现在为止（往前大约按字数估）
  const short = p.pipeline._clip('我们如果想要属灵生命进步就要每天读经', '', { stream: 7, startMs: 5000, endMs: 5200 });
  assert.strictEqual(short.fallback, true);
  assert.ok(short.endMs >= 8900, `听到现在为止：${short.endMs}`);
  assert.ok(short.ms >= 3000 && short.ms <= 9000, `长度 ${short.ms}`);
  // ② 说这句话在第 20 秒，可是声音才收到 9 秒（声音确实在来）：时间对不上
  const ahead = p.pipeline._clip('我们如果想要属灵生命进步就要每天读经', '', { stream: 7, startMs: 17000, endMs: 20000 });
  assert.strictEqual(ahead.fallback, true);
  assert.ok(ahead.endMs >= 8900);
  assert.strictEqual(p.pipeline.mixedStats.badTiming, 2);
  // 上一段到 7 秒为止：对不上时从那里接着听，不重复
  p.pipeline.audioCursor = { stream: 7, endMs: 7000 };
  const after = p.pipeline._clip('我们如果想要属灵生命进步就要每天读经', '', { stream: 7, startMs: 17000, endMs: 20000 });
  assert.ok(Math.abs(after.startMs - 6800) <= 100, `从上一段结束的地方：${after.startMs}`);
  p.stop();
});

test('切声音：上一段的结尾（估算的）比这一段的开头还晚时，也从这一段自己的开头前 0.3 秒听起，不会切掉第一个字', async () => {
  const p = setupPipeline({ mixed: 'always' });
  streamAudio(p.clock, p.tap, 7, 0, 9000);
  await p.clock.runUntil(9100);
  p.pipeline.audioCursor = { stream: 7, endMs: 4400 }; // 上一段估算到 4.4 秒
  const clip = p.pipeline._clip('这一段是从四秒开始说的', '', { stream: 7, startMs: 4000, endMs: 6200 });
  assert.ok(Math.abs(clip.startMs - 3700) <= 50, `从 ${clip.startMs} 听起，应该是 3700`);
  assert.ok(Math.abs(clip.endMs - 6500) <= 50);
  p.stop();
});

test('控制端取声音：浏览器一直不让声音处理开始（暂停着）→ 1.5 秒内报失败（控制端改回让 Azure 自己取声音），不会卡住', async () => {
  let closed = false;
  class StuckContext {
    constructor(o) {
      this.sampleRate = o.sampleRate;
      this.state = 'suspended';
    }
    resume() {
      return new Promise(() => {}); // 永远不回
    }
    close() {
      closed = true;
      return Promise.resolve();
    }
  }
  const tap = new PcmTap.PcmTap({ stream: {}, onChunk() {}, AudioContextClass: StuckContext });
  const t0 = Date.now();
  await assert.rejects(() => tap.start(), /没有让声音处理开始/);
  assert.ok(Date.now() - t0 < 2500);
  assert.ok(closed, '用不了的那个也关掉');
});
