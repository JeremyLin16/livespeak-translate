const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BibleIndex, BibleMatcher, loadBible } = require('../lib/bible');
const { VirtualClock } = require('../lib/clock');
const { Translator } = require('../lib/translator');
const { Pipeline } = require('../lib/pipeline');
const { Glossary } = require('../lib/glossary');
const { buildUserMessage, buildSystemPrompt } = require('../translationProviders/prompt');
const { spanishBible } = require('../lib/spanishBible');

// 测试用的一小本"圣经"（和合本原文，几卷书里各取几节）
const MINI = `#book\t23\t以赛亚书\tIsaías
#book\t43\t约翰福音\tJuan
#book\t49\t以弗所书\tEfesios
#book\t11\t列王纪上\t1 Reyes
#book\t10\t撒母耳记下\t2 Samuel
#book\t42\t路加福音\tLucas
10\t19\t25\t他来到耶路撒冷迎接王的时候，王问他说：米非波设，你为什么没有与我同去呢？
42\t5\t36\t耶稣又设一个比喻，对他们说：没有人把新衣服撕下一块来补在旧衣服上；若是这样，就把新的撕破了，并且所撕下来的那块新的和旧的也不相称。
49\t4\t17\t所以我说，且在主里确实的说，你们行事不要再像外邦人存虚妄的心行事。
11\t14\t11\t凡属耶罗波安的人，死在城中的必被狗吃，死在田野的必被空中的鸟吃。这是耶和华说的。
11\t14\t12\t所以你起身回家去吧！你的脚一进城，你儿子就必死了。
23\t1\t11\t耶和华说：你们所献的许多祭物于我何益呢？公绵羊的燔祭和肥畜的脂油，我已经够了；公牛的血，羊羔的血，公山羊的血，我都不喜悦。
23\t1\t12\t你们来朝见我，谁向你们讨这些，使你们践踏我的院宇呢？
23\t1\t13\t你们不要再献虚浮的供物。香品是我所憎恶的；月朔和安息日，并宣召的大会，也是我所憎恶的；作罪孽，又守严肃会，我也不能容忍。
23\t1\t14\t你们的月朔和节期，我心里恨恶，我都以为麻烦；我担当，便不耐烦。
23\t1\t18\t耶和华说：你们来，我们彼此辩论。你们的罪虽像朱红，必变成雪白；虽红如丹颜，必白如羊毛。
23\t1\t19\t你们若甘心听从，必吃地上的美物，
23\t1\t20\t若不听从，反倒悖逆，必被刀剑吞灭。这是耶和华亲口说的。
43\t3\t16\t神爱世人，甚至将他的独生子赐给他们，叫一切信他的，不致灭亡，反得永生。
49\t5\t6\t不要被人虚浮的话欺哄；因这些事，神的忿怒必临到那悖逆之子。
49\t5\t7\t所以，你们不要与他们同伙。
`;

function miniBible() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bible-'));
  fs.writeFileSync(path.join(dir, 'bible-cuv.txt'), MINI);
  return new BibleIndex({ file: path.join(dir, 'bible-cuv.txt'), cacheFile: path.join(dir, '.cache', 'syl.bin'), log: { log() {}, warn() {} } }).loadSync();
}

test('整本圣经：认出在念哪一节，按原文改识别错字（只改读音相同/相近的字）', () => {
  const m = new BibleMatcher(miniBible());
  const r = m.correct('必被刀剑吞没这是耶和华亲口说的');
  assert.strictEqual(r.text, '必被刀剑吞灭这是耶和华亲口说的');
  assert.strictEqual(r.ref.zh, '以赛亚书 1:20');
  assert.strictEqual(r.ref.es, 'Isaías 1:20');
  assert.match(r.ref.text, /必被刀剑吞灭/);
  assert.strictEqual(r.changes[0].kind, 'bible');
  const e = m.correct('不要被人屈服的话欺哄因这些事神的愤怒必淋到那被逆之子');
  assert.strictEqual(e.text, '不要被人虚浮的话欺哄因这些事神的忿怒必临到那悖逆之子');
  assert.strictEqual(e.ref.zh, '以弗所书 5:6');
});

test('整本圣经：不是在念经文时不认、不改（"就是耶和华说的，所以…"这类到处都有的说法不算）', () => {
  const m = new BibleMatcher(miniBible());
  for (const t of ['今天天气很好我们一起来吃饭', '就是耶和华说的OK，所以请你听哦。', '他们认为弥赛亚还没有来到']) {
    const r = m.correct(t);
    assert.strictEqual(r.text, t);
    assert.strictEqual(r.ref, null, t);
  }
});

test('整本圣经：讲员自己的话碰巧像经文、又有读音完全不像的字（"你为什么没有帮我"对"你为什么没有与我同去呢"）：不认、不改', () => {
  const m = new BibleMatcher(miniBible());
  const r = m.correct('你为什么没有帮我一回头看');
  assert.strictEqual(r.text, '你为什么没有帮我一回头看');
  assert.strictEqual(r.ref, null);
});

test('整本圣经：讲员引经文时用自己的说法（"新的跟旧的"对和合本"新的和旧的"）不改回经文；"的/地"算读音相同', () => {
  const m = new BibleMatcher(miniBible());
  const r = m.correct('然后所撕下来的那块新的跟旧的也不相称');
  assert.strictEqual(r.text, '然后所撕下来的那块新的跟旧的也不相称');
  assert.strictEqual(r.ref.zh, '路加福音 5:36');
  const d = new BibleMatcher(miniBible()).correct('且在主里确实地说');
  assert.strictEqual(d.ref && d.ref.zh, '以弗所书 4:17');
});

test('整本圣经：认出来以后接着往下念，错字很多的句子也能对上（"些诗里面践踏我的谚语呢"）', () => {
  const m = new BibleMatcher(miniBible());
  const steps = ['你们所献的许多祭物与我何益呢', '公绵羊的燔祭和肥畜的脂油', '我都不喜悦啊你们来朝见我', '谁向你们讨这些', '些诗里面践踏我的谚语呢'];
  let last;
  for (const s of steps) {
    last = m.correct(s);
    m.observe(last.text);
  }
  assert.strictEqual(last.text, '些使你们践踏我的院宇呢');
  assert.strictEqual(last.ref.zh, '以赛亚书 1:12');
  // 讲员接着讲自己的话：几段对不上以后窗口收起来
  for (let i = 0; i < 4; i++) m.observe('所以我们今天要好好地来想一想这件事情');
  assert.strictEqual(m.active, false);
});

test('整本圣经：拼音缓存写到文件里，第二次直接读缓存，结果一样', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bible-'));
  fs.writeFileSync(path.join(dir, 'bible-cuv.txt'), MINI);
  const a = loadBible({ dataDir: dir, sync: true, log: { log() {}, warn() {} } });
  assert.ok(a && a.ready);
  assert.ok(fs.existsSync(path.join(dir, '.cache', 'bible-syllables.bin')));
  const b = new BibleIndex({ file: path.join(dir, 'bible-cuv.txt'), cacheFile: path.join(dir, '.cache', 'bible-syllables.bin') }).loadSync();
  assert.deepStrictEqual(Array.from(b.sylCode), Array.from(a.sylCode));
  assert.strictEqual(new BibleMatcher(b).correct('神爱世人甚至将他的独生子赐给他们').ref.zh, '约翰福音 3:16');
  assert.strictEqual(loadBible({ dataDir: path.join(dir, 'nothing') }), null);
});

test('流水线：讲道信息、讲章里没有的经文，念到时也按和合本改字，并把是哪一节告诉翻译引擎', async () => {
  const glossary = Glossary.load({ glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'), correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt') });
  const clock = new VirtualClock(0);
  const seen = [];
  const primary = {
    name: 'llm',
    translate(text, s, t, options) {
      seen.push({ text, bible: options.context.bible });
      return new Promise((resolve) => clock.setTimeout(() => resolve(`es:${text}`), 300));
    },
  };
  const p = new Pipeline({ clock, glossary, translator: new Translator({ primary, clock }), bible: miniBible() });
  const caps = [];
  p.on('caption', (c) => caps.push(c));
  p.handleAsr({ sessionId: 's', utteranceId: 1, text: '若是不听从反倒悖逆必被刀剑吞没这是耶和华亲口说的。', final: true });
  await clock.runUntil(3000);
  assert.strictEqual(caps.length, 1);
  assert.match(caps[0].zh, /吞灭/);
  assert.strictEqual(caps[0].bible.zh, '以赛亚书 1:20');
  assert.strictEqual(seen[0].bible.es, 'Isaías 1:20');
  // 提示词里告诉模型这是哪一节、用会众那本圣经（默认 NVI）的说法
  const msg = buildUserMessage({ text: caps[0].zh, bible: seen[0].bible });
  assert.match(msg, /part of Isaías 1:20 \(以赛亚书 1:20\)/);
  // 4.12：这句说明跟着经文走，不念经文的时候不发
  assert.match(msg, /NVI wording of that verse/);
  assert.match(buildUserMessage({ text: caps[0].zh, bible: seen[0].bible, version: spanishBible({ SPANISH_BIBLE: 'RVR1960' }) }), /Reina-Valera 1960 wording of that verse/);
  assert.ok(!/wording of that verse/.test(`${buildSystemPrompt()}${buildUserMessage({ text: caps[0].zh })}`));
});

test('4.12 省请求时先不提前翻译的半句（结尾是"他"），照样用来认经文：后面短短的一段才对得上', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bible-'));
  fs.writeFileSync(path.join(dir, 'bible-cuv.txt'), '#book\t43\t约翰福音\tJuan\n43\t1\t10\t他在世界，世界也是藉着他造的，世界却不认识他。\n43\t1\t11\t他到自己的地方来，自己的人倒不接待他。\n43\t1\t12\t凡接待他的，就是信他名的人，他就赐他们权柄，作神的儿女。\n');
  const bible = new BibleIndex({ file: path.join(dir, 'bible-cuv.txt'), log: { log() {}, warn() {} } }).loadSync();
  const glossary = Glossary.load({ glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'), correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt') });
  const clock = new VirtualClock(0);
  const asked = [];
  const primary = { name: 'llm', translate: (text) => { asked.push(text); return new Promise((r) => clock.setTimeout(() => r(`es:${text}`), 300)); } };
  const p = new Pipeline({ clock, glossary, translator: new Translator({ primary, clock }), bible, speculate: true });
  p.setAsrEngine('azure', require('../lib/config').loadConfig({}).segmenterProfiles);
  assert.strictEqual(p.bible.active, false);
  p.handleAsr({ sessionId: 's', utteranceId: 1, text: '他到自己的地方自己的人却不接待他', final: false });
  assert.ok(!asked.some((t) => /不接待他$/.test(t)), '"他"结尾：多半还没说完，先不翻');
  assert.strictEqual(p.bible.active, true, '但已经认出来在念约翰福音 1:11');
});

// 真实讲道的校对稿不跟着程序一起发布（没有这个文件就不测这一条）
const CHECKED = path.join(__dirname, '..', 'sim', 'recordings', 'ephesians19_reference.txt');
test('整本和合本：人工校对过的一整篇讲道稿（本来就是对的）送进去，一个字都不改', { skip: !fs.existsSync(CHECKED) && '没有校对稿' }, () => {
  const bible = loadBible({ dataDir: path.join(__dirname, '..', 'data'), sync: true, log: { log() {}, warn() {} } });
  assert.ok(bible && bible.ready, '缺少 data/bible-cuv.txt');
  const m = new BibleMatcher(bible);
  const lines = fs
    .readFileSync(CHECKED, 'utf8')
    .split(/\r?\n/)
    .map((l) => /^\d+:\d+\s+(.+)$/.exec(l))
    .filter(Boolean)
    .map((x) => x[1]);
  let refs = 0;
  const changed = [];
  for (const l of lines) {
    const r = m.correct(l);
    m.observe(r.text);
    if (r.ref) refs++;
    if (r.text !== l) changed.push(`${l} → ${r.text}`);
  }
  assert.deepStrictEqual(changed, []);
  assert.ok(refs >= 20, `认出经文 ${refs} 处`);
});
