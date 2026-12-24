const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { VirtualClock } = require('../lib/clock');
const { Translator } = require('../lib/translator');
const { Pipeline } = require('../lib/pipeline');
const { Glossary } = require('../lib/glossary');

const glossary = Glossary.load({
  glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
  correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
});

/** 一个可以精确控制延迟/失败的假翻译引擎 */
function fakeProvider(clock, name, behave) {
  return {
    name,
    calls: 0,
    translate(text, s, t, options) {
      this.calls++;
      const b = behave(text, this.calls);
      return new Promise((resolve, reject) => {
        if (b.hang) return;
        const id = clock.setTimeout(() => (b.fail ? reject(new Error(`${name} failed`)) : resolve(b.text ?? `${name}:${text}`)), b.ms);
        if (options.signal) options.signal.addEventListener('abort', () => { clock.clearTimeout(id); reject(new Error('aborted')); });
      });
    },
  };
}

test('主引擎超时 → 自动改用备用引擎', async () => {
  const clock = new VirtualClock(0);
  const primary = fakeProvider(clock, 'llm', () => ({ hang: true }));
  const fallback = fakeProvider(clock, 'deepl', () => ({ ms: 300 }));
  const tr = new Translator({ primary, fallback, clock, timeoutMs: 4000, hedgeAfterMs: 0 });
  let result;
  tr.translate('你好').then((r) => { result = r; });
  await clock.runUntil(10000);
  assert.strictEqual(result.provider, 'deepl');
  assert.strictEqual(result.fellBack, true);
  assert.strictEqual(result.latencyMs, 4300);
});

test('主引擎迟迟不回：到时间同时请求备用引擎，谁先回来用谁', async () => {
  const clock = new VirtualClock(0);
  const primary = fakeProvider(clock, 'llm', () => ({ ms: 3500 }));
  const fallback = fakeProvider(clock, 'deepl', () => ({ ms: 300 }));
  const tr = new Translator({ primary, fallback, clock, timeoutMs: 4000, hedgeAfterMs: 2500 });
  let result;
  tr.translate('你好').then((r) => { result = r; });
  await clock.runUntil(10000);
  assert.strictEqual(result.provider, 'deepl');
  assert.strictEqual(result.latencyMs, 2800);
});

test('主引擎正常时只用主引擎', async () => {
  const clock = new VirtualClock(0);
  const primary = fakeProvider(clock, 'llm', () => ({ ms: 800 }));
  const fallback = fakeProvider(clock, 'deepl', () => ({ ms: 300 }));
  const tr = new Translator({ primary, fallback, clock });
  let result;
  tr.translate('你好').then((r) => { result = r; });
  await clock.runUntil(10000);
  assert.strictEqual(result.provider, 'llm');
  assert.strictEqual(fallback.calls, 0);
});

test('两个引擎都失败 → 报错（这一段不上大屏，后面的照常）', async () => {
  const clock = new VirtualClock(0);
  const primary = fakeProvider(clock, 'llm', () => ({ ms: 100, fail: true }));
  const fallback = fakeProvider(clock, 'deepl', () => ({ ms: 100, fail: true }));
  const tr = new Translator({ primary, fallback, clock });
  let error;
  tr.translate('你好').catch((e) => { error = e; });
  await clock.runUntil(10000);
  assert.ok(error && /主引擎/.test(error.message));
});

test('4.12 译文的词全粘在一起（"permisodécirnosquéhaceJesúshoy"）：马上请主引擎再翻一次；还是粘着就用备用引擎；都不行才用粘着的', async () => {
  const GLUED = 'permisodécirnosquéhaceJesúshoy';
  async function run(primaryTexts, { withFallback = true, fallbackFails = false, ms = 600 } = {}) {
    const clock = new VirtualClock(0);
    const primary = fakeProvider(clock, 'llm', (text, n) => ({ ms, text: primaryTexts[Math.min(n, primaryTexts.length) - 1] }));
    const fallback = withFallback ? fakeProvider(clock, 'deepl', () => ({ ms: 300, text: 'Con permiso, ¿qué hace Jesús hoy?', fail: fallbackFails })) : null;
    const tr = new Translator({ primary, fallback, clock });
    let result = null;
    tr.translate('请问一下耶稣今天').then((r) => { result = r; });
    await clock.runUntil(8000);
    return { result, primary: primary.calls, fallback: fallback ? fallback.calls : 0 };
  }
  // 第二次就好了
  let r = await run([GLUED, '¿Qué hace Jesús hoy?']);
  assert.deepStrictEqual([r.result.text, r.result.provider, r.result.latencyMs, r.primary, r.fallback], ['¿Qué hace Jesús hoy?', 'llm', 1200, 2, 0]);
  // 两次都粘着 → 备用引擎
  r = await run([GLUED]);
  assert.deepStrictEqual([r.result.provider, r.result.latencyMs, r.primary, r.fallback], ['deepl', 1500, 2, 1]);
  assert.strictEqual(r.result.fellBack, true);
  // 没有备用引擎、或者备用引擎也出错：总比没有字幕好
  r = await run([GLUED], { withFallback: false });
  assert.deepStrictEqual([r.result.text, r.primary], [GLUED, 2]);
  r = await run([GLUED], { fallbackFails: true });
  assert.deepStrictEqual([r.result.text, r.result.provider, r.primary], [GLUED, 'llm', 2]);
  // 主引擎本来就慢（1.9 秒）：等第二次的时候备用引擎照样按 2 秒的规矩顶上
  r = await run([GLUED, '¿Qué hace Jesús hoy?'], { ms: 1900 });
  assert.deepStrictEqual([r.result.provider, r.result.latencyMs], ['deepl', 2300]);
  // 平常的长词不算
  r = await run(['Fue desproporcionadamente anticonstitucionalmente electroencefalografista.']);
  assert.strictEqual(r.primary, 1);
});

test('4.14 没有备用引擎：主引擎偶尔出错一次，再请它翻一次；额度用完、超时、时间不够的不再试', async () => {
  const run = async (errs, ms = 300) => {
    const clock = new VirtualClock(0);
    let calls = 0;
    const primary = {
      name: 'llm',
      translate: () => new Promise((resolve, reject) => {
        const e = errs[calls++];
        clock.setTimeout(() => (e ? reject(new Error(e)) : resolve('Hola')), ms);
      }),
    };
    const out = { calls: 0 };
    new Translator({ primary, clock }).translate('你好').then((r) => { out.r = r; }, (e) => { out.e = e.message; });
    await clock.runUntil(20000);
    out.calls = calls;
    return out;
  };
  let o = await run(['Gemini 返回了空内容']);
  assert.deepStrictEqual([o.calls, o.r.text, o.r.fellBack, o.r.primaryError, o.r.latencyMs], [2, 'Hola', false, undefined, 600]);
  o = await run(['接口报错 500', '接口报错 500', '接口报错 500']);
  assert.deepStrictEqual([o.calls, o.e], [2, '接口报错 500']);
  o = await run(['Gemini 预付费额度用完了（402）']);
  assert.strictEqual(o.calls, 1);
  o = await run(['请求太频繁（429）']);
  assert.strictEqual(o.calls, 1);
  o = await run(['接口报错 500'], 3500);
  assert.strictEqual(o.calls, 1, '只剩半秒：不再试');
});

test('后提交的段先翻译好，也要等前面的段，按顺序上大屏；失败的段跳过', async () => {
  const clock = new VirtualClock(0);
  // 第 1 段很慢，第 2 段失败，第 3 段很快
  const provider = fakeProvider(clock, 'p', (text) => {
    if (text.startsWith('一')) return { ms: 2500 };
    if (text.startsWith('二')) return { ms: 100, fail: true };
    return { ms: 100 };
  });
  const tr = new Translator({ primary: provider, clock });
  const p = new Pipeline({ clock, glossary, translator: tr, minGapMs: 1400 });
  const shown = [];
  const skipped = [];
  p.on('caption', (c) => shown.push({ t: clock.now(), text: c.es }));
  p.on('caption-skipped', (c) => skipped.push(c.zh));
  p._onCommit({ text: '一段很慢的话', reason: 'final', pieces: [], lookahead: '' });
  p._onCommit({ text: '二段会失败的话', reason: 'final', pieces: [], lookahead: '' });
  p._onCommit({ text: '三段很快的话', reason: 'final', pieces: [], lookahead: '' });
  await clock.runUntil(10000);
  assert.deepStrictEqual(shown.map((s) => s.text), ['p:一段很慢的话', 'p:三段很快的话']);
  assert.deepStrictEqual(skipped, ['二段会失败的话']);
  assert.ok(shown[1].t - shown[0].t >= 1400, '两条字幕之间至少间隔 1.4 秒，保证来得及读');
});

test('提交的中文会先纠错，翻译时带上前文和术语提示', async () => {
  const clock = new VirtualClock(0);
  const seen = [];
  const provider = {
    name: 'spy',
    translate(text, s, t, options) {
      seen.push({ text, options });
      return Promise.resolve('ok');
    },
  };
  const p = new Pipeline({ clock, glossary, translator: new Translator({ primary: provider, clock }) });
  p._onCommit({ text: '我们来看以赛雅书', reason: 'final', pieces: [], lookahead: '' });
  p._onCommit({ text: '给他起名叫一马内力', reason: 'final', pieces: [], lookahead: '意思是神与我们同在' });
  await clock.runUntil(5000);
  assert.strictEqual(seen[1].text, '给他起名叫以马内利');
  assert.deepStrictEqual(seen[1].options.context.previous.map((x) => x.zh), ['我们来看以赛亚书']);
  assert.strictEqual(seen[1].options.context.following, '意思是神与我们同在');
  assert.ok(seen[1].options.hints.some((h) => h.zh === '以马内利' && h.es === 'Emanuel'));
});

test('提前翻译：预判的那一段真正切下来时，直接用已经翻好的译文，字幕更早出来', async () => {
  async function run(speculate) {
    const clock = new VirtualClock(0);
    const primary = fakeProvider(clock, 'llm', (text) => ({ ms: 1000, text: `es:${text}` }));
    const translator = new Translator({ primary, clock });
    const p = new Pipeline({ clock, glossary, translator, speculate, segmenterConfig: { stableMs: 600, tailGuard: 1 } });
    const captions = [];
    p.on('caption', (c) => captions.push({ zh: c.zhRaw, es: c.es, at: clock.now() }));
    // 讲员一口气说下去（不出 final），每 250 毫秒多识别出一两个字
    const full = '弟兄姊妹我们今天要来看以弗所书第五章所以我们要像光明的子女那样行事为人';
    let t = 0;
    for (let n = 2; n <= full.length; n += 2) {
      const text = full.slice(0, n);
      clock.setTimeout(() => p.handleAsr({ sessionId: 's', utteranceId: 1, text, final: false }), t);
      t += 250;
    }
    const tick = clock.setInterval(() => p.tick(), 150);
    await clock.runUntil(t + 1500);
    clock.clearInterval(tick);
    p.handleAsr({ sessionId: 's', utteranceId: 1, text: full, final: true });
    await clock.runUntil(clock.now() + 5000);
    return { captions, calls: primary.calls, stats: p.specStats };
  }
  const normal = await run(false);
  const fast = await run(true);
  // 字幕内容、顺序完全一样
  assert.deepStrictEqual(fast.captions.map((c) => [c.zh, c.es]), normal.captions.map((c) => [c.zh, c.es]));
  assert.ok(normal.captions.length >= 2);
  // 提前切下来的那几段用上了预判的译文，出现得更早
  assert.ok(fast.stats.hits >= 1, `预判命中 ${fast.stats.hits} 次`);
  assert.ok(fast.captions[0].at < normal.captions[0].at, `第一条字幕：提前翻译 ${fast.captions[0].at}ms，原来 ${normal.captions[0].at}ms`);
  // 多花的翻译次数有限
  assert.ok(fast.calls <= normal.calls + fast.stats.calls - fast.stats.hits);
});

test('讲员停顿就先翻整句：定稿还没来译文就在路上了，"一句话说完"的字幕更早出来，内容不变', async () => {
  async function run(pausePreviewMs) {
    const clock = new VirtualClock(0);
    const primary = fakeProvider(clock, 'llm', (text) => ({ ms: 1000, text: `es:${text}` }));
    const translator = new Translator({ primary, clock });
    const p = new Pipeline({ clock, glossary, translator, speculate: true, segmenterConfig: { stableMs: 400, tailGuard: 1, pausePreviewMs } });
    const captions = [];
    p.on('caption', (c) => captions.push({ zh: c.zhRaw, es: c.es, at: clock.now() }));
    const tick = clock.setInterval(() => p.tick(), 150);
    // 三句话，每句说完停一下；识别引擎在最后一个字之后 0.6 秒才给定稿（和 Azure 实测差不多）
    const lines = ['我们今天要来看以弗所书', '保罗告诉我们要脱去旧人', '并且要穿上新人'];
    let t = 0;
    lines.forEach((line, i) => {
      for (let k = 1; k <= line.length; k++) {
        const text = line.slice(0, k);
        clock.setTimeout(() => p.handleAsr({ sessionId: 's', utteranceId: i + 1, text, final: false }), t);
        t += 220;
      }
      clock.setTimeout(() => p.handleAsr({ sessionId: 's', utteranceId: i + 1, text: `${line}。`, final: true }), t + 600);
      t += 1500;
    });
    await clock.runUntil(t + 5000);
    clock.clearInterval(tick);
    return { captions, calls: primary.calls };
  }
  const before = await run(0);
  const after = await run(300);
  assert.deepStrictEqual(after.captions.map((c) => [c.zh, c.es]), before.captions.map((c) => [c.zh, c.es]));
  assert.strictEqual(after.captions.length, 3);
  for (let i = 0; i < 3; i++) {
    assert.ok(after.captions[i].at <= before.captions[i].at - 300, `第 ${i + 1} 条：停顿就翻 ${after.captions[i].at}ms，原来 ${before.captions[i].at}ms`);
  }
});

test('提前翻译失败（比如偶尔的 429）：真正切下来时重新翻译，这一段不会丢', async () => {
  const clock = new VirtualClock(0);
  const primary = fakeProvider(clock, 'llm', (text, n) => (n === 1 ? { ms: 200, fail: true } : { ms: 300, text: `es:${text}` }));
  const p = new Pipeline({ clock, glossary, translator: new Translator({ primary, clock }), speculate: true, segmenterConfig: { stableMs: 600, tailGuard: 1 } });
  const captions = [];
  const skipped = [];
  p.on('caption', (c) => captions.push(c.zhRaw));
  p.on('caption-skipped', (c) => skipped.push(c.zhRaw));
  const full = '弟兄姊妹我们今天要来看以弗所书第五章所以我们要像光明的子女那样行事为人';
  let t = 0;
  for (let n = 2; n <= full.length; n += 2) {
    const text = full.slice(0, n);
    clock.setTimeout(() => p.handleAsr({ sessionId: 's', utteranceId: 1, text, final: false }), t);
    t += 250;
  }
  const tick = clock.setInterval(() => p.tick(), 150);
  await clock.runUntil(t + 1500);
  clock.clearInterval(tick);
  p.handleAsr({ sessionId: 's', utteranceId: 1, text: full, final: true });
  await clock.runUntil(clock.now() + 5000);
  assert.ok(p.specStats.hits >= 1);
  assert.deepStrictEqual(skipped, []);
  assert.deepStrictEqual(captions, ['弟兄姊妹我们今天要来看以弗所书第五章', '所以我们要像光明的子女那样行事为人']);
});

test('主引擎额度用完（402）：这一段马上改用备用引擎，接下来两分钟直接用备用引擎，之后再试主引擎', async () => {
  const clock = new VirtualClock(0);
  let primaryOk = false;
  const primary = fakeProvider(clock, 'gemini', () => (primaryOk ? { ms: 300 } : { ms: 100, fail: true }));
  primary.translate = ((orig) => function (text, s, t, options) {
    this.calls++;
    return new Promise((resolve, reject) => {
      clock.setTimeout(() => (primaryOk ? resolve(`gemini:${text}`) : reject(new Error('Gemini 预付费额度用完了（402）：充值'))), 100);
    });
  })(primary.translate);
  const fallback = fakeProvider(clock, 'deepl', () => ({ ms: 200 }));
  const translator = new Translator({ primary, fallback, clock, fatalPauseMs: 120000 });
  const run = async (text) => {
    const p = translator.translate(text, {});
    await clock.runUntil(clock.now() + 3000);
    return p;
  };
  let r = await run('一');
  assert.strictEqual(r.provider, 'deepl');
  assert.match(r.primaryError, /402/);
  assert.strictEqual(primary.calls, 1);
  r = await run('二');
  assert.strictEqual(r.provider, 'deepl');
  assert.ok(r.fellBack);
  assert.strictEqual(primary.calls, 1, '两分钟内不再先试主引擎');
  assert.ok(r.latencyMs <= 250, `直接用备用引擎，不用先等主引擎报错（${r.latencyMs}ms）`);
  await clock.runUntil(clock.now() + 120000);
  primaryOk = true;
  r = await run('三');
  assert.strictEqual(r.provider, 'gemini');
  assert.strictEqual(primary.calls, 2);
});

test('主引擎暂停期间备用引擎也出错：再试一次主引擎（可能已经充了值），还不行才算翻译失败', async () => {
  const clock = new VirtualClock(0);
  let primaryOk = false;
  let fallbackOk = true;
  const primary = { name: 'gemini', calls: 0, translate(text) {
    this.calls++;
    return new Promise((resolve, reject) => clock.setTimeout(() => (primaryOk ? resolve(`gemini:${text}`) : reject(new Error('Gemini 预付费额度用完了（402）：充值'))), 100));
  } };
  const fallback = { name: 'deepl', calls: 0, translate(text) {
    this.calls++;
    return new Promise((resolve, reject) => clock.setTimeout(() => (fallbackOk ? resolve(`deepl:${text}`) : reject(new Error('DeepL 接口报错 429: 请求太频繁'))), 150));
  } };
  const translator = new Translator({ primary, fallback, clock, fatalPauseMs: 120000 });
  const run = async (text) => {
    const p = translator.translate(text, {}).then((r) => r, (e) => ({ error: e.message }));
    await clock.runUntil(clock.now() + 6000);
    return p;
  };
  assert.strictEqual((await run('一')).provider, 'deepl'); // 402 → 改用 DeepL，主引擎暂停两分钟
  fallbackOk = false;
  const r2 = await run('二'); // 暂停中、DeepL 也 429：再试主引擎，还是 402 → 失败
  assert.match(r2.error, /402.*429/);
  assert.strictEqual(primary.calls, 2);
  primaryOk = true; // 充值了
  const r3 = await run('三');
  assert.strictEqual(r3.provider, 'gemini');
  assert.strictEqual(r3.fellBack, false);
  fallbackOk = true;
  assert.strictEqual((await run('四')).provider, 'gemini', '主引擎恢复以后不再暂停');
});

test('主引擎暂停期间备用引擎超时（网络卡住）：不再试主引擎，这一段总共不超过 4 秒', async () => {
  const clock = new VirtualClock(0);
  const primary = { name: 'gemini', calls: 0, translate() {
    this.calls++;
    return new Promise((resolve, reject) => clock.setTimeout(() => reject(new Error('Gemini 预付费额度用完了（402）：充值')), 100));
  } };
  const fallback = { name: 'deepl', translate: () => new Promise(() => {}) }; // 一直不回
  const translator = new Translator({ primary, fallback, clock, timeoutMs: 4000, fallbackTimeoutMs: 3000, fatalPauseMs: 120000 });
  const settle = async (text) => {
    let out = null;
    const at = clock.now();
    translator.translate(text, {}).then((r) => (out = { r, ms: clock.now() - at }), (e) => (out = { e, ms: clock.now() - at }));
    await clock.runUntil(clock.now() + 12000);
    return out;
  };
  await settle('一'); // 402 → 主引擎暂停
  assert.strictEqual(primary.calls, 1);
  const r = await settle('二');
  assert.ok(r.e, '翻译失败');
  assert.ok(r.ms <= 4000, `总共 ${r.ms}ms`);
  assert.strictEqual(primary.calls, 1, '备用引擎是超时：不再试主引擎');
});

test('主引擎请求太频繁（429）：接下来 20 秒直接用备用引擎，之后再试主引擎', async () => {
  const clock = new VirtualClock(0);
  let limited = true;
  const primary = { name: 'gemini', calls: 0, translate() {
    this.calls++;
    return new Promise((resolve, reject) => clock.setTimeout(() => (limited ? reject(new Error('Gemini 请求太频繁或额度用完（429）（每分钟最多 15 次）')) : resolve('gemini:ok')), 100));
  } };
  const fallback = fakeProvider(clock, 'deepl', () => ({ ms: 200 }));
  const translator = new Translator({ primary, fallback, clock, rateLimitPauseMs: 20000 });
  const run = async (text) => {
    const p = translator.translate(text, {});
    await clock.runUntil(clock.now() + 3000);
    return p;
  };
  assert.strictEqual((await run('一')).provider, 'deepl');
  assert.strictEqual((await run('二')).provider, 'deepl');
  assert.strictEqual(primary.calls, 1, '20 秒内不再先试主引擎');
  await clock.runUntil(clock.now() + 20000);
  limited = false;
  assert.strictEqual((await run('三')).provider, 'gemini');
});

test('4.8 马上翻：讲员一口气说下去、意群之间稍微停一下时，字幕更早出来，切出来的段一样', async () => {
  async function run(eagerPreview) {
    const clock = new VirtualClock(0);
    const primary = fakeProvider(clock, 'llm', (text) => ({ ms: 1000, text: `es:${text.replace(/[，。,.]$/, '')}` }));
    const translator = new Translator({ primary, clock });
    const p = new Pipeline({
      clock, glossary, translator, speculate: true,
      segmenterConfig: { stableMs: 300, tailGuard: 0, markRightContext: 2, rampStart: 75, rampPerChar: 5.5, pausePreviewMs: 300, previewBonus: 15, eagerPreview },
    });
    const captions = [];
    p.on('caption', (c) => captions.push({ zh: c.zhRaw, es: c.es, at: clock.now() }));
    const tick = clock.setInterval(() => p.tick(), 150);
    // 一句话不出定稿：三个意群，中间各停 0.6 秒
    const parts = ['弟兄姊妹我们今天要来看以弗所书', '所以我们要脱去旧人', '但是要穿上新人'];
    let text = '';
    let t = 0;
    for (const part of parts) {
      for (const ch of part) {
        text += ch;
        const snap = text;
        clock.setTimeout(() => p.handleAsr({ sessionId: 's', utteranceId: 1, text: snap, final: false }), t);
        t += 200;
      }
      t += 600;
    }
    clock.setTimeout(() => p.handleAsr({ sessionId: 's', utteranceId: 1, text: `${text}。`, final: true }), t);
    await clock.runUntil(t + 5000);
    clock.clearInterval(tick);
    return { captions, calls: primary.calls };
  }
  const before = await run(false);
  const after = await run(true);
  assert.deepStrictEqual(after.captions.map((c) => [c.zh, c.es]), before.captions.map((c) => [c.zh, c.es]));
  assert.ok(after.captions.length >= 2, JSON.stringify(after.captions));
  for (let i = 0; i < after.captions.length; i++) {
    assert.ok(after.captions[i].at <= before.captions[i].at, `第 ${i + 1} 条：${after.captions[i].at} / ${before.captions[i].at}`);
  }
  assert.ok(after.captions[0].at <= before.captions[0].at - 300, `第一条：马上翻 ${after.captions[0].at}ms，原来 ${before.captions[0].at}ms`);
});

test('同时在提前翻译的猜测太多时，丢掉最早的那个、新的照样开始翻（不再拒绝新的）', async () => {
  const clock = new VirtualClock(0);
  const primary = fakeProvider(clock, 'llm', (text) => ({ ms: 5000, text: `es:${text}` }));
  const translator = new Translator({ primary, clock, timeoutMs: 8000 });
  const p = new Pipeline({ clock, glossary, translator, speculate: true });
  p.specMax = 3;
  for (const t of ['第一段话', '第一段话第二', '第一段话第二段', '第一段话第二段话']) p._onPreview({ text: t, textPunct: t, lookahead: '' });
  assert.strictEqual(p.spec.size, 3);
  assert.ok(p.spec.has('第一段话第二段话'), '最新的在');
  assert.ok(!p.spec.has('第一段话'), '最早的被丢掉');
});

test('4.8 预判时还不知道后面的话：真正切下来时后面的话让读经纠错改得不一样了 → 不用预判的译文，按改好的重新翻译', async () => {
  const clock = new VirtualClock(0);
  const primary = fakeProvider(clock, 'llm', (text) => ({ ms: 500, text: `es:${text}` }));
  const translator = new Translator({ primary, clock });
  const p = new Pipeline({
    clock, glossary, translator, speculate: true,
    sermonInfo: `经文：以赛亚书 1:19-20
19 你们若甘心听从，必吃地上的美物；
20 若不听从，反倒悖逆，必被刀剑吞灭。这是耶和华亲口说的。`,
  });
  const captions = [];
  p.on('caption', (c) => captions.push(c));
  p.passage.observe('若是不听从，反倒悖逆，');
  p._onPreview({ text: '必被刀剑吞没', textPunct: '必被刀剑吞没', lookahead: '' }); // "马上翻"：那时后面还没有字
  await clock.runUntil(600);
  p._onCommit({ text: '必被刀剑吞没', textPunct: '必被刀剑吞没。', reason: 'soft', pieces: [], lookahead: '这是耶和华亲口' });
  await clock.runUntil(2000);
  assert.strictEqual(captions.length, 1);
  assert.ok(captions[0].zh.includes('吞灭'), captions[0].zh);
  assert.ok(captions[0].es.includes('吞灭'), `按改好的中文翻译：${captions[0].es}`);
  assert.strictEqual(p.specStats.hits, 0);
});

test('4.11.1 控制端断线重连后补发的整句（识别结果晚到了好几秒）：切出来的字幕标上晚了多久，正常的不标', async () => {
  const clock = new VirtualClock(0);
  const provider = fakeProvider(clock, 'p', () => ({ ms: 200 }));
  const p = new Pipeline({ clock, glossary, translator: new Translator({ primary: provider, clock }) });
  const shown = [];
  p.on('caption', (c) => shown.push({ zh: c.zhRaw, lag: c.asrLagMs }));
  // 断线期间攒着的两句（晚了 9 秒、6 秒），重连后一起到；接着是正常的一句
  p.handleAsr({ sessionId: 's', utteranceId: 1, text: '我们今天要一起来看神的话语。', final: true, lagMs: 9000 });
  p.handleAsr({ sessionId: 's', utteranceId: 2, text: '耶稣基督是和平的君王。', final: true, lagMs: 6000 });
  await clock.runUntil(3000);
  p.handleAsr({ sessionId: 's', utteranceId: 3, text: '祂来到这个世界上不是为了审判我们。', final: true, lagMs: 3 });
  await clock.runUntil(12000);
  assert.ok(shown.length >= 3, JSON.stringify(shown));
  assert.strictEqual(shown[0].lag, 9000);
  assert.strictEqual(shown[1].lag, 6000);
  assert.strictEqual(shown[shown.length - 1].lag, undefined, '正常到的（只晚几毫秒）不标');
});
