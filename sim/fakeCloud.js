/**
 * 假的云端接口（彩排、测试用，不上网、不需要 key）：
 *   Gemini   POST /v1beta/models/<模型>:generateContent   （直播翻译，和讲章预译）
 *   DeepL    POST /v2/translate，GET/POST/DELETE /v2/glossaries
 *   Azure    POST /sts/v1.0/issueToken                     （换临时令牌）
 *
 * 回得有快有慢（像真的一样），并且可以随时打开各种故障：
 *   cloud.faults.gemini402 = 1     每个请求都回 402（预付费额度用完）
 *   cloud.faults.gemini429 = 0.4   四成请求回 429（太频繁）
 *   gemini5xx / geminiHang（卡住不回）/ geminiBadJson（回复格式坏掉）/ geminiBlocked（被拦下）/ deepl429 / deepl456
 *   netDown（4.11：服务器那台电脑上不了网：连接一建立就被断开，Gemini、DeepL、Azure 令牌都连不上）
 *   geminiNoAudio  带着声音的请求回 400（这个模型不能听声音）
 *   azureKey       （4.14）换令牌时说 key 不对（401）
 *   geminiGlued    （4.12）译文的词全粘在一起（"permisodécirnosquéhaceJesúshoy"，现场出现过一次）
 * 数字是"这个请求出故障的概率"，0 或不写 = 关。
 *
 * 中西文混合讲道（4.9）：请求里带着一段声音（inlineData，audio/wav）时，检查它是不是一个完好的 16 kHz 单声道 WAV，
 * 记下每一段有多长、声音有多大（stats.gemini.clips）；只有声音没有文字的请求，回一句 "Oído en el audio (3.2 s)."。
 *
 * 译文是"假西语"：每两个汉字变成一个像西语的词，术语表提示里的词（以赛亚 = Isaías）照用，
 * 所以大屏上看得出有没有带着术语提示。Gemini 还会像真的一样顺手改几个识别错字（伪转 → 回转），用来测"学习"；
 * 提示词里说"写了 可能是 喜乐"（4.12，可能听错的词）时，照着改。
 */
const http = require('http');

const SYL = ['ma', 'te', 'lo', 'sa', 'ri', 'ne', 'co', 'da', 've', 'pu', 'la', 'mi', 'so', 're', 'ta', 'ni', 'ca', 'de', 'fi', 'go', 'bu', 'le', 'me', 'no', 'pa', 'que', 'ra', 'se', 'ti', 'vi', 'za', 'ble', 'cri', 'dra', 'gra', 'pre', 'tro', 'sal', 'mor', 'ven', 'cor', 'tal', 'ser', 'lan', 'dos', 'mas', 'fue', 'cie', 'nue', 'bien'];
const CJK = /[㐀-鿿]/;
// 像 Gemini 一样顺手改掉的识别错字（只用来测"从讲道记录里学热词"）
const LLM_FIXES = [
  ['伪转', '回转'],
  ['外方', '外邦'],
  ['大魏', '大卫'],
  ['店里面', '殿里面'],
  ['权章', '全章'],
];

function hash(s) {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
  return h;
}

/** 中文 → 一句"假西语"（同样的中文永远得到同样的结果） */
function pseudoSpanish(zh, hints = []) {
  const chars = [...String(zh)].filter((c) => CJK.test(c));
  // 讲员说的几句英文（"come now let us reason together"）：真的翻译引擎会翻成西语，这里原样当作译文
  if (!chars.length && /[A-Za-z]{2,}/.test(zh)) return String(zh).trim();
  const words = [];
  for (let i = 0; i < chars.length; i += 2) {
    const h = hash(chars[i] + (chars[i + 1] || '') + i);
    words.push(SYL[h % SYL.length] + SYL[(h >>> 8) % SYL.length]);
  }
  for (const t of hints) if (t.zh && String(zh).includes(t.zh)) words.splice(Math.min(words.length, 1), 0, t.es);
  if (!words.length) return '';
  let s = words.join(' ');
  s = s[0].toUpperCase() + s.slice(1);
  if (/[。！？!?]$/.test(String(zh).trim())) s += '.';
  return s;
}

function llmFix(zh) {
  let out = String(zh);
  for (const [a, b] of LLM_FIXES) out = out.split(a).join(b);
  return out;
}

/** 从提示词里取出"要翻的这一段"和术语提示 */
function parsePrompt(user) {
  const u = String(user || '');
  const seg = u.split('Segment to translate:\n')[1];
  const hints = [];
  const m = /Terms in this segment \(Chinese = [^)]*\):\n([\s\S]*?)(?:\n\n|$)/.exec(u);
  if (m) {
    for (const line of m[1].split('\n')) {
      const k = line.indexOf(' = ');
      if (k > 0) hints.push({ zh: line.slice(0, k).trim(), es: line.slice(k + 3).trim() });
    }
  }
  // "Possible mishearings in this segment (…): 写了 → 喜乐; 艺术 → 耶稣 / 也是. Use the word …"
  const d = /Possible mishearings in this segment \([^)]*\): (.*?)\. Use the word/.exec(u);
  const doubts = d ? d[1].split('; ').map((x) => x.split(' → ')).filter((x) => x.length === 2).map(([from, to]) => ({ from, to: to.split(' / ') })) : [];
  return {
    segment: seg === undefined ? null : seg.trim(),
    hints,
    doubts,
    bible: /In this segment the pastor is reading or quoting part of/.test(u),
    manuscript: /From the pastor's prepared manuscript/.test(u),
    previous: /Previous segments \(oldest first\)/.test(u),
    sermonInfo: !/Today's sermon information:\n\(none\)/.test(u),
  };
}

/** 默认延迟：Gemini 中位 0.85 秒，偶尔（3%）很慢（2.4–3.4 秒，会触发"同时请求 DeepL"） */
function geminiLatency(rng = Math.random) {
  if (rng() < 0.03) return 2400 + rng() * 1000;
  const z = Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
  return Math.max(350, Math.min(2000, 850 * Math.exp(0.28 * z)));
}
function deeplLatency(rng = Math.random) {
  return 180 + rng() * 300;
}

/** 检查请求里带的声音：是不是 audio/wav、16 kHz、单声道、16 位，长度对不对；返回 { ms, rms } 或 { error } */
function inspectWav(d) {
  const mime = d.mimeType || d.mime_type || '';
  if (mime !== 'audio/wav') return { error: `mimeType 是 ${mime || '空的'}` };
  let buf;
  try {
    buf = Buffer.from(String(d.data || ''), 'base64');
  } catch {
    return { error: 'base64 解不开' };
  }
  if (buf.length < 44 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE' || buf.toString('latin1', 36, 40) !== 'data') return { error: '不是 WAV 文件' };
  const rate = buf.readUInt32LE(24);
  const channels = buf.readUInt16LE(22);
  const bits = buf.readUInt16LE(34);
  const dataBytes = buf.readUInt32LE(40);
  if (buf.readUInt16LE(20) !== 1 || channels !== 1 || bits !== 16 || rate !== 16000) return { error: `格式是 ${rate}Hz ${channels}ch ${bits}bit` };
  if (dataBytes !== buf.length - 44 || buf.readUInt32LE(4) !== buf.length - 8) return { error: '文件头里的长度和实际不一样' };
  let sum = 0;
  const n = dataBytes >> 1;
  for (let i = 0; i < n; i++) {
    const v = buf.readInt16LE(44 + i * 2);
    sum += v * v;
  }
  return { ms: Math.round((n * 1000) / rate), rms: n ? Math.round(Math.sqrt(sum / n)) : 0, pcm: buf.subarray(44) };
}

function createFakeCloud({ rng = Math.random, latency = {}, glossaryLimit = Infinity } = {}) {
  const gLat = latency.gemini || (() => geminiLatency(rng));
  const pLat = latency.prep || (() => 1200 + rng() * 2000);
  const dLat = latency.deepl || (() => deeplLatency(rng));
  const faults = {};
  const stats = {
    gemini: { requests: 0, ok: 0, aborted: 0, faults: {}, inFlight: 0, maxInFlight: 0, withHints: 0, withDoubts: 0, withBible: 0, withManuscript: 0, withPrevious: 0, withSermonInfo: 0, withAudio: 0, audioOnly: 0, withForeignNote: 0, clips: [], badRequests: [] },
    prep: { requests: 0, ok: 0, lines: 0, faults: {} },
    deepl: { requests: 0, ok: 0, faults: {}, withGlossary: 0, withContext: 0, badRequests: [] },
    glossary: { created: 0, deleted: 0, entries: 0, rejected: [] },
    azure: { tokens: 0, rejected: 0 },
  };
  const glossaries = new Map();
  let gid = 0;
  const on = (name) => faults[name] > 0 && rng() < faults[name];
  const count = (bucket, name) => {
    bucket.faults[name] = (bucket.faults[name] || 0) + 1;
  };

  function json(res, status, obj, delay = 0, headers = {}) {
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(obj));
    }, delay);
  }

  function gemini(req, res, body) {
    if (!req.headers['x-goog-api-key']) return json(res, 400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } });
    const sys = body?.systemInstruction?.parts?.[0]?.text || '';
    const parts = body?.contents?.[0]?.parts || [];
    const user = (parts.find((x) => typeof x.text === 'string') || {}).text || '';
    const audioPart = parts.find((x) => x.inlineData || x.inline_data);
    const isPrep = Boolean(body?.generationConfig?.responseSchema?.properties?.lines) || /You prepare Spanish subtitles/.test(sys);
    const st = isPrep ? stats.prep : stats.gemini;
    st.requests++;
    if (!isPrep) {
      stats.gemini.inFlight++;
      stats.gemini.maxInFlight = Math.max(stats.gemini.maxInFlight, stats.gemini.inFlight);
      res.on('close', () => {
        stats.gemini.inFlight--;
        if (!res.writableFinished) stats.gemini.aborted++;
      });
    }
    // 故障：额度用完 → 太频繁 → 服务器出错 → 卡住不回
    if (on('gemini402')) {
      count(st, '402');
      return json(res, 402, { error: { code: 402, message: 'Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing.', status: 'RESOURCE_EXHAUSTED' } }, 120);
    }
    if (on('gemini429')) {
      count(st, '429');
      return json(res, 429, {
        error: {
          code: 429,
          message: 'You exceeded your current quota, please check your plan and billing details.',
          status: 'RESOURCE_EXHAUSTED',
          details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue: '15' }] }],
        },
      }, 90);
    }
    if (on('gemini5xx')) {
      const code = rng() < 0.5 ? 500 : 503;
      count(st, String(code));
      return json(res, code, { error: { code, message: code === 503 ? 'The model is overloaded. Please try again later.' : 'An internal error has occurred.', status: code === 503 ? 'UNAVAILABLE' : 'INTERNAL' } }, 250);
    }
    if (!isPrep && on('geminiHang')) {
      count(st, 'hang');
      return; // 不回：等对方自己超时放弃
    }
    if (isPrep) {
      const m = /Lines:\n([\s\S]*?)(?:\n\n|$)/.exec(user);
      const items = m ? m[1].split('\n').map((l) => l.replace(/^\d+\.\s*/, '')).filter(Boolean) : [];
      st.ok++;
      st.lines += items.length;
      const out = { lines: items.map((zh) => ({ zh, es: pseudoSpanish(zh) })) };
      return json(res, 200, { candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(out) }] }, finishReason: 'STOP' }] }, pLat());
    }

    const p = parsePrompt(user);
    if (!p.segment) {
      stats.gemini.badRequests.push('提示词里没有 "Segment to translate"');
      return json(res, 400, { error: { code: 400, message: 'bad prompt', status: 'INVALID_ARGUMENT' } });
    }
    // 带着声音的请求（中西文混合讲道）
    let clip = null;
    if (audioPart) {
      if (on('geminiNoAudio')) {
        count(st, 'noAudio');
        return json(res, 400, { error: { code: 400, message: 'Audio input modality is not enabled for this model.', status: 'INVALID_ARGUMENT' } }, 60);
      }
      const d = audioPart.inlineData || audioPart.inline_data;
      clip = inspectWav(d);
      if (clip.error) {
        stats.gemini.badRequests.push(`声音不对：${clip.error}`);
        return json(res, 400, { error: { code: 400, message: `Unable to process input audio: ${clip.error}`, status: 'INVALID_ARGUMENT' } }, 60);
      }
      if (parts.indexOf(audioPart) > parts.findIndex((x) => typeof x.text === 'string')) stats.gemini.badRequests.push('声音应该放在文字前面');
      if (!/Mixed-language speech — an audio clip/.test(user)) stats.gemini.badRequests.push('带了声音，但提示词里没有说明');
      stats.gemini.withAudio++;
      stats.gemini.clips.push({ ms: clip.ms, rms: clip.rms, segment: p.segment });
      if (api.onClip) api.onClip(clip.pcm, p.segment); // 测试想看这段声音本身时用（sim/mixed-e2e.js）
    } else if (/Mixed-language speech — an audio clip/.test(user)) stats.gemini.badRequests.push('提示词说带了声音，但请求里没有');
    if (/Note on the Latin-letter words/.test(user)) stats.gemini.withForeignNote++;
    if (/^\(no text/.test(p.segment)) {
      // 只有声音、没有文字
      stats.gemini.audioOnly++;
      if (!clip) {
        stats.gemini.badRequests.push('没有文字也没有声音');
        return json(res, 400, { error: { code: 400, message: 'no audio', status: 'INVALID_ARGUMENT' } });
      }
      st.ok++;
      // 很小声（没人说话）：像真的一样回空的译文
      const heard = clip.rms < 60 ? { zh: '', translation: '' } : { zh: `(oído ${(clip.ms / 1000).toFixed(1)} s)`, translation: `Oído en el audio (${(clip.ms / 1000).toFixed(1)} s).` };
      return json(res, 200, { candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(heard) }] }, finishReason: 'STOP' }] }, gLat() * 1.2, { 'x-gemini-service-tier': 'standard' });
    }
    if (body?.generationConfig?.responseMimeType !== 'application/json') stats.gemini.badRequests.push('没有要求回 JSON');
    if (p.hints.length) stats.gemini.withHints++;
    if (p.bible) stats.gemini.withBible++;
    if (p.manuscript) stats.gemini.withManuscript++;
    if (p.previous) stats.gemini.withPrevious++;
    if (p.sermonInfo) stats.gemini.withSermonInfo++;
    let zh = llmFix(p.segment);
    if (p.doubts.length) {
      stats.gemini.withDoubts++;
      for (const x of p.doubts) zh = zh.split(x.from).join(x.to[0]);
    }
    let translation = pseudoSpanish(zh, p.hints);
    // 夹着外文：像真的翻译引擎一样把那几个外文词留在译文里（听了声音的话，写得"正确"一些：首字母大写的假装）
    const latin = (zh.match(/[A-Za-z\u00C0-\u024F][A-Za-z\u00C0-\u024F'’ -]*[A-Za-z\u00C0-\u024F]/g) || []).join(' ');
    if (latin && /[㐀-鿿]/.test(zh)) translation = `${translation.replace(/\.$/, '')} ${latin}${/[。！？!?]$/.test(zh.trim()) ? '.' : ''}`;
    if (on('geminiGlued') && translation.split(' ').length >= 4) {
      count(st, 'glued');
      translation = translation.split(' ').map((w, i) => (i % 3 === 2 ? w[0].toUpperCase() + w.slice(1) : w)).join('');
    }
    let text = JSON.stringify({ zh, translation });
    if (on('geminiBlocked')) {
      count(st, 'blocked');
      const blocked = rng() < 0.5 ? { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } } : { candidates: [{ finishReason: 'SAFETY', content: { role: 'model', parts: [] } }] };
      return json(res, 200, blocked, gLat());
    }
    if (on('geminiBadJson')) {
      count(st, 'badJson');
      // 一半：半截 JSON（输出被截断）；一半：外面多包了一层 ```json（能解析）
      text = rng() < 0.5 ? text.slice(0, Math.max(12, Math.floor(text.length * 0.6))) : `\`\`\`json\n${text}\n\`\`\``;
    }
    st.ok++;
    // 优先处理（service_tier: priority）：故障 geminiNoPriority 时账号不能用（400）；否则回复头里说明用的是哪一档，而且快一点
    const tier = body.service_tier || body.serviceTier || '';
    if (tier === 'priority' && on('geminiNoPriority')) {
      count(st, 'noPriority');
      return json(res, 400, { error: { code: 400, message: 'service_tier "priority" is only available for Tier 2 and Tier 3 projects.', status: 'INVALID_ARGUMENT' } }, 60);
    }
    if (tier) stats.gemini.tiers = { ...(stats.gemini.tiers || {}), [tier]: ((stats.gemini.tiers || {})[tier] || 0) + 1 };
    const lat = (tier === 'priority' ? gLat() * 0.6 : gLat()) * (clip ? 1.2 : 1); // 带着声音的请求慢一点
    return json(res, 200, { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: Math.round(user.length / 2), candidatesTokenCount: 30 } }, lat, { 'x-gemini-service-tier': tier === 'priority' ? 'priority' : 'standard' });
  }

  function deepl(req, res, body) {
    if (!/^DeepL-Auth-Key \S+/.test(req.headers.authorization || '')) return json(res, 403, { message: 'Wrong endpoint or authentication' });
    stats.deepl.requests++;
    if (on('deepl456')) {
      count(stats.deepl, '456');
      return json(res, 456, { message: 'Quota exceeded. The character limit has been reached.' }, 80);
    }
    if (on('deepl429')) {
      count(stats.deepl, '429');
      return json(res, 429, { message: 'Too many requests' }, 60);
    }
    if (!Array.isArray(body.text) || !body.text.length || !body.target_lang) {
      stats.deepl.badRequests.push(JSON.stringify(body).slice(0, 120));
      return json(res, 400, { message: 'Value for text not supported' });
    }
    if (body.glossary_id) {
      if (!glossaries.has(body.glossary_id)) return json(res, 404, { message: 'Glossary not found' });
      stats.deepl.withGlossary++;
    }
    if (body.context) stats.deepl.withContext++;
    stats.deepl.ok++;
    return json(res, 200, { translations: body.text.map((t) => ({ detected_source_language: 'ZH', text: pseudoSpanish(t) })) }, dLat());
  }

  /** 按 DeepL 的规则检查术语表（不合规 DeepL 会整个拒收，服务器就只能不用术语表） */
  function checkGlossary(tsv) {
    const seen = new Set();
    const problems = [];
    const lines = String(tsv || '').split('\n');
    for (const [i, line] of lines.entries()) {
      const cols = line.split('\t');
      if (cols.length !== 2) {
        problems.push(`第 ${i + 1} 行不是"中文<TAB>西语"两列：${line.slice(0, 40)}`);
        continue;
      }
      const [src, tgt] = cols;
      if (!src || !tgt) problems.push(`第 ${i + 1} 行有空的一边：${line.slice(0, 40)}`);
      if (/^\s|\s$/u.test(src) || /^\s|\s$/u.test(tgt)) problems.push(`第 ${i + 1} 行前后有空格：${line.slice(0, 40)}`);
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(src + tgt)) problems.push(`第 ${i + 1} 行有控制字符：${line.slice(0, 40)}`);
      if (seen.has(src)) problems.push(`"${src}" 重复了（DeepL 不允许同一个原文出现两次）`);
      seen.add(src);
    }
    return { problems, entries: lines.length };
  }

  function glossaryApi(req, res, body, url) {
    if (!/^DeepL-Auth-Key \S+/.test(req.headers.authorization || '')) return json(res, 403, { message: 'Wrong endpoint or authentication' });
    const id = url.split('/')[3];
    if (req.method === 'GET') return json(res, 200, { glossaries: [...glossaries.values()] }, 60);
    if (req.method === 'DELETE') {
      glossaries.delete(id);
      stats.glossary.deleted++;
      res.writeHead(204);
      return res.end();
    }
    // 和真的 DeepL 一样：一个账号能放的术语表有上限，满了 456 "Too many glossaries"
    if (glossaries.size >= glossaryLimit) return json(res, 456, { message: 'Too many glossaries' }, 60);
    const { problems, entries } = checkGlossary(body.entries);
    if (problems.length) {
      stats.glossary.rejected.push(...problems);
      return json(res, 400, { message: 'Invalid glossary entries provided', detail: problems.slice(0, 3).join('; ') }, 60);
    }
    const g = { glossary_id: `fake-${++gid}`, name: body.name, ready: true, source_lang: body.source_lang, target_lang: body.target_lang, creation_time: new Date().toISOString(), entry_count: entries };
    glossaries.set(g.glossary_id, g);
    stats.glossary.created++;
    stats.glossary.entries = entries;
    return json(res, 201, g, 80);
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      let body = {};
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = {};
        }
      }
      const url = req.url.split('?')[0];
      if (on('netDown')) {
        count(stats.gemini, 'netDown');
        return req.socket.destroy();
      }
      try {
        if (req.method === 'POST' && /^\/v1beta\/models\/[^/]+:generateContent$/.test(url)) return gemini(req, res, body);
        if (req.method === 'POST' && url === '/v2/translate') return deepl(req, res, body);
        if (url.startsWith('/v2/glossaries')) return glossaryApi(req, res, body, url);
        if (req.method === 'POST' && url === '/sts/v1.0/issueToken') {
          if (!req.headers['ocp-apim-subscription-key'] || on('azureKey')) {
            stats.azure.rejected++;
            return json(res, 401, { error: { code: '401', message: 'Access denied due to invalid subscription key.' } });
          }
          stats.azure.tokens++;
          res.writeHead(200, { 'content-type': 'text/plain' });
          // api.azureTier = 'F0' / 'S0'：和真的令牌一样，中间一截写着是哪一层（见 lib/azureHours.js）
          const claims = api.azureTier ? `.${Buffer.from(JSON.stringify({ region: 'test', 'product-id': `SpeechServices.${api.azureTier}` })).toString('base64url')}.x` : '';
          return res.end(`fake-azure-token-${stats.azure.tokens}${claims}`);
        }
        res.writeHead(404);
        res.end();
      } catch (e) {
        res.writeHead(500);
        res.end(String(e.message));
      }
    });
  });

  const api = {
    faults,
    stats,
    onClip: null,
    azureTier: '',
    get url() {
      const a = server.address();
      return a ? `http://127.0.0.1:${a.port}` : '';
    },
    listen(port = 0) {
      return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address().port)));
    },
    close() {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
  return api;
}

module.exports = { createFakeCloud, pseudoSpanish, parsePrompt, llmFix, LLM_FIXES, inspectWav };
