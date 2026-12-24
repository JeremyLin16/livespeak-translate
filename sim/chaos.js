#!/usr/bin/env node
/**
 * 乱来测试（4.14）：用随机的识别结果和随机出错的翻译引擎，一场接一场地跑（虚拟时钟，不联网、不需要 key）。
 *
 *   npm run chaos                     默认 40 场，每场约 10 分钟的讲道
 *   node sim/chaos.js --runs 500 --minutes 20 --seed 7
 *
 * 识别那一头：一点一点变长、回头改字、丢掉定稿、只有定稿、定稿和前面不一样、一口气两三百字不停、
 * 说到一半断线以后从头再认一遍、先猜成外文再改回中文、空的、夹着字母 / 表情 / 半个字符、刷新网页后编号从头来；
 * 五场里有一场开着"中西文混合"（带声音）。
 * 翻译那一头：慢、超时、各种错误码、永远不回、直接抛错、回空的 / 不是文字的 / 五千字的东西。
 *
 * 每一场都要做到：
 *   1. 程序内部没有出意外（'fault'）
 *   2. 每一段中文都有一个着落（上大屏 / 跳过 / 失败），而且按顺序，不重复
 *   3. 讲完以后没有东西一直挂着
 *   4. 字幕不是空的，也不是 "undefined" 之类的东西
 *   5. 没有回头改字的那几场（断线重来照样有）：断出来的中文连起来，和讲员说的一个字都不差
 *   6. 回头改过字的那几场：最多丢掉 / 重复几个字，不会一大截不见
 */
const path = require('path');
const { VirtualClock } = require('../lib/clock');
const { Translator } = require('../lib/translator');
const { Pipeline } = require('../lib/pipeline');
const { Glossary } = require('../lib/glossary');
const { loadConfig } = require('../lib/config');
const { loadBible } = require('../lib/bible');
const { loadMishearing } = require('../lib/mishearing');
const { AudioTap } = require('../lib/audioTap');
const { glossaryFiles } = require('../lib/spanishBible');
const { alignTexts } = require('./align');

const DATA = path.join(__dirname, '..', 'data');
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : dflt;
};

/** 每次一样的随机数（mulberry32）：出了问题用同一个 seed 就能重现 */
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  next.pick = (list) => list[Math.floor(next() * list.length)];
  next.chance = (p) => next() < p;
  return next;
}

const BARE = /[\s，。！？、；：,.!?;:…—“”"'‘’「」『』（）()《》\-]/g;
const FILLERS = ['嗯', '啊', '那么', '所以', '就是说', '对不对', '弟兄姐妹', '我们知道', '阿们', '呃', '这个这个'];
const ODD = ['ok', 'vida espiritual', 'AI', '3', '2026', '😀', '\ud83d', '１２', 'WhatsApp', 'é', '\u200b', '龘'];

/** 讲员要说的一句话：和合本里随便一截，前后加点口头语 */
function sentence(r, bible, { odd }) {
  let s = '';
  if (r.chance(0.35)) s += r.pick(FILLERS);
  const len = r.chance(0.04) ? r.int(120, 300) : r.int(2, 45);
  const from = r.int(0, bible.length - 400);
  s += bible.slice(from, from + len);
  if (r.chance(0.2)) s += r.pick(FILLERS);
  if (odd && r.chance(0.12)) {
    const k = r.int(0, s.length);
    s = s.slice(0, k) + r.pick(ODD) + s.slice(k);
  }
  return s;
}

/** 一场讲道的识别结果：[{ t, sessionId, utteranceId, text, final }]，和讲员真正说的话（没有标点） */
function script(r, bible, { minutes, clean }) {
  const rows = [];
  const spoken = [];
  let t = 500;
  let sessionId = 'azure';
  let u = 1;
  while (t < minutes * 60000) {
    const text = sentence(r, bible, { odd: !clean });
    const bare = text.replace(BARE, '');
    if (!bare) continue;
    if (!clean && r.chance(0.01)) {
      sessionId = `s${r.int(1, 1e6)}`; // 刷新了控制端网页：编号从头来
      u = 1;
    }
    const pace = r.int(110, 260); // 一个字多少毫秒
    const onlyFinal = r.chance(0.04);
    let shown = '';
    let n = 0;
    if (!clean && !onlyFinal && r.chance(0.01)) {
      // 刚开口的时候识别引擎先猜成外文，后来整句改回中文
      const guess = Array.from({ length: r.int(1, 7) }, () => r.pick(['you', 'been', 'busy', 'then', 'what', 'is', 'reno', 'hunto', 'para', 'el'])).join(' ');
      for (let k = r.int(3, 9); k < guess.length + 9; k += r.int(3, 9)) rows.push({ t: (t += r.int(150, 700)), sessionId, utteranceId: u, text: guess.slice(0, k), final: false });
      if (r.chance(0.3)) t += r.int(500, 5000);
    }
    while (!onlyFinal && n < bare.length) {
      n = Math.min(bare.length, n + r.int(1, 5));
      t += r.int(1, 5) * pace * 0.5 + r.int(20, 220);
      shown = bare.slice(0, n);
      if (!clean && r.chance(0.05)) shown = scramble(r, shown, bible); // 识别引擎暂时认成了别的字，下一次多半又改回来
      if (!clean && n < bare.length && r.chance(0.01)) shown = shown.slice(0, r.int(0, shown.length)); // 忽然变短，下一次又回来
      rows.push({ t, sessionId, utteranceId: u, text: shown, final: false });
      if (r.chance(0.03)) t += r.int(500, 4000); // 停顿
      if (n < bare.length && r.chance(0.01)) {
        // 和 Azure 的连接断了一下：SDK 把还没定稿的声音再发一遍，Azure 从这句话的开头很快地再认一遍（见 sim/azure-sdk-e2e.js）
        t += r.int(50, 1500);
        let again = bare.slice(0, n);
        if (!clean && r.chance(0.4)) again = r.chance(0.5) ? r.pick(FILLERS) + again : scramble(r, again, bible);
        for (let m = 0; m < again.length;) {
          m = Math.min(again.length, m + r.int(1, 8));
          t += r.int(20, 160);
          rows.push({ t, sessionId, utteranceId: u, text: again.slice(0, m), final: false });
        }
      }
    }
    t += r.int(150, 1200);
    const lost = !clean && r.chance(0.02); // 定稿丢了，直接开始下一句
    if (!lost) {
      const wrong = !clean && r.chance(0.08);
      const last = wrong ? scramble(r, bare, bible) : bare;
      const punct = r.chance(0.6) ? withPunct(r, last) : last;
      rows.push({ t, sessionId, utteranceId: u, text: punct, final: true });
      if (r.chance(0.01)) rows.push({ t: t + 5, sessionId, utteranceId: u, text: punct, final: true }); // 同一个定稿来了两次
      spoken.push(last.replace(BARE, ''));
    } else if (!onlyFinal) spoken.push(shown.replace(BARE, ''));
    u += !clean && r.chance(0.01) ? r.int(2, 9) : 1;
    if (!clean && r.chance(0.01)) rows.push({ t: t + 10, sessionId, utteranceId: u, text: '', final: r.chance(0.5) });
    t += r.chance(0.1) ? r.int(2000, 15000) : r.int(50, 900);
  }
  return { rows, spoken: spoken.join('') };
}

function scramble(r, s, bible) {
  if (s.length < 2) return s;
  const k = r.int(Math.max(0, s.length - 8), s.length - 1);
  const n = r.int(1, Math.min(4, s.length - k));
  const from = r.int(0, bible.length - 10);
  return s.slice(0, k) + bible.slice(from, from + r.int(1, n + 1)).replace(BARE, '') + s.slice(k + n);
}

function withPunct(r, s) {
  let out = '';
  for (const ch of s) {
    out += ch;
    if (r.chance(0.07)) out += r.pick(['，', '。', '？', '、']);
  }
  return /[，。？、]$/.test(out) ? out : `${out}。`;
}

const LOUD = Buffer.alloc(3200);
for (let i = 0; i < 1600; i++) LOUD.writeInt16LE(Math.round(6000 * Math.sin(i / 7)), i * 2);
const SILENT = Buffer.alloc(3200);

const WORDS = 'el la los de que y a en un por con para su Dios Señor Jesús gracia fe amor vida pueblo casa camino palabra corazón hoy siempre nosotros vosotros dijo vino hizo tierra cielo luz verdad paz'.split(' ');
const ERRORS = ['Gemini 500 内部错误', 'Gemini 429 请求太频繁', 'Gemini 402 预付费额度用完了', 'Gemini 401 API key 不对', '网络不通（ECONNRESET）', 'Gemini 503 overloaded', '', '回复的格式不对'];

/** 乱来的翻译引擎。mood：good 大部分正常；bad 经常出错；awful 几乎全错 */
function engine(name, r, clock, mood) {
  const bad = { good: 0.03, bad: 0.35, awful: 0.9 }[mood];
  const wait = (ms) => new Promise((res) => clock.setTimeout(res, ms));
  return {
    name,
    calls: 0,
    translate(text) {
      this.calls++;
      if (r.chance(bad)) {
        const kind = r.int(0, 9);
        if (kind === 0) throw new Error('直接抛错');
        if (kind === 1) return new Promise(() => {}); // 永远不回
        if (kind === 2) return wait(r.int(50, 3000)).then(() => r.pick(['', '   ', '___', null, undefined, 42, {}, { text: null }, { text: 7 }, { text: '' }, [], { text: '…' }]));
        if (kind === 3) return wait(r.int(50, 3000)).then(() => ({ text: `${'palabra '.repeat(700)}fin.`, source: 'x'.repeat(5000) }));
        if (kind === 4) return wait(r.int(3000, 30000)).then(() => ({ text: 'Llegó tarde.' }));
        return wait(r.int(5, 4000)).then(() => { throw r.chance(0.1) ? 'no es un Error' : new Error(r.pick(ERRORS)); }); // eslint-disable-line no-throw-literal
      }
      return wait(r.chance(0.05) ? r.int(1500, 3900) : r.int(250, 900)).then(() => {
        const n = Math.max(1, Math.round(text.length * 0.6));
        const es = Array.from({ length: n }, () => r.pick(WORDS)).join(' ');
        const out = { text: `${es[0].toUpperCase()}${es.slice(1)}${r.pick(['.', ',', '?', ''])}` };
        if (r.chance(0.3)) out.source = r.chance(0.8) ? text : text.replace(/的/g, '地');
        return out;
      });
    },
  };
}

async function run(seed, minutes, shared) {
  const r = rng(seed);
  const clean = r.chance(0.35); // 识别结果不回头改字：断出来的必须一个字都不差
  const mood = r.pick(['good', 'good', 'bad', 'awful']);
  const { rows, spoken } = script(r, shared.text, { minutes, clean });
  const clock = new VirtualClock(0);
  const glossary = Glossary.load(shared.files);
  const primary = engine('gemini', r, clock, mood);
  const fallback = r.chance(0.6) ? engine('deepl', r, clock, r.pick(['good', 'bad'])) : null;
  const translator = new Translator({ primary, fallback, clock });
  const profile = r.chance(0.85) ? 'azure' : 'chrome';
  const config = loadConfig({ TRANSLATE_AHEAD: r.pick(['off', 'less', 'normal', 'normal', 'max']) });
  const p = new Pipeline({
    clock, glossary, translator, speculate: config.speculate, minGapMs: config.minGapMs, catchUpGapMs: config.catchUpGapMs, stuckMs: 21000,
    bible: r.chance(0.7) ? shared.bible : null, mishearing: r.chance(0.7) ? loadMishearing({ dataDir: DATA, glossary, clock }) : null,
    passage: r.chance(0.4) ? { book: r.pick(['士师记', '约翰福音', '诗篇', '没有这卷书']), spec: r.pick(['', '6:1-16', '3', '乱写', '99:99']) } : null,
  });
  p.setAsrEngine(profile, config.segmenterProfiles);
  // 中西文混合：声音每 0.1 秒来一包（有时停一会儿、有时换一路），识别结果带着它在声音里的位置，偶尔来一次"有人说话但没认出来"
  const mixed = r.chance(0.2) ? r.pick(['auto', 'always']) : 'off';
  const tap = new AudioTap();
  const sound = { id: 1, from: 0, samples: 0 };
  const talking = []; // 讲完以后要停下来的定时器
  if (mixed !== 'off') {
    primary.supportsAudio = true;
    p.setAudioTap(tap);
    p.setMixed(mixed);
    let quiet = 0;
    talking.push(clock.setInterval(() => {
      if (r.chance(0.0005)) Object.assign(sound, { id: sound.id + 1, from: clock.now(), samples: 0 });
      if (r.chance(0.002)) quiet = r.int(5, 100);
      if (quiet > 0) return void quiet--;
      sound.samples = Math.round((clock.now() - sound.from) * 16);
      tap.pushPcm(sound.id, sound.samples, r.chance(0.8) ? LOUD : SILENT);
    }, 100));
    talking.push(clock.setInterval(() => {
      if (!r.chance(0.2)) return;
      const end = clock.now() - sound.from;
      p.handleUnrecognized(r.chance(0.2) ? { stream: sound.id, startMs: 0, endMs: 0 } : { stream: r.chance(0.9) ? sound.id : 77, startMs: end - r.int(-500, 9000), endMs: end + r.int(-9000, 900) });
    }, 9000));
  }
  const problems = [];
  const seen = new Map(); // 编号 → 有几个着落
  const started = [];
  let lastId = 0;
  let zhRaw = '';
  let worstWait = 0;
  p.on('fault', (f) => problems.push(`内部出意外：${f.where}：${(f.error && f.error.stack) || f.error}`));
  p.on('segment', (s) => {
    started.push(s.id);
    zhRaw += s.zhRaw.replace(BARE, '');
  });
  p.on('debug', (ev) => {
    if (ev.type === 'filler-dropped') zhRaw += ev.text.replace(BARE, ''); // "那么""呃"：故意不翻的口头语，不算丢
  });
  const done = (s, how) => {
    seen.set(s.id, (seen.get(s.id) || 0) + 1);
    if (s.id !== lastId + 1) problems.push(`顺序不对：#${lastId} 后面是 #${s.id}（${how}）`);
    lastId = s.id;
    worstWait = Math.max(worstWait, clock.now() - s.committedAt);
  };
  p.on('caption', (s) => {
    done(s, 'caption');
    if (typeof s.es !== 'string' || !s.es.trim() || /undefined|\[object|NaN|null/.test(s.es)) problems.push(`#${s.id} 的字幕不对：${JSON.stringify(s.es)}`);
  });
  p.on('caption-skipped', (s) => done(s, s.status));

  let k = 0;
  for (const row of rows) {
    clock.setTimeout(() => {
      const at = clock.now() - sound.from;
      const audio = mixed === 'off' ? {} : { stream: sound.id, audioStartMs: Math.max(0, at - row.text.length * r.int(20, 300)), audioEndMs: at - r.int(0, 600) };
      p.handleAsr({ sessionId: row.sessionId, utteranceId: row.utteranceId, text: row.text, final: row.final, ...audio });
    }, row.t);
  }
  const tick = clock.setInterval(() => {
    p.tick();
    if (++k % 400 === 0 && r.chance(0.3)) [() => p.setSermonInfo('王牧师=pastor Wang\n题目：你靠着你这能力去'), () => p.setSermonInfo(''), () => p.setPassage('路加福音', '2'), () => p.setManuscript(shared.text.slice(5000, 8000)), () => p.setManuscript(''), () => p.flush('silence')][r.int(0, clean ? 4 : 5)]();
  }, 150);
  await clock.runUntil(rows[rows.length - 1].t + 10000);
  p.flush('end');
  for (const id of talking) clock.clearInterval(id);
  await clock.runUntil(clock.now() + 120000);
  clock.clearInterval(tick);

  const missing = started.filter((id) => !seen.has(id));
  if (missing.length) problems.push(`${missing.length} 段没有着落：#${missing.slice(0, 5).join('、#')}`);
  const twice = [...seen].filter(([, n]) => n !== 1);
  if (twice.length) problems.push(`有的段出来了两次：#${twice.map(([id]) => id).slice(0, 5).join('、#')}`);
  if (p.items.size) problems.push(`讲完两分钟以后还挂着 ${p.items.size} 段`);
  let lostRun = 0;
  let extraRun = 0;
  if (clean) {
    if (zhRaw !== spoken) {
      let i = 0;
      while (zhRaw[i] === spoken[i] && i < spoken.length) i++;
      problems.push(`断出来的和说的不一样，从第 ${i} 个字开始：说的"${spoken.slice(Math.max(0, i - 8), i + 20)}"，断出来的"${zhRaw.slice(Math.max(0, i - 8), i + 20)}"`);
    }
  } else {
    // 连着丢掉 / 多出来的最长一截（定稿改掉的那几个字不算：那是一对一换掉的）
    let d = 0;
    let ins = 0;
    let lostAt = 0;
    let extraAt = 0;
    const HEAD = '甲乙丙丁戊己庚辛壬癸'; // 对齐的工具不管两头没对上的部分：两头各加一截一样的，开头结尾丢了也看得出来
    const TAIL = '子丑寅卯辰巳午未申酉';
    for (const [op, hyp, ref] of alignTexts(`${HEAD}${zhRaw}${TAIL}`, `${HEAD}${spoken}${TAIL}`).ops) {
      if (op === 'D') {
        if (++d > lostRun) [lostRun, lostAt] = [d, ref];
      } else d = 0;
      if (op === 'I') {
        if (++ins > extraRun) [extraRun, extraAt] = [ins, hyp];
      } else ins = 0;
    }
    if (lostRun > 12) problems.push(`有连着 ${lostRun} 个字不见了：${spoken.slice(lostAt - HEAD.length - lostRun - 9, lostAt - HEAD.length + 11)}`);
    if (extraRun > 40) problems.push(`有连着 ${extraRun} 个字是多出来的：${zhRaw.slice(extraAt - HEAD.length - extraRun - 9, extraAt - HEAD.length + 11)}`);
  }
  return { seed, clean, mood, profile, mixed, segments: started.length, chars: spoken.length, calls: primary.calls, worstWait, lostRun, extraRun, problems };
}

async function main() {
  const runs = arg('runs', 40);
  const minutes = arg('minutes', 10);
  const first = arg('seed', 1);
  process.on('unhandledRejection', (e) => {
    console.error('没有人接的错误：', e);
    process.exit(1);
  });
  const bible = loadBible({ dataDir: DATA, sync: true, log: { log() {}, warn: console.warn } });
  const shared = { bible, text: String(bible.text || '').slice(0, 900000), files: glossaryFiles(DATA) };
  const started = Date.now();
  const total = { segments: 0, chars: 0, calls: 0, lostRun: 0, extraRun: 0, worstWait: 0 };
  let bad = 0;
  for (let i = 0; i < runs; i++) {
    const res = await run(first + i, minutes, shared);
    for (const key of ['segments', 'chars', 'calls']) total[key] += res[key];
    for (const key of ['lostRun', 'extraRun', 'worstWait']) total[key] = Math.max(total[key], res[key]);
    if (res.problems.length) {
      bad++;
      console.log(`✗ seed ${res.seed}（${res.clean ? '不改字' : '会改字'}，翻译 ${res.mood}，${res.profile}${res.mixed === 'off' ? '' : `，带声音 ${res.mixed}`}）：${res.segments} 段`);
      for (const p of res.problems.slice(0, 4)) console.log(`    ${p}`);
      if (res.problems.length > 4) console.log(`    …还有 ${res.problems.length - 4} 个`);
    } else if (process.argv.includes('--verbose')) console.log(`✓ seed ${res.seed}：${res.segments} 段，最久 ${(res.worstWait / 1000).toFixed(1)} 秒有着落，连着丢 ${res.lostRun}、多 ${res.extraRun}`);
  }
  console.log(`\n${runs} 场，共 ${total.chars} 字、${total.segments} 段、${total.calls} 次翻译请求；最久 ${(total.worstWait / 1000).toFixed(1)} 秒有着落；会改字的那些：连着丢掉的最多 ${total.lostRun} 个字，多出来的最多 ${total.extraRun} 个字；用了 ${((Date.now() - started) / 1000).toFixed(0)} 秒`);
  console.log(bad ? `✗ ${bad} 场有问题` : '✓ 全部通过');
  process.exit(bad ? 1 : 0);
}

if (require.main === module) main();
module.exports = { run, rng };
