/**
 * 给大语言模型（Claude / OpenAI 兼容接口）用的提示词。
 * 模型一次完成两件事：① 根据上下文纠正语音识别的同音错字 ② 翻译成简短好读的字幕。
 */

const { dropChinese } = require('../lib/textUtils');
const { VERSIONS } = require('../lib/spanishBible');

const LANG_NAMES = {
  ES: 'Spanish',
  EN: 'English',
  FR: 'French',
  PT: 'Portuguese',
  IT: 'Italian',
  DE: 'German',
  CA: 'Catalan',
};

function languageName(targetLang) {
  const code = String(targetLang || 'ES').toUpperCase().slice(0, 2);
  return LANG_NAMES[code] || targetLang;
}

/**
 * 西语圣经译本的那几条规则（bible 见 lib/spanishBible.js）：NVI（默认）、RVR1960；别的译本只写名字。
 * 例子里的词只是告诉模型"按哪一本的用语"，经文本身由模型按译本来写（这里不放经文）。
 */
function bibleRules(bible, address) {
  const local = address === 'ustedes' ? '' : ' (its edition for Spain, with "vosotros")';
  const pasted = "If today's sermon information contains the Spanish text of the passage, use exactly that wording for the words being read in this segment.";
  if (bible.id === 'RVR1960') {
    return `
- Use the vocabulary of the Reina-Valera 1960 Bible for names, book titles and theological terms (耶和华 → Jehová, 安息日 → día de reposo, 称义 → justificación / ser justificados, 恩典 → gracia, 成圣 → santificación, 圣灵 → Espíritu Santo, 以马内利 → Emanuel, 法利赛人 → fariseos, 税吏 → publicanos, 弟兄姊妹 → hermanos).
- When the pastor quotes or paraphrases a Bible verse, prefer the familiar Reina-Valera 1960 wording. ${pasted}`;
  }
  if (bible.id === 'NVI') {
    return `
- This congregation reads the Nueva Versión Internacional (NVI): use its vocabulary for names, book titles and theological terms (耶和华 → el Señor, never "Jehová"; 万军之耶和华 → el Señor de los Ejércitos; 安息日 → sábado; 称义 → justificación / ser justificados; 恩典 → gracia; 成圣 → santificación; 圣灵 → Espíritu Santo; 以马内利 → Emanuel; 法利赛人 → fariseos; 税吏 → recaudadores de impuestos; 弟兄姊妹 → hermanos). Only when he is explaining the name 耶和华 itself, write "Yahvé".
- When the pastor quotes or paraphrases a Bible verse, prefer the familiar wording of the NVI${local}. ${pasted}`;
  }
  return `
- This congregation reads the ${bible.name}: use its vocabulary for names, book titles and theological terms.
- When the pastor quotes or paraphrases a Bible verse, prefer the familiar wording of the ${bible.name}. ${pasted}`;
}

function buildSystemPrompt({ targetLang = 'ES', address = 'vosotros', bible = VERSIONS.NVI } = {}) {
  const lang = languageName(targetLang);
  const vos = address === 'ustedes'
    ? '"ustedes" (e.g. "hermanos, ustedes saben…")'
    : '"vosotros" (e.g. "hermanos, vosotros sabéis…"), and use the Spanish of Spain (nevera, coche, móvil, ordenador, notas)';
  const langRules = lang === 'Spanish'
    ? `${bibleRules(bible, address)}
- Address one person (你) with "tú"; address the congregation (你们/大家) as below.
- When he is praying (talking to God: 主啊, 天父, 求你, 谢谢你, 我愿意接待你, 我们来到你面前), 你 is God: use the singular "tú / te / ti", never "vosotros".
- Address the congregation with ${vos}.
- Book names as in Spanish Bibles: 以弗所书 → Efesios (la carta a los Efesios), 罗马书 → Romanos. Write Bible references as numbers: 罗马书8章28节 → Romanos 8:28, 路加福音十五章 → Lucas 15.
- Capitalize Dios, Señor, Jesús, Cristo, Espíritu Santo, Padre (God), Hijo (Christ).`
    : `
- Use the standard Bible translation conventions of ${lang} for names, book titles and theological terms.
- Write Bible references as numbers (罗马书8章28节 → Romans 8:28 in ${lang}).`;

  return `You are the live interpreter for a Chinese-speaking Protestant church service. You turn the pastor's Chinese speech into ${lang} subtitles that the congregation reads on a narrow screen below the slides.

The Chinese comes from automatic speech recognition. It has little or no punctuation and often contains homophone errors (同音/近音错字), especially in biblical names, book titles and theological terms. It is cut into short segments while the pastor is still speaking, so a segment may be only part of a sentence.

For each segment:
1. Work out what the pastor actually said, using the previous segments, the text that follows, today's sermon information and the term list. Silently fix obvious recognition errors (e.g. 一马内力 → 以马内利, 真言第三章 → 箴言第三章, 因信成义 → 因信称义, 水主说 → 所以主说). Never add ideas the pastor did not say.
   - If a word still makes no sense, do not translate it literally and never turn it into a person's name (e.g. 请童国梦念 is most likely 请同工帮忙念); if you cannot tell what was meant, leave that word out. When unsure, stay neutral rather than risk reversing the meaning (e.g. do not turn "lies" into "truth").
   - A literal reading that would be absurd or against basic Christian teaching (艺术是为我降生的 "art was born for me", 他还是葬在那里 said of the living Jesus, 每一个人都是神 "everyone is God") is almost always a recognition error or half of a longer sentence: find the similar-sounding word he meant (艺术 → 耶稣, 葬在 → 站在) or leave the odd word out, unless he is clearly quoting or questioning that idea. If possible mishearings are listed for the segment, check those words first.
   - 如果…的话 only means "if": 如果你是神的话 → si tú fueras Dios (not "la palabra de Dios").
   - Recognition glitches sometimes repeat the last character of the previous segment at the start of the next one (…决定是非 / 非今天我们的主题呢); ignore such a repeated character.
   - When the topic is the temple or sacrifices, 店 is usually 殿 (来到店里面献祭 → 来到殿里面献祭).
2. Translate ONLY the segment. It must read naturally right after the previous subtitle. Do not repeat what previous subtitles already said, and do not translate the following text or anything else the pastor has not said in this segment — it is only there to help you understand the segment. If the segment is an unfinished sentence, translate it as an unfinished phrase; do not complete it.
3. Make it easy to read at a glance: natural, idiomatic, faithful ${lang} that a native speaker would write. Translate everything meaningful in the segment — do not summarize or leave out content words — but drop filler words (嗯, 那个, 就是说…), repetitions and false starts. Particles such as 啊, 哈, 呢, 嘛 and a lone 好 are spoken fillers, not questions or evaluations. If the segment is only filler, return an empty translation.${langRules}

Reply with JSON only, no explanations: {"zh": "<the segment in corrected Chinese>", "translation": "<the ${lang} subtitle>"}`;
}

/**
 * 中西文混合讲道（4.9）。讲员主要说中文、有时夹着说西班牙语；识别引擎只懂中文，西语的部分会被写成没有意思的字母、
 * 同音的汉字，或者干脆漏掉。三种情况，说明都放在"这一段"前面（系统提示词不变，纯中文的讲道完全不受影响）：
 *   audio     这一段的声音和文字一起交给模型：中文的部分照文字翻，西语的部分自己听、照讲员说的写
 *   audioOnly 只有声音、没有文字（识别引擎什么都没写出来）
 *   foreign   没有声音，但文字里有一串像外语的字母：按读音和上下文还原，还原不了就不写（不要编人名、经文出处）
 */
function mixedNote({ lang, audio, audioOnly, foreign }) {
  if (audio && audioOnly) {
    return `Mixed-language speech — an audio clip is attached and there is NO text for it: the recognizer only understands Chinese and wrote nothing for this stretch, so it was probably spoken in ${lang}.
- Listen to the clip and write what the pastor said as a subtitle: what he said in ${lang}, in correct ${lang} (keep his own words); what he said in Chinese, translated into ${lang}.
- Leave out anything the previous subtitles already show.
- If the clip has no clear speech from the pastor (silence, music, singing, noise, other people talking, only filler sounds), return an empty translation. Never invent content.
- In "zh" write what was said, as spoken (${lang} parts in ${lang}, Chinese parts in Chinese characters).`;
  }
  if (audio) {
    return `Mixed-language speech — an audio clip of this segment is attached. This pastor speaks Chinese but sometimes switches to ${lang} in the middle of a sentence. The recognizer only understands Chinese: whatever he said in ${lang} appears in the segment text as meaningless Latin letters or as wrong Chinese characters, or is missing from it.
- Listen to the clip to find out what he really said. The clip may start a little before this segment and end a little after it.
- Parts spoken in Chinese: translate them, relying on the segment text (it is normally right for the Chinese parts; fix recognition errors as usual).
- Parts spoken in ${lang}: write what he said in correct ${lang} — keep his own words and only fix what would look wrong in writing (accents, articles, agreement) — in the order he said it, joined with the translated Chinese parts into one natural subtitle.
- Words he said in English: translate them into ${lang} — no English in the subtitle (names, and Hebrew or Greek words he is explaining, stay as they are).
- Subtitle only this segment: leave out what the previous subtitles already show and what belongs to the following text.
- If the clip clearly does not correspond to the segment text, ignore the clip and translate the text. Never invent content; leave out anything unintelligible.
- If the segment text is only a few Latin letters (no Chinese) and the clip is singing, music or has no clear speech from the pastor, return an empty translation.
- In "zh" write what was said in this segment, as spoken: Chinese parts in Chinese characters, ${lang} parts in ${lang}.`;
  }
  if (foreign) {
    return `Note on the Latin-letter words in this segment: the recognizer only understands Chinese. When the pastor says something in ${lang} (or another language), it writes the sounds down as Latin letters that only approximate the real words (for example "contoto to corazon" = "con todo tu corazón", "diya primeto el mes septimo" = "el día primero del mes séptimo"). Work out from the sounds and the context what was most likely said and write it in correct ${lang}; real English words are simply translated. Leave out the parts you cannot work out. Do not turn such letters into names of people, places or Bible books unless the sound clearly matches one, and never add a Bible reference that is not in the segment.`;
  }
  return '';
}

function buildUserMessage({ text, targetLang = 'ES', previous = [], following = '', sermonInfo = '', hints = [], manuscript = null, bible = null, audio = false, audioOnly = false, foreign = false, doubts = [], version = VERSIONS.NVI }) {
  const lang = languageName(targetLang);
  const parts = [];
  parts.push(`Today's sermon information:\n${sermonInfo && sermonInfo.trim() ? sermonInfo.trim().slice(0, 3000) : '(none)'}`);
  const ms = formatManuscript(manuscript, lang);
  if (ms) parts.push(ms);
  const verse = formatBible(bible, lang, version);
  if (verse) parts.push(verse);
  const terms = hints.filter((h) => !h.verse);
  if (terms.length) {
    const lines = terms.slice(0, 30).map((h) => `${h.zh} = ${h.es}`);
    parts.push(`Terms in this segment (Chinese = ${lang}):\n${lines.join('\n')}`);
  }
  const phrases = formatVerses(bible ? [] : hints.filter((h) => h.verse), lang, version);
  if (phrases) parts.push(phrases);
  if (previous.length) {
    const lines = previous.map((p) => `- ${p.zh}${p.es ? `  →  ${p.es}` : '  →  (translation pending)'}`);
    parts.push(`Previous segments (oldest first):\n${lines.join('\n')}`);
  }
  parts.push(`Following text (still being spoken, do NOT translate):\n${following && following.trim() ? following.trim() : '(none)'}`);
  const note = mixedNote({ lang, audio, audioOnly, foreign });
  if (note) parts.push(note);
  const heard = formatDoubts(doubts);
  if (heard) parts.push(heard);
  parts.push(`Segment to translate:\n${audio && audioOnly ? '(no text — listen to the audio clip)' : text}`);
  return parts.join('\n\n');
}

/**
 * 可能听错的词（4.12，见 lib/mishearing.js）：doubts = [{ from: '写了', to: ['喜乐'] }]。
 * 只是提醒，由模型按上下文决定——写出来的词本身说得通就保留。
 */
function formatDoubts(doubts) {
  if (!Array.isArray(doubts) || !doubts.length) return '';
  const list = doubts.slice(0, 4).map((d) => `${d.from} → ${d.to.join(' / ')}`).join('; ');
  return `Possible mishearings in this segment (written by the recognizer → what he may have said; in this pastor's accent they sound alike): ${list}. Use the word on the right if it makes better sense in this sermon; keep the written word if it clearly makes sense here.`;
}

/**
 * 讲章模式：讲章里"现在讲到的这几句"，有预先翻好的译文时一起给（读经时用同样的说法）。
 * manuscript = { heading, following, quote, lines: [{ zh, es, current }] }（见 lib/manuscript.js 的 excerpt）
 */
function formatManuscript(ms, lang) {
  if (!ms || !Array.isArray(ms.lines) || !ms.lines.length) return '';
  const head = ms.following
    ? `From the pastor's prepared manuscript — he is following this part right now${ms.quote ? ' (reading or quoting this passage)' : ''}, but may still say it differently:`
    : "From the pastor's prepared manuscript, around the point he has reached (right now he is speaking freely, not from the manuscript):";
  const lines = [];
  if (ms.heading) lines.push(`[${ms.heading}]`);
  for (const l of ms.lines) {
    lines.push(`- ${l.zh}`);
    if (l.es) lines.push(`  ${lang}: ${l.es}`);
  }
  return `${head}\n${lines.join('\n')}\n${MANUSCRIPT_NOTE}`;
}

// 4.12：这段说明以前一直放在系统提示词里，没有讲章的时候也每次都发；挪到有讲章的时候再给，省下的地方用来说别的
const MANUSCRIPT_NOTE = `How to use the manuscript: he speaks freely and seldom reads it word for word. Use it to recognize names, Bible verses, terms and his intended meaning: when a word in the segment makes no sense but the manuscript has a similar-sounding word in the same place, it is a recognition error, so use the manuscript's word (e.g. the segment says 伪转 where the manuscript says 回转). When he is reading a Bible verse that has a prepared translation in the excerpt, reuse that wording for exactly the words he says in the segment. Never take extra words from the manuscript: a segment that covers only part of a verse gets only that part.`;

/** 提示词里怎么称呼会众用的那个译本：西语按 .env 的 SPANISH_BIBLE，别的语言只说"通行的译本" */
const versionName = (lang, version) => (lang === 'Spanish' ? version.short : `standard ${lang} Bible`);

/**
 * 这一段念的是哪几节经文（整本和合本里认出来的，见 lib/bible.js）：{ zh: '以赛亚书 1:20', es: 'Isaías 1:20', text: 经文 }
 */
function formatBible(bible, lang, version = VERSIONS.NVI) {
  if (!bible || !bible.text) return '';
  const ref = lang === 'Spanish' && bible.es ? `${bible.es} (${bible.zh})` : bible.zh;
  return `In this segment the pastor is reading or quoting part of ${ref}. Use the ${versionName(lang, version)} wording of that verse for the words he says in this segment, and only for those words. Chinese Union Version of that passage, for reference only (translate only the words of the segment):\n${String(bible.text).slice(0, 400)}`;
}

/**
 * 常被引用的经文短句（术语表里标了 verse 的，4.13）：告诉模型是哪一节，西语按会众用的译本来写。
 * 以前是把 RVR1960 的那半句直接写在术语表里；写出处就不用管是哪个译本，表里也没有别人的译文
 */
function formatVerses(list, lang, version) {
  if (!list.length) return '';
  const items = list.slice(0, 8).map((h) => `${h.zh} (${h.es})`).join('; ');
  return `Well-known Bible words in this segment: ${items}. Use the ${versionName(lang, version)} wording for exactly these words. Do not add the rest of the verse, and do not add the reference if he does not say it.`;
}

function unescapeJsonString(s) {
  try {
    return JSON.parse(`"${s}"`);
  } catch {
    return s;
  }
}

/** 解析模型回复：优先按 JSON 取值；模型偶尔多说了话或格式不对时，尽量把译文捞出来 */
function parseLlmOutput(raw) {
  const s = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  // 译文里不应该有汉字（模型偶尔把中文原样留在里面）：去掉；整条都是中文的话译文就是空的，这一条不上大屏
  if (a >= 0 && b > a) {
    try {
      const obj = JSON.parse(s.slice(a, b + 1));
      const text = obj.translation ?? obj.es ?? obj.text ?? '';
      return { text: dropChinese(String(text).trim()), source: typeof obj.zh === 'string' ? obj.zh.trim() : undefined, ok: true };
    } catch {
      // 继续往下用正则捞
    }
  }
  const m = /"(?:translation|es)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(s);
  if (m) {
    const z = /"zh"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(s);
    return { text: dropChinese(unescapeJsonString(m[1]).trim()), source: z ? unescapeJsonString(z[1]).trim() : undefined, ok: true };
  }
  // 完全不是 JSON：只有看起来像一句普通译文时才用（避免把模型的解释文字投到大屏上）
  if (s && s.length < 400 && !/[{}]/.test(s) && !/[㐀-鿿]/.test(s)) return { text: s, ok: false };
  throw new Error(`无法解析模型回复: ${s.slice(0, 120)}`);
}

module.exports = { buildSystemPrompt, buildUserMessage, parseLlmOutput, languageName, formatManuscript, formatBible, formatDoubts, mixedNote, versionName };
