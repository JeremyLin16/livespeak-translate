/**
 * 大屏字幕节奏（public/display-timing.js）和模拟模型（sim/displayModel.js）的测试：
 * 逐词出现不会越拖越晚、一行字停留够久才滚出去、积压太多时先追上、讲员停下来以后淡出。
 * （页面本身的效果用 node sim/e2e.js 在真的浏览器里测）
 */
const test = require('node:test');
const assert = require('node:assert');
const { wordDelayMs, lineDwellMs, holdBudgetMs, idleDelayMs, splitWords, TIMING } = require('../public/display-timing');
const { simulateRollUp } = require('../sim/displayModel');

const words = (n, len = 6) => Array.from({ length: n }, (_, i) => 'x'.repeat(len - (i % 3))).join(' ');

test('逐词出现：积压越多越快、已经晚了的越快，最慢也不会超过上限', () => {
  const calm = wordDelayMs(6, 0);
  const busy = wordDelayMs(6, 200);
  assert.ok(busy < calm / 2.5, `${busy} < ${calm}/2.5`);
  assert.ok(wordDelayMs(200, 0) <= TIMING.maxWordMs);
  assert.ok(wordDelayMs(1, 100000) >= TIMING.minWordMs);
  assert.ok(wordDelayMs(6, 0, 2) < calm, 'speed=2 更快');
  assert.strictEqual(wordDelayMs(6, 0, 1, 300), calm, '晚得不多：照常');
  assert.ok(wordDelayMs(6, 0, 1, 1200) < calm / 2.5, '已经晚了 1.2 秒：快很多');
});

test('为了让上一行读完而等：从上次全部显示完算起，加起来最多 1.2 秒', () => {
  assert.strictEqual(holdBudgetMs(0), TIMING.maxHoldMs);
  assert.strictEqual(holdBudgetMs(500), TIMING.maxHoldMs - 500);
  assert.strictEqual(holdBudgetMs(5000), 0);
});

test('一行字的停留时间：按长度算，有上下限；积压多了缩短，积压太多就不等', () => {
  assert.strictEqual(lineDwellMs(60, 0), 4000);
  assert.strictEqual(lineDwellMs(5, 0), TIMING.dwellMinMs);
  assert.strictEqual(lineDwellMs(200, 0), TIMING.dwellMaxMs);
  assert.ok(lineDwellMs(60, 200) < lineDwellMs(60, 50));
  assert.strictEqual(lineDwellMs(60, TIMING.relaxTo), 0);
});

test('讲员停下来以后多久淡出：至少 12 秒，长字幕更久', () => {
  assert.strictEqual(idleDelayMs('corto'), TIMING.idleMinMs);
  assert.ok(idleDelayMs('x'.repeat(300)) > TIMING.idleMinMs);
  assert.deepStrictEqual(splitWords('  hola   mundo \n adiós '), ['hola', 'mundo', 'adiós']);
});

test('模拟：正常语速下第一个词马上出现，整段一秒左右出齐，每行都来得及读', () => {
  const caps = [];
  for (let i = 0; i < 40; i++) caps.push({ shownAt: i * 3500, es: words(8) }); // 每 3.5 秒一段、约 50 个字母
  simulateRollUp(caps, { lines: 3, charsPerLine: 60 });
  for (const c of caps) {
    assert.strictEqual(c.revealStartAt, c.shownAt, '第一个词不用等');
    assert.ok(c.revealEndAt - c.shownAt < 1600, `整段出齐用了 ${c.revealEndAt - c.shownAt} ms`);
    assert.strictEqual(c.readable, true);
  }
});

test('模拟：窗口只有 2 行、连着来几段长字幕时：最上面一行稍微多停一下，但加起来最多等 1.2 秒（4.8）', () => {
  const ARRIVE = [0, 1200, 2400]; // 服务器发字幕最密的时候大约 1.2 秒一段
  const caps = ARRIVE.map((t) => ({ shownAt: t, es: words(18, 7) })); // 每段约 125 个字母
  simulateRollUp(caps, { lines: 2, charsPerLine: 45 });
  assert.ok(caps[2].revealEndAt - caps[2].shownAt < 3500, `最后一段 ${caps[2].revealEndAt - caps[2].shownAt} ms 才出齐`);
  // 和"完全不等"相比，最上面一行确实多停了一会儿
  const keep = TIMING.dwellMinMs;
  TIMING.dwellMinMs = 0;
  const maxKeep = TIMING.dwellMaxMs;
  TIMING.dwellMaxMs = 0;
  const fast = ARRIVE.map((t) => ({ shownAt: t, es: words(18, 7) }));
  simulateRollUp(fast, { lines: 2, charsPerLine: 45 });
  TIMING.dwellMinMs = keep;
  TIMING.dwellMaxMs = maxKeep;
  assert.ok(caps[0].visibleMs > fast[0].visibleMs, `${caps[0].visibleMs} > ${fast[0].visibleMs}`);
});

test('模拟：讲员一口气讲很久（只有 1 行的长条、字幕一段接一段）：大屏不会越落越远，讲员停下来时也不会一下子涌出一大堆（4.8）', () => {
  const caps = [];
  for (let i = 0; i < 40; i++) caps.push({ shownAt: i * 2200, es: words(9, 7) }); // 每 2.2 秒一段、约 60 个字母，连续 90 秒
  simulateRollUp(caps, { lines: 1, charsPerLine: 80 });
  const lag = caps.map((c) => c.revealEndAt - c.shownAt);
  assert.ok(Math.max(...lag) < 2200, `最晚的一段 ${Math.max(...lag)} ms 才出齐`);
  // 4.7 以前：要等每一行"读完"才换行，越落越远（这里会晚好几秒）
  const keep = TIMING.maxHoldMs;
  TIMING.maxHoldMs = 1e9;
  const old = caps.map((c) => ({ shownAt: c.shownAt, es: c.es }));
  simulateRollUp(old, { lines: 1, charsPerLine: 80 });
  TIMING.maxHoldMs = keep;
  assert.ok(Math.max(...old.map((c) => c.revealEndAt - c.shownAt)) > 4000);
});

test('模拟：积压非常多时不再等，很快追上', () => {
  const caps = [];
  for (let i = 0; i < 30; i++) caps.push({ shownAt: i * 100, es: words(10, 8) }); // 3 秒内来了 30 段
  simulateRollUp(caps, { lines: 3, charsPerLine: 60 });
  const last = caps[caps.length - 1];
  assert.ok(last.revealEndAt - last.shownAt < 20000, `最后一段晚了 ${last.revealEndAt - last.shownAt} ms`);
});

test('模拟：讲员停下来太久，字幕淡出，下一段从新的一屏开始', () => {
  const caps = [
    { shownAt: 0, es: 'Primera frase antes de la oración.' },
    { shownAt: 60000, es: 'Después de orar seguimos con el sermón.' },
  ];
  simulateRollUp(caps, { lines: 3, charsPerLine: 60 });
  assert.strictEqual(caps[0].hiddenAt, caps[0].revealEndAt + idleDelayMs(caps[0].es));
  assert.strictEqual(caps[1].revealStartAt, 60000);
  assert.strictEqual(caps[1].readable, true);
});

// ---------------- 4.11.1：网络卡了一阵、几条一起到 ----------------
const { createServerClock, staleCount } = require('../public/display-timing');

test('4.11.1 大屏估计服务器的钟：两台电脑的钟差多少都没关系，到得最快的那条当作"一发出就到了"', () => {
  const clock = createServerClock();
  assert.strictEqual(clock.now(1000), null, '还没收到过：不知道');
  assert.strictEqual(clock.lateness(5000, 1000), null);
  const offset = 7_000_000; // 服务器的钟比大屏的 performance.now() 大这么多
  // 消息路上分别走了 40、900、15、300 毫秒
  for (const [local, delay] of [[1000, 40], [4000, 900], [7000, 15], [10000, 300]]) clock.note(local + offset - delay, local);
  assert.strictEqual(clock.now(10000), 10000 + offset - 15, '按最快那条（15 毫秒）算');
  // 一条 t = 服务器 9000 时发出的字幕，大屏在本机 10000 时问：晚了多久
  assert.strictEqual(clock.lateness(9000 + offset, 10000), 1000 - 15);
  assert.strictEqual(clock.lateness(20000 + offset, 10000), 0, '不会是负数');
});

test('4.11.1 服务器的钟：只看最近两分钟（服务器对时以后跟得上），但断线很久刚连上时还留着断线以前那几条', () => {
  const clock = createServerClock({ windowMs: 120000, minKeep: 8 });
  for (let i = 0; i < 20; i++) clock.note(i * 3000 + 5000, i * 3000); // 偏差 5000
  // 服务器往回对时了 2 秒（偏差变成 3000）：两分钟以后旧的都过期
  for (let i = 20; i < 80; i++) clock.note(i * 3000 + 3000, i * 3000);
  assert.strictEqual(clock.now(240000) - 240000, 3000, '旧的偏差已经不算了');
  // 断线 5 分钟，刚连上第一条（路上走了 6 秒）：断线以前那几条还在，不会被这一条带偏
  const t = 79 * 3000 + 300000;
  clock.note(t + 3000 - 6000, t);
  assert.strictEqual(clock.now(t) - t, 3000);
  assert.ok(clock.size <= 64);
});

test('4.11.1 几条一起到：晚了 5 秒以上、后面还有更新的，直接整块显示；最新的一条照常逐词出', () => {
  assert.strictEqual(staleCount([]), 0);
  assert.strictEqual(staleCount([9000]), 0, '只有一条（最新的）：照常逐词出');
  assert.strictEqual(staleCount([9000, 6000, 2000]), 2, '前两条已经晚了很久');
  assert.strictEqual(staleCount([9000, 4000, 1000]), 1, '第二条只晚 4 秒：从它开始照常出');
  assert.strictEqual(staleCount([3000, 2000]), 0, '网络正常时的小抖动：照常');
  assert.strictEqual(staleCount([60000, 40000, 25000]), 3, '断线很久以后补上的：最新的那条也晚了 20 秒以上，全部直接显示');
  assert.strictEqual(staleCount([null, 9000, 1000]), 0, '不知道晚了多久的（旧版服务器）：照旧');
  assert.strictEqual(staleCount([9000, null, 1000]), 1);
});

test('4.14 经文出处不拆到两行：书卷名和章节当作一个词，中间是不换行的空格', () => {
  const { splitWords } = require('../public/display-timing');
  const show = (t) => splitWords(t).map((w) => w.replace(/\u00a0/g, '_'));
  assert.deepStrictEqual(show('Leemos Jueces 6:11-16, y luego'), ['Leemos', 'Jueces_6:11-16,', 'y', 'luego']);
  assert.deepStrictEqual(show('como en 1 Corintios 13.'), ['como', 'en', '1_Corintios_13.']);
  assert.deepStrictEqual(show('(1 Juan 4:8)'), ['(1_Juan_4:8)']);
  assert.deepStrictEqual(show('en el capítulo 6, versículos 4-7'), ['en', 'el', 'capítulo_6,', 'versículos_4-7']);
  // 平常的数字照旧
  assert.deepStrictEqual(show('Tenía 300 hombres y 12 tribus'), ['Tenía', '300', 'hombres', 'y', '12', 'tribus'].map((w, i, a) => w));
  assert.deepStrictEqual(show('Es el 1 de enero'), ['Es', 'el', '1', 'de', 'enero']);
  assert.deepStrictEqual(show('  hola   a todos '), ['hola', 'a', 'todos']);
});
