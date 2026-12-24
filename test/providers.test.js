/**
 * 翻译引擎的接口格式测试：在本机起一个"假的 DeepL / Claude / OpenAI 服务器"，
 * 检查请求的格式、上下文和术语表是否正确带上，以及出错时的自动处理。不需要联网、不花钱。
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const DeepLProvider = require('../translationProviders/deepl');
const ClaudeProvider = require('../translationProviders/claude');
const OpenAICompatibleProvider = require('../translationProviders/openai');
const { parseLlmOutput } = require('../translationProviders/prompt');
const { Glossary } = require('../lib/glossary');

const glossary = Glossary.load({
  glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
  correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
});
const quietLog = { log() {}, warn() {} };

function fakeServer(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        const rec = { method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null };
        requests.push(rec);
        const [status, payload, headers = {}] = handler(rec, requests);
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(payload === undefined ? '' : JSON.stringify(payload));
      });
    });
    server.listen(0, () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('DeepL：自动上传术语表，翻译时带上下文和术语表', async () => {
  const { server, requests, url } = await fakeServer((req) => {
    if (req.method === 'GET' && req.url === '/v2/glossaries') return [200, { glossaries: [{ glossary_id: 'old1', name: 'sermon-zh-es-000000000000' }] }];
    if (req.method === 'POST' && req.url === '/v2/glossaries') return [201, { glossary_id: 'g-123', name: req.body.name, ready: true, entry_count: 300 }];
    if (req.method === 'DELETE') return [204, undefined];
    if (req.url === '/v2/translate') return [200, { translations: [{ text: 'Emanuel, Dios con nosotros.' }] }];
    return [404, {}];
  });
  try {
    const p = new DeepLProvider({ apiKey: 'k:fx', apiUrl: `${url}/v2/translate`, glossary, log: quietLog });
    await p.init({ sourceLang: 'ZH', targetLang: 'ES' });
    assert.strictEqual(p.glossaryId, 'g-123');
    const create = requests.find((r) => r.method === 'POST' && r.url === '/v2/glossaries');
    assert.strictEqual(create.body.source_lang, 'zh');
    assert.strictEqual(create.body.target_lang, 'es');
    assert.ok(create.body.entries.includes('耶和华\tSeñor'));
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(requests.some((r) => r.method === 'DELETE' && r.url === '/v2/glossaries/old1'), '过时的术语表应被删除');

    const out = await p.translate('以马内利就是神与我们同在', 'ZH', 'ES', {
      context: { previous: [{ zh: '给他起名叫以马内利', es: '…' }], following: '所以我们不要怕' },
    });
    assert.strictEqual(out, 'Emanuel, Dios con nosotros.');
    const tr = requests.find((r) => r.url === '/v2/translate');
    assert.strictEqual(tr.headers.authorization, 'DeepL-Auth-Key k:fx');
    assert.deepStrictEqual(tr.body.text, ['以马内利就是神与我们同在']);
    assert.strictEqual(tr.body.glossary_id, 'g-123');
    assert.ok(tr.body.context.includes('给他起名叫以马内利') && tr.body.context.includes('所以我们不要怕'));
  } finally {
    server.close();
  }
});

/** 假的 DeepL 术语表接口：最多放 cap 个术语表，满了返回 456 "Too many glossaries"（和真的一样） */
function deeplGlossaryServer({ cap, existing }) {
  const store = new Map(existing.map((g) => [g.glossary_id, { ...g }]));
  let n = 0;
  return fakeServer((req) => {
    if (req.method === 'GET' && req.url === '/v2/glossaries') return [200, { glossaries: [...store.values()] }];
    if (req.method === 'DELETE') {
      const id = decodeURIComponent(req.url.split('/').pop());
      return store.delete(id) ? [204, undefined] : [404, { message: 'Glossary not found' }];
    }
    if (req.method === 'POST' && req.url === '/v2/glossaries') {
      if (store.size >= cap) return [456, { message: 'Too many glossaries' }];
      const g = { glossary_id: `new-${++n}`, name: req.body.name, ready: true, entry_count: 700 };
      store.set(g.glossary_id, g);
      return [201, g];
    }
    if (req.url === '/v2/translate') return [200, { translations: [{ text: 'Hola' }] }];
    return [404, {}];
  }).then((s) => ({ ...s, store }));
}

test('DeepL：账号里术语表满了（Too many glossaries）：先删掉这个程序以前上传的旧术语表再上传，别人建的不动', async () => {
  const old = (i, pair = 'zh-es') => ({ glossary_id: `old-${pair}-${i}`, name: `sermon-${pair}-${String(i).padStart(12, '0')}` });
  const other = (i) => ({ glossary_id: `other-${i}`, name: `我的术语表 ${i}` });
  // ① 满了，大部分是这个程序以前上传的（同一种语言）
  {
    const { server, url, store } = await deeplGlossaryServer({ cap: 5, existing: [old(1), old(2), old(3), old(4), other(1)] });
    try {
      const p = new DeepLProvider({ apiKey: 'k:fx', apiUrl: `${url}/v2/translate`, glossary, log: quietLog });
      await p.init({ sourceLang: 'ZH', targetLang: 'ES' });
      assert.ok(p.glossaryId && p.glossaryId.startsWith('new-'), `应该传上去了：${p.glossaryId}`);
      assert.deepStrictEqual([...store.keys()].sort(), ['other-1', p.glossaryId].sort(), '只删这个程序上传的，别人的留着');
    } finally {
      server.close();
    }
  }
  // ② 满了，同一种语言的旧表删完还是满（还有这个程序上传的别的语言的）：把这个程序上传的都删掉再试
  {
    const { server, url, store } = await deeplGlossaryServer({ cap: 3, existing: [old(1, 'zh-en'), old(2, 'zh-en'), other(1)] });
    try {
      const p = new DeepLProvider({ apiKey: 'k:fx', apiUrl: `${url}/v2/translate`, glossary, log: quietLog });
      await p.init({ sourceLang: 'ZH', targetLang: 'ES' });
      assert.ok(p.glossaryId && p.glossaryId.startsWith('new-'));
      assert.ok(store.has('other-1'));
    } finally {
      server.close();
    }
  }
  // ③ 满了，全是别人建的：不删，说清楚原因；翻译照常（只是不带术语表）
  {
    const { server, url, store } = await deeplGlossaryServer({ cap: 2, existing: [other(1), other(2)] });
    const warnings = [];
    try {
      const p = new DeepLProvider({ apiKey: 'k:fx', apiUrl: `${url}/v2/translate`, glossary, log: { log() {}, warn: (m) => warnings.push(m) } });
      await p.init({ sourceLang: 'ZH', targetLang: 'ES' });
      assert.strictEqual(p.glossaryId, null);
      assert.strictEqual(store.size, 2);
      assert.match(warnings.join('\n'), /满了.*2 个不是这个程序上传的.*翻译照常/s);
      assert.strictEqual(await p.translate('你好', 'ZH', 'ES', {}), 'Hola');
    } finally {
      server.close();
    }
  }
});

test('DeepL：账号不支持 custom_instructions 时自动去掉重试', async () => {
  const { server, requests, url } = await fakeServer((req) => {
    if (req.url === '/v2/translate') {
      if (req.body.custom_instructions) return [400, { message: 'custom_instructions not supported for this plan' }];
      return [200, { translations: [{ text: 'Hola' }] }];
    }
    return [404, {}];
  });
  try {
    const p = new DeepLProvider({ apiKey: 'k', apiUrl: `${url}/v2/translate`, glossary, useGlossary: false, customInstructions: true, log: quietLog });
    assert.strictEqual(await p.translate('你好', 'ZH', 'ES', {}), 'Hola');
    assert.strictEqual(requests.length, 2);
    assert.strictEqual(p.customInstructions, null);
  } finally {
    server.close();
  }
});

test('Claude：请求格式正确，能解析 JSON 回复（包括带代码块的）', async () => {
  const { server, requests, url } = await fakeServer(() => [200, {
    content: [{ type: 'text', text: '```json\n{"zh": "给他起名叫以马内利", "translation": "y llamará su nombre Emanuel"}\n```' }],
  }]);
  try {
    const p = new ClaudeProvider({ apiKey: 'sk-ant-test', apiUrl: `${url}/v1/messages` });
    const out = await p.translate('给他起名叫一马内力', 'ZH', 'ES', {
      context: { previous: [{ zh: '必有童女怀孕生子', es: 'la virgen concebirá y dará a luz un hijo' }], following: '', sermonInfo: '经文：以赛亚书7:14' },
      hints: [{ zh: '以马内利', es: 'Emanuel' }],
    });
    assert.deepStrictEqual(out, { text: 'y llamará su nombre Emanuel', source: '给他起名叫以马内利' });
    const req = requests[0];
    assert.strictEqual(req.headers['x-api-key'], 'sk-ant-test');
    assert.strictEqual(req.headers['anthropic-version'], '2023-06-01');
    assert.strictEqual(req.body.model, 'claude-haiku-4-5-20251001');
    assert.ok(req.body.system.includes('Nueva Versión Internacional') && !req.body.system.includes('Reina-Valera'));
    const user = req.body.messages[0].content;
    assert.ok(user.includes('以马内利 = Emanuel') && user.includes('以赛亚书7:14') && user.includes('必有童女怀孕生子'));
  } finally {
    server.close();
  }
});

test('OpenAI 兼容接口：模型不接受 temperature 时自动去掉重试', async () => {
  const { server, requests, url } = await fakeServer((req) => {
    if (req.body.temperature !== undefined) return [400, { error: { message: "Unsupported value: 'temperature'" } }];
    return [200, { choices: [{ message: { content: '{"zh":"阿们","translation":"Amén"}' } }] }];
  });
  try {
    const p = new OpenAICompatibleProvider({ apiKey: 'k', baseUrl: `${url}/v1`, model: 'some-model' });
    assert.deepStrictEqual(await p.translate('阿们', 'ZH', 'ES', {}), { text: 'Amén', source: '阿们' });
    assert.strictEqual(requests.length, 2);
    assert.strictEqual(requests[1].url, '/v1/chat/completions');
    assert.strictEqual(requests[1].headers.authorization, 'Bearer k');
  } finally {
    server.close();
  }
});

test('解析模型回复：各种格式都能拿到译文，解释性的中文回复不会被投到大屏', () => {
  assert.strictEqual(parseLlmOutput('{"zh":"你好","translation":"Hola"}').text, 'Hola');
  assert.strictEqual(parseLlmOutput('Claro: {"zh":"你好","es":"Hola"} ').text, 'Hola');
  assert.strictEqual(parseLlmOutput('{"zh":"嗯","translation":""}').text, '');
  assert.strictEqual(parseLlmOutput('{"zh": "他说\\"来\\"", "translation": "Dijo: \\"ven\\"" ,}').text, 'Dijo: "ven"');
  assert.strictEqual(parseLlmOutput('Dios es amor.').text, 'Dios es amor.');
  assert.throws(() => parseLlmOutput('这句话的意思是神爱我们，翻译成西班牙语就是……'));
});

test('DeepL：请求太频繁（429）时稍等自动重试，不直接报错', async () => {
  let n = 0;
  const { server, requests, url } = await fakeServer((req) => {
    if (req.url === '/v2/translate') {
      n++;
      if (n <= 2) return [429, { message: 'Too many requests' }];
      return [200, { translations: [{ text: 'Hoy estamos en Efesios 5.' }] }];
    }
    return [404, {}];
  });
  try {
    const p = new DeepLProvider({ apiKey: 'k:fx', apiUrl: `${url}/v2/translate`, glossary: null, useGlossary: false, retry: { baseDelayMs: 20, budgetMs: 2000 }, log: quietLog });
    const out = await p.translate('今天是从以弗所书的第五章，好，', 'ZH', 'ES');
    assert.strictEqual(out, 'Hoy estamos en Efesios 5.');
    assert.strictEqual(requests.filter((r) => r.url === '/v2/translate').length, 3);
    // 口语清理："好，"这种口头禅不交给 DeepL
    assert.deepStrictEqual(requests[0].body.text, ['今天是从以弗所书的第五章，']);
  } finally {
    server.close();
  }
});

test('DeepL：一直 429 时在时间预算内放弃，交给备用引擎；额度用完（456）给出明确提示', async () => {
  const { server, url } = await fakeServer((req) => {
    if (req.url === '/v2/translate') return req.body.text[0].includes('额度') ? [456, { message: 'Quota exceeded' }] : [429, {}];
    return [404, {}];
  });
  try {
    const p = new DeepLProvider({ apiKey: 'k:fx', apiUrl: `${url}/v2/translate`, glossary: null, useGlossary: false, retry: { baseDelayMs: 50, budgetMs: 300 }, log: quietLog });
    const t0 = Date.now();
    await assert.rejects(() => p.translate('你好', 'ZH', 'ES'), /429/);
    assert.ok(Date.now() - t0 < 1500, '不能无限等下去');
    await assert.rejects(() => p.translate('测试额度', 'ZH', 'ES'), /456.*额度/);
  } finally {
    server.close();
  }
});

test('Claude：服务器忙（529）时自动重试', async () => {
  let n = 0;
  const { server, url } = await fakeServer(() => {
    n++;
    if (n === 1) return [529, { type: 'error', error: { type: 'overloaded_error' } }];
    return [200, { content: [{ type: 'text', text: '{"zh":"你好","translation":"Hola"}' }] }];
  });
  try {
    const p = new ClaudeProvider({ apiKey: 'sk-test', apiUrl: `${url}/v1/messages`, retry: { baseDelayMs: 20, budgetMs: 2000 } });
    const out = await p.translate('你好', 'ZH', 'ES', { context: {} });
    assert.strictEqual(out.text, 'Hola');
    assert.strictEqual(n, 2);
  } finally {
    server.close();
  }
});

// ---------------- Gemini ----------------
const GeminiProvider = require('../translationProviders/gemini');

function geminiReply(obj, extra = {}) {
  return { candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(obj) }] }, finishReason: 'STOP', ...extra }] };
}

test('Gemini：请求格式（系统提示、上下文、JSON 输出、最低思考级别、不拦截）', async () => {
  const { server, requests, url } = await fakeServer(() => [200, geminiReply({ zh: '所以主说', translation: 'Por eso dice el Señor' })]);
  try {
    const p = new GeminiProvider({ apiKey: 'g-key', apiUrl: url, log: quietLog });
    const out = await p.translate('水主说', 'ZH', 'ES', {
      context: { previous: [{ zh: '因为一切能显明的就是光', es: 'porque la luz es lo que todo lo manifiesta' }], following: '你这睡着的人', sermonInfo: '经文：以弗所书 5:6-14' },
      hints: [{ zh: '以弗所书', es: 'Efesios' }],
    });
    assert.deepStrictEqual(out, { text: 'Por eso dice el Señor', source: '所以主说' });
    const r = requests[0];
    assert.strictEqual(r.url, '/models/gemini-3.5-flash-lite:generateContent');
    assert.strictEqual(r.headers['x-goog-api-key'], 'g-key');
    assert.ok(r.body.systemInstruction.parts[0].text.includes('live interpreter'));
    const user = r.body.contents[0].parts[0].text;
    assert.ok(user.includes('以弗所书 5:6-14') && user.includes('因为一切能显明的就是光') && user.includes('你这睡着的人') && user.includes('以弗所书 = Efesios'));
    assert.strictEqual(r.body.generationConfig.responseMimeType, 'application/json');
    assert.deepStrictEqual(r.body.generationConfig.thinkingConfig, { thinkingLevel: 'minimal' });
    assert.strictEqual(r.body.generationConfig.temperature, undefined, 'Gemini 3 默认不改温度');
    assert.ok(r.body.safetySettings.every((s) => s.threshold === 'BLOCK_NONE'));
  } finally {
    server.close();
  }
});

test('Gemini：模型不支持 minimal / 不支持 schema 时自动调整重试，并且记住', async () => {
  const { server, requests, url } = await fakeServer((req) => {
    const g = req.body.generationConfig;
    if (g.thinkingConfig && g.thinkingConfig.thinkingLevel === 'minimal') return [400, { error: { code: 400, message: 'Thinking level "minimal" is not supported for this model.' } }];
    if (g.responseSchema) return [400, { error: { code: 400, message: 'Unknown name "propertyOrdering" at generation_config.response_schema' } }];
    return [200, geminiReply({ zh: '好', translation: 'Bien' })];
  });
  try {
    const p = new GeminiProvider({ apiKey: 'k', apiUrl: url, model: 'gemini-3.8-flash', log: quietLog });
    const a = await p.translate('好', 'ZH', 'ES', {});
    assert.strictEqual(a.text, 'Bien');
    assert.strictEqual(requests.length, 3);
    assert.deepStrictEqual(requests[2].body.generationConfig.thinkingConfig, { thinkingLevel: 'low' });
    await p.translate('好', 'ZH', 'ES', {});
    assert.strictEqual(requests.length, 4, '第二次直接用调整后的参数，不再试错');
  } finally {
    server.close();
  }
});

test('Gemini：设置了优先处理（GEMINI_SERVICE_TIER=priority）时请求带上 service_tier，回复头里实际用的档位记下来', async () => {
  const { server, requests, url } = await fakeServer((req) => [200, geminiReply({ zh: '好', translation: 'Bien' }), { 'x-gemini-service-tier': req.body.service_tier === 'priority' ? 'priority' : 'standard' }]);
  try {
    const p = new GeminiProvider({ apiKey: 'k', apiUrl: url, serviceTier: 'priority', log: quietLog });
    const a = await p.translate('好', 'ZH', 'ES', {});
    assert.strictEqual(requests[0].body.service_tier, 'priority');
    assert.strictEqual(a.tier, 'priority');
    const plain = new GeminiProvider({ apiKey: 'k', apiUrl: url, log: quietLog });
    const b = await plain.translate('好', 'ZH', 'ES', {});
    assert.strictEqual(requests[1].body.service_tier, undefined, '没设置时不发送');
    assert.strictEqual(b.tier, 'standard');
  } finally {
    server.close();
  }
});

test('Gemini：账号还不能用优先处理（400）→ 自动去掉 service_tier 重试，以后不再带，并提示一次', async () => {
  const { server, requests, url } = await fakeServer((req) => {
    if (req.body.service_tier) return [400, { error: { code: 400, message: 'service_tier "priority" is not available for this project tier.' } }];
    return [200, geminiReply({ zh: '好', translation: 'Bien' })];
  });
  const warnings = [];
  try {
    const p = new GeminiProvider({ apiKey: 'k', apiUrl: url, serviceTier: 'priority', log: { log() {}, warn: (m) => warnings.push(m) } });
    const a = await p.translate('好', 'ZH', 'ES', {});
    assert.strictEqual(a.text, 'Bien');
    assert.strictEqual(requests.length, 2);
    assert.strictEqual(requests[1].body.service_tier, undefined);
    await p.translate('好', 'ZH', 'ES', {});
    assert.strictEqual(requests.length, 3, '第二次直接不带，不再试错');
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /Tier 2/);
  } finally {
    server.close();
  }
});

test('Gemini：被拦截、空回复、key 不对、限流都给出看得懂的错误', async () => {
  let mode = 'blocked';
  const { server, url } = await fakeServer(() => {
    if (mode === 'blocked') return [200, { promptFeedback: { blockReason: 'SAFETY' } }];
    if (mode === 'empty') return [200, { candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }] }];
    if (mode === 'thought-only') return [200, { candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: '{"zh":"阿们","translation":"Amén"}' }] } }] }];
    if (mode === 'badkey') return [400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.' } }];
    return [429, { error: { code: 429, message: 'Resource has been exhausted' } }];
  });
  try {
    const p = new GeminiProvider({ apiKey: 'k', apiUrl: url, log: quietLog, retry: { retries: 0 } });
    await assert.rejects(p.translate('x', 'ZH', 'ES', {}), /拦下了这一段（SAFETY）/);
    mode = 'empty';
    await assert.rejects(p.translate('x', 'ZH', 'ES', {}), /空内容（MAX_TOKENS）/);
    mode = 'thought-only';
    assert.strictEqual((await p.translate('阿们', 'ZH', 'ES', {})).text, 'Amén', '思考过程不能当成译文');
    mode = 'badkey';
    await assert.rejects(p.translate('x', 'ZH', 'ES', {}), /GEMINI_API_KEY/);
    mode = 'limit';
    await assert.rejects(p.translate('x', 'ZH', 'ES', {}), /429.*付费/);
  } finally {
    server.close();
  }
});

test('Gemini：429 时说清楚是每天还是每分钟的免费额度用完了', async () => {
  const { server, url } = await fakeServer(() => [429, { error: { code: 429, message: 'You exceeded your current quota', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }] }] } }]);
  try {
    const p = new GeminiProvider({ apiKey: 'k', apiUrl: url, log: quietLog, retry: { retries: 0 } });
    await assert.rejects(p.translate('x', 'ZH', 'ES', {}), /429）（每天最多 20 次/);
  } finally {
    server.close();
  }
});

test('Gemini：预付费额度用完（402）说清楚要充值；讲章预译用的 complete 也一样', async () => {
  const { server, url } = await fakeServer(() => [402, { error: { code: 402, message: 'Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing.' } }]);
  try {
    const p = new GeminiProvider({ apiKey: 'k', apiUrl: url, log: quietLog, retry: { retries: 0 } });
    await assert.rejects(p.translate('x', 'ZH', 'ES', {}), /预付费额度用完了（402）.*充值/);
    await assert.rejects(p.complete({ system: 's', user: 'u' }), /预付费额度用完了（402）/);
  } finally {
    server.close();
  }
});

test('Gemini：记下这次开机以来用了多少（请求次数、输入 / 输出 token，输出包括思考用掉的）（4.10）', async () => {
  const { server, url } = await fakeServer(() => [200, { ...geminiReply({ zh: '主说', translation: 'Dice el Señor' }), usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 30, thoughtsTokenCount: 12 } }]);
  try {
    const p = new GeminiProvider({ apiKey: 'g-key', apiUrl: url, log: quietLog });
    await p.translate('主说', 'ZH', 'ES', {});
    await p.translate('主说', 'ZH', 'ES', {});
    assert.strictEqual(p.usage.requests, 2);
    assert.strictEqual(p.usage.inputTokens, 2400);
    assert.strictEqual(p.usage.outputTokens, 84);
  } finally {
    server.close();
  }
});

// ---------------- 4.14：网络抖一下、额度用完说得明白 ----------------

test('4.14 连接突然断了：马上再试一次，不算翻译失败；一直不通时说"网络不通"，不拖时间', async () => {
  const { fetchWithRetry } = require('../lib/retry');
  let n = 0;
  const server = http.createServer((req, res) => {
    n++;
    if (n === 1) return req.socket.destroy(); // 第一次：对方把连接断了
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify(geminiReply({ zh: '你好', translation: 'Hola' })));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const p = new GeminiProvider({ apiKey: 'k', apiUrl: `http://127.0.0.1:${port}`, log: quietLog });
    const t0 = Date.now();
    assert.strictEqual((await p.translate('你好', 'ZH', 'ES', { context: {} })).text, 'Hola');
    assert.strictEqual(n, 2);
    assert.ok(Date.now() - t0 < 700, `${Date.now() - t0}`);
  } finally {
    server.close();
    server.closeAllConnections(); // Node 18 的 close() 不关空闲的连接，下面那次请求会用上它
  }
  const t1 = Date.now();
  await assert.rejects(() => fetchWithRetry(() => fetch(`http://127.0.0.1:${port}/`)), /网络不通（ECONNREFUSED）/);
  assert.ok(Date.now() - t1 < 1500);
  // 超时取消的不算网络问题，不再试
  const c = new AbortController();
  let calls = 0;
  const waiting = fetchWithRetry(() => { calls++; return fetch('http://127.0.0.1:9/', { signal: AbortSignal.abort() }); }, { signal: c.signal });
  await assert.rejects(waiting, /abort/i);
  assert.strictEqual(calls, 1);
});

test('4.14 OpenAI、Claude 额度用完：说"额度用完了"，当作"再试也没用"（OpenAI 回的也是 429，和请求太频繁分开）', async () => {
  const { isFatalError, isRateLimitError } = require('../lib/translator');
  const replies = {
    quota: [429, { error: { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' } }],
    busy: [429, { error: { message: 'Rate limit reached', code: 'rate_limit_exceeded' } }],
    credit: [400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the API.' } }],
    key: [401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }],
    gone: [404, { error: { code: 404, message: 'models/old-model is not found for API version v1beta, or is not supported for generateContent.' } }],
  };
  let kind;
  const { server, url } = await fakeServer(() => replies[kind]);
  const errOf = async (p, k) => {
    kind = k;
    try {
      await p.translate('你好', 'ZH', 'ES', { context: {} });
    } catch (e) {
      return e;
    }
    return null;
  };
  try {
    const openai = new OpenAICompatibleProvider({ apiKey: 'k', baseUrl: url, model: 'm', retry: { retries: 0 } });
    const claude = new ClaudeProvider({ apiKey: 'k', apiUrl: `${url}/v1/messages`, retry: { retries: 0 } });
    const quota = await errOf(openai, 'quota');
    assert.match(quota.message, /额度用完了/);
    assert.deepStrictEqual([isFatalError(quota), isRateLimitError(quota)], [true, false]);
    const busy = await errOf(openai, 'busy');
    assert.deepStrictEqual([isFatalError(busy), isRateLimitError(busy)], [false, true]);
    const credit = await errOf(claude, 'credit');
    assert.match(credit.message, /额度用完了/);
    assert.strictEqual(isFatalError(credit), true);
    assert.strictEqual(isFatalError(await errOf(claude, 'key')), true);
    // 型号到期停用了：每一家都说"找不到模型"、写着改 .env 的哪一项，也不再一次一次白等
    const gemini = new GeminiProvider({ apiKey: 'k', apiUrl: url, model: 'old-model', retry: { retries: 0 } });
    for (const [p, key] of [[gemini, /GEMINI_MODEL/], [claude, /CLAUDE_MODEL/], [openai, /OPENAI_MODEL/]]) {
      const gone = await errOf(p, 'gone');
      assert.match(gone.message, /找不到模型/);
      assert.match(gone.message, key);
      assert.deepStrictEqual([isFatalError(gone), isRateLimitError(gone)], [true, false]);
    }
  } finally {
    server.close();
  }
  // Gemini 免费版今天的次数用完了：也是 429，但等 20 秒不会好
  assert.strictEqual(isFatalError(new Error('Gemini 请求太频繁或额度用完（429）（每天最多 200 次：PerDay）')), true);
  assert.strictEqual(isFatalError(new Error('Gemini 请求太频繁或额度用完（429）（每分钟最多 15 次：PerMinute）')), false);
});
