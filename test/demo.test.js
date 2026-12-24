/** 示范讲道（npm run demo、npm run rehearsal 用的）：讲稿写全了；识别认错的人名、书卷名，选了经文以后全部改对 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { LINES, PASSAGE, azureRows } = require('../sim/demoSermon');
const { glossaryFiles, spanishBible } = require('../lib/spanishBible');
const { Glossary } = require('../lib/glossary');
const { loadBible } = require('../lib/bible');
const { loadConfig, definedOnly } = require('../lib/config');
const { VirtualClock } = require('../lib/clock');
const { Translator } = require('../lib/translator');
const { Pipeline } = require('../lib/pipeline');

const DATA = path.join(__dirname, '..', 'data');

test('示范讲道：每一句都有中文和参考译文；变成的识别记录和真的 Azure 一样（时间往前走、一句话最后有带标点的定稿）', () => {
  for (const l of LINES) assert.ok(l.zh && l.es, JSON.stringify(l));
  const rows = azureRows();
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].t >= rows[i - 1].t && rows[i].utteranceId >= rows[i - 1].utteranceId);
  const finals = rows.filter((r) => r.final);
  assert.strictEqual(finals.map((r) => r.text).join(''), LINES.map((l) => l.asr || l.zh).join(''));
  assert.ok(finals.every((r) => r.words.length && r.text.length < 120));
  assert.deepStrictEqual(azureRows(), rows, '每次都一样');
});

test('示范讲道走一遍断句和纠错：士师记、米甸、基甸、巴力全部改对，一个字不丢', async () => {
  const bible = loadBible({ dataDir: DATA, sync: true, log: { log() {}, warn() {} } });
  const clock = new VirtualClock(0);
  const cfg = loadConfig({});
  const primary = { name: 'llm', translate: (t) => new Promise((r) => clock.setTimeout(() => r(`es:${t}`), 800)) };
  const p = new Pipeline({ clock, glossary: Glossary.load(glossaryFiles(DATA, spanishBible({}))), translator: new Translator({ primary, clock }), bible, passage: PASSAGE, speculate: true, segmenterConfig: definedOnly(cfg.segmenter) });
  p.setAsrEngine('azure', cfg.segmenterProfiles);
  const tick = clock.setInterval(() => p.tick(), 100);
  const caps = [];
  p.on('caption', (c) => caps.push(c));
  const rows = azureRows();
  for (const r of rows) {
    await clock.runUntil(r.t - rows[0].t);
    p.handleAsr({ sessionId: 's', utteranceId: r.utteranceId, text: r.text, final: r.final });
  }
  await clock.runUntil(clock.now() + 6000);
  clock.clearInterval(tick);
  const cjk = (t) => t.replace(/[^㐀-鿿]/g, '');
  const got = cjk(caps.map((c) => c.zh).join(''));
  assert.ok(!/米店|机电|几点|鸡店|巴黎|事实记|四世纪|史诗|亚门/.test(got), (/.{6}(米店|机电|几点|鸡店|巴黎|事实记|四世纪|史诗|亚门).{6}/.exec(got) || [''])[0]);
  assert.strictEqual(got, cjk(LINES.map((l) => l.zh).join('')));
  assert.ok(caps.length > 60, `${caps.length} 条字幕`);
});
