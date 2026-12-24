require('./lib/loadEnv').loadEnv(__dirname);
const express = require('express');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const { createTranslationProvider } = require('./translationProviders');
const { loadConfig, definedOnly } = require('./lib/config');
const { Glossary } = require('./lib/glossary');
const { Pipeline } = require('./lib/pipeline');
const { Translator } = require('./lib/translator');
const { SessionLog } = require('./lib/sessionLog');
const { realClock } = require('./lib/clock');
const { createPunctuator } = require('./lib/punctuator');
const { AzureTokenIssuer, buildPhraseList } = require('./lib/azureSpeech');
const { AzureHours, tierOf } = require('./lib/azureHours');
const { Preflight } = require('./lib/preflight');
const { ManuscriptPrep } = require('./lib/manuscriptPrep');
const { loadBible } = require('./lib/bible');
const { learnFromLogs, learnedPhrases, readLearnedPairs, createWordCheck } = require('./lib/learn');
const { loadMishearing, readMishearingTable, parseCommonWords } = require('./lib/mishearing');
const { spanishBible, glossaryFiles } = require('./lib/spanishBible');
const { createAccess } = require('./lib/access');
const { openUrl } = require('./lib/openUrl');
const { relayConsole } = require('./lib/consoleRelay');
const { readText } = require('./lib/readText');
const { OverlayLauncher, isSameMachine } = require('./lib/overlayLauncher');
const { APP_FILES: OVERLAY_APP_FILES, APP_DIR: OVERLAY_APP_DIR, serverFromHost, macOverlayScript } = require('./lib/overlayRemote');
const { AudioTap } = require('./lib/audioTap');
const { usageCost, usageText } = require('./lib/usage');

/**
 * 服务器：接收控制端的语音识别结果 → 断句 → 纠错 → 翻译 → 按顺序推给大屏。
 *
 * 三种页面：
 *   capture.html  控制端（Chrome，负责语音识别——Azure 或 Chrome 自带；也显示识别和翻译记录）
 *   display.html  大屏（只显示译文）
 *   index.html    首页（显示本机局域网地址，方便在另一台电脑上打开）
 */

const cfg = loadConfig();
// 每次启动服务器都不一样：字幕编号会从 1 重新开始，页面据此知道"服务器重启过了"
const BOOT_ID = Math.random().toString(36).slice(2, 10);
const APP_VERSION = require('./package.json').version;
// 会众用哪一本西语圣经（.env 的 SPANISH_BIBLE，默认 NVI），术语表、纠错表是哪几个文件
const bibleVersion = spanishBible();
const termFiles = glossaryFiles(cfg.dataDir, bibleVersion);
const paths = {
  sermonInfo: path.join(cfg.dataDir, 'sermon-info.txt'),
  passage: path.join(cfg.dataDir, 'sermon-passage.json'),
  manuscript: path.join(cfg.dataDir, 'manuscript.txt'),
  manuscriptEs: path.join(cfg.dataDir, 'manuscript-es.json'),
  learned: path.join(cfg.dataDir, 'learned-phrases.txt'),
  mishearings: path.join(cfg.dataDir, 'mishearings.txt'),
  myMishearings: path.join(cfg.dataDir, 'my-mishearings.txt'),
  learnedPairs: path.join(cfg.dataDir, 'learned-mishearings.txt'),
  common: path.join(cfg.dataDir, 'common-words.txt'),
  azureHours: path.join(cfg.dataDir, 'azure-hours.json'),
};

const glossary = Glossary.load(termFiles);
let sermonInfo = readText(paths.sermonInfo);
// 今日讲道信息是什么时候保存的（4.9）：隔了好几天还是上一次的，开始识别时提醒一下——
// 旧的经文、人名会让系统把今天的话往上周的内容上纠，翻译引擎拿到的背景也是错的
let sermonInfoSavedAt = 0;
try {
  sermonInfoSavedAt = sermonInfo.trim() ? fs.statSync(paths.sermonInfo).mtimeMs : 0;
} catch {
  sermonInfoSavedAt = 0;
}
const sermonInfoAgeDays = () => (sermonInfo.trim() && sermonInfoSavedAt ? Math.floor((Date.now() - sermonInfoSavedAt) / 86400000) : 0);
// 控制端选的"今天讲的经文"（4.13）：{ book: '士师记', spec: '6:1-16'（可以不写）, savedAt }。选了书卷就一直有效，讲一个系列不用每周重选
let sermonPassage = readPassage();
/** 章节是几天前写的（只选了书卷、没写章节的不算旧） */
const passageAgeDays = () => (sermonPassage.book && sermonPassage.spec && sermonPassage.savedAt ? Math.floor((Date.now() - sermonPassage.savedAt) / 86400000) : 0);
let manuscriptText = readText(paths.manuscript);

let primary;
let fallback = null;
try {
  primary = createTranslationProvider(cfg.provider, { glossary, clock: realClock });
} catch (err) {
  console.error(`初始化翻译引擎失败: ${err.message}`);
  if (!fs.existsSync(path.join(__dirname, '.env'))) console.error('这个文件夹里还没有 .env：把 .env.example 复制一份，改名为 .env，填上自己的 key，再运行 npm start。');
  console.error('只是想先看看样子（不需要 key）：npm run demo');
  process.exit(1);
}
if (cfg.fallback && cfg.fallback !== 'none') {
  try {
    fallback = createTranslationProvider(cfg.fallback, { glossary, clock: realClock });
  } catch (err) {
    console.warn(`[备用翻译引擎] ${cfg.fallback} 初始化失败，本次不使用备用引擎: ${err.message}`);
  }
}

const translator = new Translator({
  primary,
  fallback,
  clock: realClock,
  timeoutMs: cfg.timeoutMs,
  fallbackTimeoutMs: cfg.fallbackTimeoutMs,
  hedgeAfterMs: cfg.hedgeAfterMs,
  audioExtraMs: cfg.mixed.audioExtraMs,
  sourceLang: cfg.sourceLang,
  targetLang: cfg.targetLang,
});
// 中西文混合讲道（4.9）：控制端把讲员的声音也发一份过来，留着最近两分钟的（见 lib/audioTap.js）
const audioTap = new AudioTap();
// 讲章预译：用主翻译引擎（或者备用引擎里能做的那一个）在后台把讲章预先翻好；MANUSCRIPT_MODEL 可以另外指定模型
// 整本和合本：后台载入（第一次约 5 秒，之后用 data/.cache 里的缓存），载入好之前只用讲道信息、讲章里的经文
const bibleIndex = cfg.bible ? loadBible({ dataDir: cfg.dataDir }) : null;
const prep = new ManuscriptPrep({
  provider: createPrepProvider(),
  file: paths.manuscriptEs,
  bible: bibleIndex,
  isBusy: () => Boolean(activeCapture && Date.now() - activeCapture.lastAt < 15000),
});
// 可选的标点模型：没装也没关系，断句会退回"按关键词找断点"
const punctuator = cfg.punctuation ? createPunctuator({ modelDir: cfg.punctModelDir }) : null;
// 可能听错的词（4.12）：翻译时提醒翻译引擎（"写了"可能是"喜乐"），由它按上下文决定。MISHEARINGS=off 可以关掉
const mishearing = cfg.mishearings ? loadMishearing({ dataDir: cfg.dataDir, glossary, clock: realClock }) : null;
const mishearProblems = [];
readMishearingTable(cfg.dataDir, mishearProblems);
const pipeline = new Pipeline({
  clock: realClock,
  glossary,
  translator,
  segmenterConfig: definedOnly(cfg.segmenter),
  minGapMs: cfg.minGapMs,
  catchUpGapMs: cfg.catchUpGapMs,
  speculate: cfg.speculate,
  sermonInfo,
  passage: sermonPassage,
  manuscript: manuscriptText,
  manuscriptTranslations: prep.lines,
  manuscriptSolo: prep.solo,
  punctuate: punctuator ? (text) => punctuator.marks(text) : null,
  bible: bibleIndex,
  mixed: cfg.mixed.mode,
  audioTap,
  mixedConfig: definedOnly(cfg.mixed.clip),
  mishearing,
  // 每次请求都有超时，最多两轮（提前翻译的那次失败了再翻一次）；这么久还没着落，就当失败，后面的字幕接着走
  stuckMs: 2 * (cfg.timeoutMs + cfg.mixed.audioExtraMs + cfg.fallbackTimeoutMs) + 5000,
});
pipeline.setAsrEngine(cfg.asr.engine, cfg.segmenterProfiles);
const azure = new AzureTokenIssuer(cfg.asr.azure);
let azureHours = null; // 这个月 Azure 用了多久（免费层每月 5 小时，见 lib/azureHours.js）：启动以后才算，不耽误启动
let azureTier = ''; // 'free' | 'standard' | ''（还不知道）
const log = new SessionLog({ dir: cfg.logDir, logAsr: cfg.logAsr });
// 以前讲道时识别错、被翻译引擎改对的词：加进 Azure 热词（data/learned-phrases.txt）。
// 启动时把还没学过的讲道记录学一遍（要等和合本载入好，用来判断改得靠不靠得住）
// 学到的热词只用靠得住的（完整的词，见 lib/learn.js 的 createWordCheck）；和合本载入好以前先用术语表判断
let wordCheck = createWordCheck({ glossary });
const loadLearned = () => learnedPhrases(paths.learned, (w) => wordCheck.isWord(w));
let learned = loadLearned();
Promise.resolve(bibleIndex ? bibleIndex.load() : null)
  .then(() => {
    wordCheck = createWordCheck({ bible: bibleIndex, glossary });
    learned = loadLearned();
    pipeline.refreshPassage(); // 和合本载入好了：控制端选的那几节现在查得到了
    if (bibleIndex) broadcastStatus();
    const r = learnFromLogs({
      logDir: cfg.logDir,
      dataDir: cfg.dataDir,
      bible: bibleIndex,
      glossary,
      common: mishearing ? mishearing.common : null,
      skip: log.paths ? [path.basename(log.paths.segments)] : [],
    });
    if (r && r.addedPairs && mishearing) mishearing.setLearned([...readLearnedPairs(paths.learnedPairs).values()]);
    if (r && r.added) {
      learned = loadLearned();
      broadcastStatus();
    }
  })
  .catch((e) => console.warn(`[学习] ${e.message}`));
fs.watchFile(paths.learned, { interval: 3000 }, (cur, prev) => {
  if (cur.mtimeMs === prev.mtimeMs) return;
  learned = loadLearned();
  broadcastStatus();
});
// 可能听错的词、日常用词：保存后立即生效（和纠错表一样）
for (const [file, apply] of [
  [paths.mishearings, () => mishearing.setTable(readMishearingTable(cfg.dataDir))],
  [paths.myMishearings, () => {
    const problems = [];
    mishearing.setTable(readMishearingTable(cfg.dataDir, problems));
    reportProblems(problems, true);
  }],
  [paths.learnedPairs, () => mishearing.setLearned([...readLearnedPairs(paths.learnedPairs).values()])],
  [paths.common, () => mishearing.setCommon(parseCommonWords(readText(paths.common)))],
]) {
  if (!mishearing) continue;
  fs.watchFile(file, { interval: 3000 }, (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs) return;
    try {
      apply();
    } catch (e) {
      console.warn(`[可能听错的词] ${path.basename(file)} 重新读取失败: ${e.message}`);
    }
  });
}
setInterval(() => pipeline.tick(), 150);
let activeCapture = null; // { sessionId, lastAt } 正在识别的那台设备
let captionsShown = 0; // 这次开机以来上了大屏的字幕数（和请求次数一起看，知道每条字幕翻了几次）
let engineTrouble = null; // 主翻译引擎额度用完 / key 不对 / 模型停用：{ kind: 'quota' | 'key' | 'model', engine, fallback, message, since, fallbacks }（见 noteEngineTrouble）

function createPrepProvider() {
  if (/^(0|false|no|off)$/i.test(String(process.env.MANUSCRIPT_PREP || 'on'))) return null;
  const candidates = [[cfg.provider, primary], [cfg.fallback, fallback]].filter(([, p]) => p && typeof p.complete === 'function');
  if (!candidates.length) return null;
  const [name, p] = candidates[0];
  if (!process.env.MANUSCRIPT_MODEL) return p;
  try {
    return createTranslationProvider(name, { glossary, clock: realClock, overrides: { model: process.env.MANUSCRIPT_MODEL } });
  } catch (e) {
    console.warn(`[讲章预译] MANUSCRIPT_MODEL 设置有问题，改用翻译引擎本身的模型: ${e.message}`);
    return p;
  }
}

/** 讲章换了（或者服务器刚启动、有讲章但还没翻完）：在后台预译 */
function startPrep() {
  if (!pipeline.manuscript.active) {
    prep.stop();
    return;
  }
  prep.start(pipeline.manuscript, { sermonInfo }).catch((e) => console.warn(`[讲章预译] ${e.message}`));
}

let prepStatusTimer = null;
prep.on('progress', (st, lines, solo) => {
  if (lines) pipeline.setManuscriptTranslations(lines, solo);
  if (!st.running && st.total) console.log(`[讲章预译] ${st.done}/${st.total} 句已有西语${st.error ? `（${st.error}）` : ''}`);
  // 控制端的进度最多每 2 秒更新一次
  if (prepStatusTimer) return;
  prepStatusTimer = setTimeout(() => {
    prepStatusTimer = null;
    broadcastStatus();
  }, st.running ? 2000 : 50);
});
startPrep();

function initProviders() {
  for (const p of [primary, fallback].filter(Boolean)) {
    Promise.resolve(p.init({ sourceLang: cfg.sourceLang, targetLang: cfg.targetLang })).catch((e) =>
      console.warn(`[${p.name}] 初始化时出错: ${e.message}`),
    );
  }
}
initProviders();

// 术语表/纠错表（和自己教会的 my-terms.tsv、my-corrections.txt）被修改后自动重新读取：讲道当中也可以随时补充，保存即生效
for (const file of Object.values(termFiles).filter(Boolean)) {
  fs.watchFile(file, { interval: 2000 }, (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs) return;
    try {
      glossary.reload(termFiles);
      pipeline.setSermonInfo(sermonInfo);
      console.log(`[术语表] 已重新读取：${glossary.entries.length} 个术语，${(glossary.corrections.length + (glossary.patterns || []).length)} 条纠错`);
      reportProblems(glossary.problems, true);
      initProviders();
      broadcastStatus();
    } catch (e) {
      console.warn(`[术语表] 重新读取失败: ${e.message}`);
    }
  });
}

// ---------------- 网页 ----------------

const app = express();
const access = createAccess({ controlLocalOnly: cfg.controlLocalOnly });
const CONTROL_DENIED = '控制端只能在服务器那台电脑上用（.env 里写了 CONTROL_LOCAL_ONLY=on）。这台设备可以看字幕：打开首页，点「看字幕」。';
app.use(express.static(path.join(__dirname, 'public')));
app.get('/api/status', (req, res) => {
  const st = { ...statusPayload(), controlLocalOnly: access.controlLocalOnly };
  if (access.mayControl(req.socket.remoteAddress)) return res.json(st);
  // 不能当控制端的设备：只给首页要用的那几项
  res.json(Object.fromEntries(['type', 'version', 'lan', 'translator', 'spanishBible', 'bible', 'controlLocalOnly'].map((k) => [k, st[k]]).concat([['asr', { azure: st.asr.azure }]])));
});
// Azure 临时令牌（10 分钟有效）：控制端网页用它直接连 Azure 识别，API key 本身不离开这台电脑
app.get('/api/azure-token', async (req, res) => {
  if (!access.mayControl(req.socket.remoteAddress)) return res.status(403).json({ error: CONTROL_DENIED });
  try {
    const { token, region, expiresAt } = await azure.getToken();
    azureTier = tierOf(token) || azureTier;
    if (azureHours) azureHours.tick(); // 只有正在识别的控制端会来换令牌
    res.set('Cache-Control', 'no-store').json({ token, region, expiresAt });
  } catch (e) {
    res.status(azure.configured ? 502 : 501).json({ error: e.message });
  }
});
// 字幕浮窗（overlay/ 里的桌面小程序：半透明、可以调透明度、永远在最上层）：大屏网页或控制端点「小窗」，
// 在服务器这台电脑上打开。第一次要下载小窗程序（约 100MB），进度从这里查
const overlay = new OverlayLauncher({ root: __dirname, serverUrl: `http://localhost:${cfg.port}` });
const overlayInfo = (req) => ({ ...overlay.status(), local: isSameMachine(req.socket.remoteAddress), connected: overlayCount(), fullConnected: fullCount() });
/** 连着的全屏字幕（4.11）有几个 */
const fullCount = () => countDisplays((c) => c.kind === 'full');
app.get('/api/overlay', (req, res) => res.set('Cache-Control', 'no-store').json(overlayInfo(req)));
app.post('/api/overlay/open', (req, res) => {
  if (!access.mayControl(req.socket.remoteAddress)) return res.status(403).json({ error: CONTROL_DENIED });
  // ?mode=full：全屏字幕（4.11，放在这台电脑的第二个屏幕上）；不写：字幕浮窗
  overlay.open({ full: req.query.mode === 'full' });
  res.set('Cache-Control', 'no-store').json(overlayInfo(req));
});
// 4.8.1：大屏网页开在另一台 Mac 上（服务器在这台电脑上）时，那台 Mac 的「终端」里运行
//   curl -fsSL http://这台电脑的地址:3000/overlay/mac | bash
// 就会在那台 Mac 上装好并打开字幕浮窗（不用装 Node.js、不用复制程序文件夹）。脚本见 overlay/mac-overlay.sh
app.get('/overlay/mac', (req, res) => {
  const server = serverFromHost(req.headers.host);
  if (!server) return res.status(400).type('text/plain').send('echo "服务器地址不对"\n');
  res.set('Cache-Control', 'no-store').type('text/plain; charset=utf-8').send(macOverlayScript(server));
});
// 浮窗程序的几个文件（上面那个脚本从这里取；只有这几个文件）
app.get('/overlay-app/:name', (req, res) => {
  if (!OVERLAY_APP_FILES.includes(req.params.name)) return res.status(404).end();
  res.set('Cache-Control', 'no-store').sendFile(path.join(OVERLAY_APP_DIR, req.params.name));
});
// 微软语音 SDK（浏览器版）：从本机 node_modules 提供，讲道现场不依赖外部 CDN
app.get('/vendor/speech-sdk.js', (req, res) => {
  try {
    res.sendFile(require.resolve('microsoft-cognitiveservices-speech-sdk/distrib/browser/microsoft.cognitiveservices.speech.sdk.bundle-min.js'));
  } catch {
    res.status(404).type('text/plain').send('没有安装 Azure 语音 SDK：在程序文件夹里运行 npm install');
  }
});

const server = http.createServer(app);
// 一条消息最大 4 MB（最大的正常消息是贴上的讲章，不到 1 MB）
const wss = new WebSocketServer({ server, maxPayload: 4 * 1024 * 1024, verifyClient: ({ req }) => access.sameOrigin(req) });
wss.on('error', () => {}); // 端口被占用之类的错误 ws 也会转一份到这里，没有人接就会当成意外错误；真正的处理在下面 server.on('error')

/** 本机的局域网地址。VirtualBox、WSL、VMware 之类的虚拟网卡地址别的电脑连不上，排除掉免得看错 */
function lanAddresses() {
  const VIRTUAL = /virtualbox|vbox|vmware|vmnet|vethernet|wsl|hyper-v|docker|loopback|utun|awdl|llw|bridge|tailscale|zerotier/i;
  // Windows 上虚拟网卡的名字常常只是"以太网 2"：再按网卡地址（VirtualBox 0a:00:27 / 08:00:27、VMware、Hyper-V、Docker）
  // 和 VirtualBox 默认的 192.168.56.x 认出来（别的电脑连不上这些地址）
  const VIRTUAL_MAC = /^(0a:00:27|08:00:27|00:50:56|00:0c:29|00:05:69|00:1c:14|00:15:5d|02:42)/i;
  const real = [];
  const other = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      const virtual = VIRTUAL.test(name) || VIRTUAL_MAC.test(a.mac || '') || /^192\.168\.56\./.test(a.address);
      (virtual ? other : real).push(a.address);
    }
  }
  return real.length ? real : other;
}

function statusPayload() {
  return {
    type: 'status',
    boot: BOOT_ID,
    version: APP_VERSION,
    translator: translator.describe(),
    glossaryTerms: glossary.entries.length,
    corrections: (glossary.corrections.length + (glossary.patterns || []).length),
    deeplGlossary: [primary, fallback].some((p) => p && p.glossaryId),
    punctuation: Boolean(punctuator),
    scripture: pipeline.passage.active ? pipeline.passage.passage.length : 0,
    bible: bibleIndex ? (bibleIndex.ready ? 'ready' : 'loading') : 'off',
    sermonInfo,
    sermonInfoAgeDays: sermonInfoAgeDays(),
    // 控制端选的"今天讲的经文"；found = 在和合本里找到了（章节写错了就找不到）
    passage: { book: sermonPassage.book, spec: sermonPassage.spec, ageDays: passageAgeDays(), found: pipeline.today.ref ? pipeline.today.ref.zh : '' },
    spanishBible: bibleVersion.id,
    ahead: cfg.ahead,
    // 今天讲的是哪卷书（4.10）：讲道信息里写了的，加上讲道里提到了好几次、念经文时认出来的
    hotBooks: glossary._hotBooks(pipeline._hotBooks()).map((b) => b.zh),
    // 主翻译引擎额度用完 / key 不对（4.10）：一直显示在控制端，恢复了才去掉
    engineTrouble,
    // 开始前的检查（4.14）：识别、翻译、备用翻译能不能用；Azure 免费层这个月用了多久
    checks: preflight.status(),
    azureFree: azureTier === 'free' && azureHours ? azureHours.status() : null,
    // 主翻译引擎这次开机以来用了多少（Gemini 才有）
    usage: primary && primary.usage ? { name: primary.name, ...primary.usage, captions: captionsShown, cost: usageCost(primary.usage) } : null,
    // 今天的经文（4.12）：讲道里念到过两次以上的那一段；它的短句加进了识别热词
    passages: pipeline.focusPassages(),
    manuscript: manuscriptStatus(),
    asr: asrStatus(),
    lan: lanAddresses().map((ip) => `http://${ip}:${cfg.port}`),
    displays: countDisplays(() => true),
    overlays: overlayCount(),
    // 4.11：连着的每一块大屏（控制端列出来，可以单独调字号、换屏幕）
    displayList: displayList(),
    // 大屏的网络（4.10.1）：最近断过线、或者字幕到大屏很慢时才有
    displayNet: displayNetStatus(),
  };
}

/** 讲章模式的状态（控制端显示）：多少字、多少句、引文几段、预译进度、讲到哪里 */
function manuscriptStatus() {
  const ms = pipeline.manuscript;
  if (!ms.active) return { active: false, prep: prep.status() };
  return { active: true, ...ms.stats(), prep: prep.status(), pos: ms.position() };
}

/** Azure 热词：今天的经文、学到的词、术语表（今天讲的那卷书的人名地名优先） */
function phraseList(max) {
  const hot = glossary._hotBooks(pipeline._hotBooks());
  return buildPhraseList({
    glossary,
    clauses: [...pipeline.passage.clauses(), ...pipeline.focusClauses()],
    extra: pipeline.manuscript.active ? pipeline.manuscript.keyTerms() : [],
    learned,
    books: hot.map((b) => b.zh),
    later: glossary.minorNames(hot),
    max,
  });
}

/** 控制端需要的识别设置：默认引擎、Azure 是否可用、识别参数、热词 */
function asrStatus() {
  const a = cfg.asr.azure;
  return {
    engine: cfg.asr.engine,
    azure: azure.configured,
    settings: {
      language: a.language,
      segmentation: a.segmentation,
      postProcessing: a.postProcessing,
      stablePartial: a.stablePartial,
      phraseWeight: a.phraseWeight,
      endpointId: a.endpointId || undefined,
    },
    // 讲员的语言（只说中文 / 中西文混合）：现在选的是哪个、翻译引擎能不能听声音
    mixed: { mode: pipeline.mixed, canHear: translator.supportsAudio(), translator: primary.name },
    phrases: a.phrases ? phraseList(a.phraseMax) : [],
  };
}

// ---------------- WebSocket ----------------

// 最近的字幕 [{ id, text, at }]，大屏连上来时补发（大屏按编号去掉已经显示过的）：
// · 刚打开的大屏、小窗（或者服务器重启以后重新连上）：补上最近 15 秒里的最后几条
// · 4.10.1：断线又连上的大屏会说自己最后显示到第几条：把它断线期间错过的都补上（3 分钟以内的，最多 30 条）。
//   有一次现场大屏那台电脑的网络断了 11 次、每次空白 15 秒到 1 分钟，以前只补最近 15 秒的 4 条，大约 30 条字幕一直没上大屏
let recentCaptions = [];
const REPLAY_MAX = 4;
const REPLAY_MS = 15000;
const RESUME_MS = Number(process.env.LIVESPEAK_RESUME_MS) || 180000; // （测试时可以改短：sim/netfault.js --extra）
const RESUME_MAX = 30;
const RECENT_KEEP = 80;
let lastCaptionId = 0; // 最后发出的字幕编号
let lastClearId = 0; // 最近一次"清空大屏"时已经发到第几条：断线期间有人点了清空，重连的大屏也要清掉
let clearsThisBoot = 0; // 这一次启动以后点过几次"清空大屏"（连过重启以前的服务器的大屏，屏幕上的旧字幕也要清掉）

function send(ws, payload) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

/** 记下这条字幕什么时候发给这个大屏的（大屏回报"收到了"时算网络花了多久） */
function trackSent(ws, id, at) {
  if (!ws.sentAt) return;
  ws.sentAt.set(id, at);
  if (ws.sentAt.size > 120) ws.sentAt.delete(ws.sentAt.keys().next().value);
}

/**
 * 大屏连上来：补发字幕（见 recentCaptions 上面的说明），记一笔。
 * msg = 大屏的 register：{ boot, lastId（最后显示到第几条）, gapMs（断线又连上时：空白了多久）, why（怎么发现断的） }
 */
function replayTo(ws, msg) {
  const now = Date.now();
  const since = Math.max(0, Math.floor(Number(msg.lastId) || 0));
  const resume = since > 0 && msg.boot === BOOT_ID;
  // 4.11：大屏以前连过别的（重启以前的）服务器：这一次启动以后的字幕它一条都没看过，也都补上（同样 3 分钟以内、最多 30 条）
  const restarted = Boolean(msg.boot) && msg.boot !== BOOT_ID;
  if ((resume && since <= lastClearId) || (restarted && clearsThisBoot > 0)) send(ws, { type: 'clear' });
  const list = resume
    ? recentCaptions.filter((c) => c.id > since && now - c.at < RESUME_MS).slice(-RESUME_MAX)
    : restarted
      ? recentCaptions.filter((c) => now - c.at < RESUME_MS).slice(-RESUME_MAX)
      : recentCaptions.filter((c) => now - c.at < REPLAY_MS).slice(-REPLAY_MAX);
  for (const c of list) {
    trackSent(ws, c.id, now);
    // at = 这条字幕本来是什么时候发出的：大屏只把最新的一条逐词出，更早的直接整块显示（4.11.1）
    send(ws, { type: 'caption', boot: BOOT_ID, id: c.id, text: c.text, replay: true, t: now, at: c.at - (c.lag || 0) });
  }
  const rec = { stage: 'open', display: ws.displayNo, overlay: ws.overlay || undefined, ip: ws.ip || undefined, replayed: list.length };
  if (resume) rec.resume = since;
  const gapMs = Number(msg.gapMs);
  if (Number.isFinite(gapMs) && gapMs > 0) {
    rec.gapMs = Math.round(gapMs);
    rec.why = String(msg.why || '').slice(0, 20) || undefined;
    noteDisplayDrop(ws, rec.gapMs, list.length);
  }
  log.display(rec);
}

function sendTo(role, payload) {
  const data = JSON.stringify(payload);
  for (const ws of wss.clients) {
    if (ws.role === role && ws.readyState === ws.OPEN) ws.send(data);
  }
}

function broadcastStatus() {
  sendTo('capture', statusPayload());
}

let displaySeq = 0;

/**
 * 大屏收到字幕比服务器发出晚了多少（网络）：最近 5 条里有 3 条晚了 1.5 秒以上，提醒控制端——
 * 字幕会憋一阵再一起涌出来，多半是大屏那台电脑的 Wi-Fi 不好（换网线，或者大屏和服务器用同一台电脑）
 */
function noteDisplayDelay(ws, ms, from = 'caption') {
  ws.recentDelays = [...(ws.recentDelays || []), ms].slice(-5);
  ws.rtts = [...(ws.rtts || []), ms].slice(-9); // 控制端大屏列表里显示的网络快慢（4.11；4.11.1 起心跳也算，没有字幕时也一直在测）
  ws.worst = [...(ws.worst || []), ms].slice(-20);
  if (ws.recentDelays.filter((x) => x >= 1500).length >= 3) {
    const who = `${KIND_NAME[ws.kind] || '大屏'}${ws.dname ? `「${ws.dname}」` : ''}`;
    warnEngine(
      'display-slow',
      from === 'hb'
        ? `${who}的网络很慢：消息来回要 ${(ms / 1000).toFixed(1)} 秒（正常不到 0.2 秒），字幕会卡一阵再一起出来。最好给那台电脑插网线，或者大屏和服务器用同一台电脑`
        : `${who}收到字幕比服务器发出晚了 ${(ms / 1000).toFixed(1)} 秒：大屏那台电脑的网络很慢（Wi-Fi 信号不好？）。最好用网线，或者大屏和服务器用同一台电脑`,
    );
    ws.recentDelays = [];
  }
  // 这一块大屏的网络变了（好 → 慢、来回多了零点几秒、出现了很慢的一次……）：告诉控制端（大屏列表里每一块都显示网络快慢）
  const sig = netSignature(ws);
  if (sig !== ws.netSig) {
    ws.netSig = sig;
    broadcastStatusSoon();
  }
  // 1 秒以上算慢，降到 0.7 秒以下才算好了（在 1 秒上下来回时，控制端不要一会儿显示一会儿不显示）
  const m = displayMedianRtt();
  const slow = displaySlow ? m >= DISPLAY_SLOW_MS * 0.7 : m >= DISPLAY_SLOW_MS;
  if (slow !== displaySlow) {
    displaySlow = slow;
    broadcastStatus();
  }
}

// 4.10.1：大屏的网络状况，控制端"大屏"那一栏一直显示（以前只闪一下黄色提醒，断了 11 次也没人发现是网络的问题）
const displayDrops = []; // 断线又连上：{ from（开始空白的时间）, gapMs（空白了多久）, kinds } —— 大屏网页和小窗同时断的算一次
const DISPLAY_SLOW_MS = 1000;
let displaySlow = false;

/**
 * 字幕到大屏的来回时间：网络最慢的那一块大屏（最近几次的中位数）。
 * 4.11.1 以前是所有大屏混在一起算：服务器这台电脑上的大屏（不到 1 毫秒）会把别的电脑的慢（1 秒多）平均掉
 */
function displayMedianRtt() {
  let worst = 0;
  for (const c of wss.clients) {
    if (c.role !== 'display' || c.readyState !== c.OPEN || !c.rtts || c.rtts.length < 5) continue;
    worst = Math.max(worst, median(c.rtts));
  }
  return worst;
}

function noteDisplayDrop(ws, gapMs, replayed) {
  const kind = ws.overlay ? 'overlay' : 'page';
  const from = Date.now() - gapMs;
  const same = displayDrops.find((d) => Math.abs(d.from - from) < 5000 && !d.kinds.includes(kind));
  if (same) {
    same.kinds.push(kind);
    same.gapMs = Math.max(same.gapMs, gapMs);
  } else {
    displayDrops.push({ from, gapMs, kinds: [kind] });
    if (displayDrops.length > 100) displayDrops.shift();
  }
  log.note(`${ws.overlay ? '字幕浮窗' : '大屏'}断线 ${Math.max(1, Math.round(gapMs / 1000))} 秒，又连上了${replayed ? `，补上 ${replayed} 条字幕` : ''}`);
}

const KIND_NAME = { page: '大屏网页', overlay: '字幕浮窗', full: '全屏字幕' };
const median = (xs) => (xs && xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : null);

/** 一块大屏的网络（4.11.1）：good（来回不到 0.3 秒）/ slow（0.3~1 秒）/ bad（1 秒以上，字幕会卡一阵再一起出来）；还没测到：null */
function netQuality(rtts) {
  if (!rtts || rtts.length < 3) return null;
  const m = median(rtts);
  return m >= DISPLAY_SLOW_MS ? 'bad' : m >= 300 ? 'slow' : 'good';
}

/** 控制端大屏列表里这一块的网络那几个字（好 / 一般 / 很差、来回几秒、最慢几秒）会不会变：变了才推一次状态 */
function netSignature(c) {
  const q = netQuality(c.rtts);
  const m = median(c.rtts) || 0;
  const worst = c.worst && c.worst.length ? Math.max(...c.worst) : 0;
  const worstShown = worst >= Math.max(1000, m * 2);
  return `${q}|${q === 'bad' ? Math.round(m / 250) : q === 'slow' ? Math.round(m / 100) : ''}|${worstShown ? Math.round(worst / 1000) : ''}`;
}

// 状态变化很频繁时（几块大屏的网络一起变），控制端最多每 2 秒刷新一次
let statusSoonTimer = null;
function broadcastStatusSoon() {
  if (statusSoonTimer) return;
  statusSoonTimer = setTimeout(() => {
    statusSoonTimer = null;
    broadcastStatus();
  }, 2000);
}

const DISPLAY_CMDS = ['bigger', 'smaller', 'move', 'identify'];
/** 一块大屏的编号：大屏网页自己带的（重连不变），旧的网页没有就用这一次连接的编号 */
const displayKey = (c) => c.cid || `#${c.displayNo}`;

/** 连着的每一块大屏（同一块重连了、旧的连接还没断干净的，只算最新的那个） */
function displayList() {
  const latest = new Map();
  for (const c of wss.clients) {
    if (c.role !== 'display' || c.readyState !== c.OPEN) continue;
    const k = displayKey(c);
    const prev = latest.get(k);
    if (!prev || prev.connectedAt < c.connectedAt) latest.set(k, c);
  }
  return [...latest.values()]
    .sort((a, b) => a.connectedAt - b.connectedAt)
    .map((c) => ({
      id: displayKey(c),
      kind: c.kind || (c.overlay ? 'overlay' : 'page'),
      name: c.dname || '',
      ip: c.ip || '',
      local: isSameMachine(c.ip),
      app: Boolean(c.app),
      ms: median(c.rtts), // 最近 9 次来回（字幕和心跳）的中位数
      worst: c.worst && c.worst.length ? Math.max(...c.worst) : null, // 最近 20 次里最慢的一次（4.11.1）
      q: netQuality(c.rtts),
    }));
}

/** 同一块大屏重连时，旧的连接可能还没断干净：按大屏的编号只算一次（4.11.1） */
function countDisplays(test) {
  const keys = new Set();
  for (const c of wss.clients) if (c.role === 'display' && c.readyState === c.OPEN && test(c)) keys.add(displayKey(c));
  return keys.size;
}

/** 控制端显示用：最近 30 分钟的断线（控制端自己按时间把过期的去掉）、字幕到大屏的来回时间（中位数） */
function displayNetStatus() {
  const now = Date.now();
  const drops = displayDrops.filter((d) => now - d.from < 30 * 60000).map((d) => ({ from: d.from, gapMs: d.gapMs }));
  if (!drops.length && !displaySlow) return null;
  return { drops, medianMs: displaySlow ? displayMedianRtt() : 0 };
}

/** 现在开着几个字幕浮窗（小窗里的页面连上来时会说自己是小窗） */
function overlayCount() {
  return countDisplays((c) => c.overlay);
}

wss.on('connection', (ws, req) => {
  ws.role = null;
  ws.connectedAt = Date.now();
  ws.lastSeenAt = ws.connectedAt;
  ws.ip = String((req && req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  ws.on('error', () => {}); // 连接突然断了、对方发来不合规矩的内容：这条连接会自己关掉（见 close），不用管
  ws.on('pong', () => {
    ws.lastSeenAt = Date.now();
  });
  ws.on('message', (raw, isBinary) => {
    ws.lastSeenAt = Date.now();
    if (isBinary) {
      // 控制端发来的一包声音（中西文混合讲道时才有）：只收正在识别的那台设备的
      if (ws.role !== 'capture') return;
      if (activeCapture && activeCapture.sessionId !== ws.sessionId && Date.now() - activeCapture.lastAt < 5000) return;
      const got = audioTap.push(Buffer.isBuffer(raw) ? raw : Buffer.concat(raw));
      if (got && got.stream !== ws.audioStream) {
        ws.audioStream = got.stream;
        log.audio({ type: 'stream', stream: got.stream });
      }
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    try {
      handleMessage(ws, msg);
    } catch (err) {
      console.error('处理消息出错:', err);
    }
  });
  ws.on('close', (code) => {
    if (ws.role !== 'display') return;
    log.display({ stage: 'close', display: ws.displayNo, overlay: ws.overlay || undefined, code, why: ws.closeWhy, upMs: Date.now() - ws.connectedAt });
    broadcastStatus();
  });
});

/**
 * 4.11.1：这条识别结果是讲员说完多久以后才到的（毫秒）。控制端每条识别结果都带着它产生的时间 at；
 * 控制端和服务器断开过（服务器重启、电脑卡了一下），重连后会把攒着的整句一起补发——这些就晚了好几秒。
 * 控制端在这台电脑上时两边是同一个钟；在别的电脑上时钟可能差几秒：用这个控制端到得最快的那条当作"不晚"来比
 */
const asrSkew = new Map(); // sessionId → 控制端的钟比服务器快多少（取到得最快的那条）
function asrLag(ws, msg, now) {
  const at = Number(msg.at);
  if (!Number.isFinite(at) || at <= 0) return 0;
  const raw = now - at;
  if (ws.sameMachine === undefined) ws.sameMachine = isSameMachine(ws.ip);
  if (ws.sameMachine) return Math.max(0, Math.round(raw));
  const key = String(msg.sessionId || '');
  const prev = asrSkew.get(key);
  const skew = prev === undefined ? raw : Math.min(prev, raw);
  asrSkew.set(key, skew);
  if (asrSkew.size > 20) asrSkew.delete(asrSkew.keys().next().value);
  return Math.max(0, Math.round(raw - skew));
}

function handleMessage(ws, msg) {
  switch (msg.type) {
    case 'register': {
      ws.role = msg.role === 'display' ? 'display' : access.mayControl(ws.ip) ? 'capture' : 'guest';
      if (ws.role === 'guest') {
        send(ws, { type: 'denied', message: CONTROL_DENIED });
        break;
      }
      ws.overlay = ws.role === 'display' && Boolean(msg.overlay);
      ws.sessionId = msg.sessionId;
      if (ws.role === 'display') {
        ws.displayNo = ws.displayNo || ++displaySeq;
        ws.sentAt = ws.sentAt || new Map();
        // 4.11：哪一种大屏（大屏网页 / 字幕浮窗 / 全屏字幕）、名字、编号（重连不变）、是不是桌面小程序打开的
        ws.kind = ['page', 'overlay', 'full'].includes(msg.kind) ? msg.kind : ws.overlay ? 'overlay' : 'page';
        ws.dname = String(msg.name || '').trim().slice(0, 30);
        ws.cid = /^[a-z0-9]{6,20}$/.test(String(msg.cid || '')) ? msg.cid : null;
        ws.app = Boolean(msg.app);
        // 服务器的版本：大屏发现服务器升级了（版本变了）会自动刷新一次，用上新的大屏网页
        send(ws, { type: 'hello', version: APP_VERSION, boot: BOOT_ID, t: Date.now() });
        replayTo(ws, msg);
        broadcastStatus();
      } else {
        send(ws, statusPayload());
        send(ws, { type: 'manuscript-text', text: manuscriptText });
        if (preflight.due) checkAll();
      }
      break;
    }

    // 控制端点了"再检查一次"（4.14）
    case 'check':
      if (ws.role === 'capture') checkAll();
      break;

    case 'asr': {
      if (ws.role !== 'capture' || typeof msg.text !== 'string') return;
      const now = Date.now();
      // 同一时间只接受一台设备的识别结果（避免两台电脑同时开着控制端时字幕重复）
      if (activeCapture && activeCapture.sessionId !== msg.sessionId && now - activeCapture.lastAt < 5000) {
        if (!ws.warnedAt || now - ws.warnedAt > 5000) {
          ws.warnedAt = now;
          send(ws, { type: 'warning', message: '另一台设备正在识别，这台设备的识别结果暂时不会被使用。请只在一台电脑上点"开始识别"。' });
        }
        return;
      }
      // 隔了二十分钟以上才又有识别结果：算新的一场。把这一场用的今日讲道信息记进记录；还是好几天前的就提醒控制端
      if (!activeCapture || now - activeCapture.lastAt > 20 * 60000) {
        const days = sermonInfoAgeDays();
        const brief = sermonInfo.replace(/\s+/g, ' ').trim().slice(0, 80);
        const verse = passageLabel();
        const parts = [verse ? `今天的经文：${verse}` : '', brief ? `今日讲道信息（${days ? `${days} 天前保存的` : '今天保存的'}）：${brief}` : ''].filter(Boolean);
        log.note(`开始识别。${parts.join('；') || '没有选今天的经文'}`);
        const old = passageAgeDays();
        if (brief && days >= 3) {
          sendTo('capture', { type: 'warning', message: `今日讲道信息还是 ${days} 天前保存的（${brief.slice(0, 40)}…）。今天讲的不是这一段的话，请改成今天的，或者清空再保存——旧的经文、人名会让纠错和翻译往上次的内容上靠。` });
        } else if (old >= 3) {
          sendTo('capture', { type: 'warning', message: `今天讲的经文还是 ${old} 天前选的（${verse}）。章节不对的话请改一下，或者把章节清空、只留书卷。` });
        } else if (!brief && !verse) {
          sendTo('capture', { type: 'warning', message: '还没有选今天讲哪卷书：选了以后，这卷书里的人名地名、经文从第一句起就认得更准。不选也能用，讲道里提到几次书卷名以后系统会自己认出来。' });
        }
      }
      activeCapture = { sessionId: msg.sessionId, lastAt: now };
      const engine = msg.engine === 'azure' ? 'azure' : msg.engine === 'chrome' ? 'chrome' : null;
      if (engine && pipeline.setAsrEngine(engine, cfg.segmenterProfiles)) console.log(`[识别] 控制端现在用 ${engine === 'azure' ? 'Azure' : 'Chrome 自带'} 识别`);
      // 这句话在声音的第几毫秒（Azure 给的）、是哪一路声音（中西文混合、控制端在发声音时才有）
      const audio = Number.isFinite(msg.audioEndMs)
        ? { audioStartMs: Number.isFinite(msg.audioStartMs) ? msg.audioStartMs : undefined, audioEndMs: msg.audioEndMs, stream: Number.isFinite(msg.stream) ? msg.stream : undefined }
        : {};
      const lagMs = asrLag(ws, msg, now);
      log.asr({ sessionId: msg.sessionId, utteranceId: msg.utteranceId, text: msg.text, final: Boolean(msg.final), reason: msg.reason, engine: engine || undefined, lagMs: lagMs >= 1000 ? lagMs : undefined, ...audio });
      pipeline.handleAsr({
        sessionId: String(msg.sessionId || 'capture'),
        utteranceId: Number(msg.utteranceId) || 0,
        text: msg.text,
        final: Boolean(msg.final),
        lagMs,
        ...audio,
      });
      break;
    }

    // 4.9：Azure 听到有人说话、但一个字都没认出来（多半说的不是中文）。
    // 中西文混合选了"每一句都听"时，把这几秒声音直接交给翻译引擎听；不管处理不处理都记下来（logs/*_audio.jsonl）
    case 'asr-nomatch': {
      if (ws.role !== 'capture') return;
      if (activeCapture && activeCapture.sessionId !== msg.sessionId && Date.now() - activeCapture.lastAt < 5000) return;
      const a = { stream: Number.isFinite(msg.stream) ? msg.stream : null, startMs: msg.audioStartMs, endMs: msg.audioEndMs };
      const handled = pipeline.handleUnrecognized(a);
      log.audio({ type: 'nomatch', stream: a.stream, audioStartMs: a.startMs, audioEndMs: a.endMs, why: msg.why || undefined, handled });
      break;
    }

    // 4.12：热词改了以后，要等 Azure 开始新的一轮才真正用上；控制端告诉我们等了多久（以后看记录就知道讲道中途加的热词有没有用上）
    case 'asr-phrases': {
      if (ws.role !== 'capture') return;
      log.note(`识别热词更新了（${Number(msg.count) || 0} 个），等了 ${((Number(msg.waitedMs) || 0) / 1000).toFixed(1)} 秒 Azure 开始用`);
      break;
    }

    // 4.14：控制端那边断过、又好了（声音来源、和 Azure 的连接）：记进讲道记录，讲道后看得出那一段为什么没有字幕
    case 'capture-note': {
      if (ws.role !== 'capture') return;
      const what = String(msg.detail || '').replace(/\s+/g, ' ').slice(0, 160);
      const secs = `${Math.max(1, Math.round((Number(msg.ms) || 0) / 1000))} 秒`;
      const text = {
        'sound-lost': `⚠ 声音来源断开了${what ? `（${what}）` : ''}`,
        'sound-back': `声音来源接回来了，自动继续识别（断了 ${secs}）`,
        'azure-back': `和 Azure 的连接断过，重新连上了（断了 ${secs}${what ? `：${what}` : ''}）`,
        'azure-refused': `⚠ Azure 不让用了，识别停了：${what}`,
        'use-chrome': `改用 Chrome 自带的识别（${what}）`,
      }[msg.kind];
      if (text) log.note(text);
      break;
    }

    // 控制端选了"讲员的语言"（只说中文 / 中西文混合）
    case 'mixed': {
      if (ws.role !== 'capture') return;
      if (pipeline.setMixed(String(msg.mode || 'off'))) {
        const label = MIXED_LABEL[pipeline.mixed];
        console.log(`[讲员的语言] ${label}${pipeline.mixed !== 'off' && !translator.supportsAudio() ? `  ⚠ 现在的翻译引擎（${primary.name}）不能听声音，夹着的西班牙语只能按文字猜` : ''}`);
        log.note(`讲员的语言：${label}`);
        log.audio({ type: 'mode', mode: pipeline.mixed });
        broadcastStatus();
      }
      break;
    }

    case 'display-cmd': {
      // 4.11：控制端远程操作某一块大屏：调字号、换屏幕（全屏字幕）、标出来是哪一块
      if (ws.role !== 'capture' || !DISPLAY_CMDS.includes(msg.cmd)) return;
      let n = 0;
      for (const c of wss.clients) {
        if (c.role !== 'display' || displayKey(c) !== msg.id) continue;
        send(c, { type: 'cmd', cmd: msg.cmd });
        n++;
      }
      if (!n) send(ws, { type: 'warning', message: '这一块大屏已经断开了' });
      break;
    }

    case 'control': {
      if (ws.role !== 'capture') return;
      if (msg.action === 'clear') {
        recentCaptions = [];
        lastClearId = lastCaptionId;
        clearsThisBoot++;
        sendTo('display', { type: 'clear' });
        log.note('清空大屏');
      } else if (msg.action === 'flush') {
        pipeline.flush('manual');
      }
      break;
    }

    case 'sermon-info': {
      if (ws.role !== 'capture') return;
      sermonInfo = String(msg.text || '').slice(0, 5000);
      try {
        fs.mkdirSync(cfg.dataDir, { recursive: true });
        fs.writeFileSync(paths.sermonInfo, sermonInfo, 'utf8');
        sermonInfoSavedAt = Date.now();
      } catch (e) {
        console.warn(`[今日讲道信息] 保存失败: ${e.message}`);
      }
      pipeline.setSermonInfo(sermonInfo);
      initProviders(); // 今日术语变了 → DeepL 术语表重新同步
      log.note(`更新今日讲道信息：${sermonInfo.replace(/\s+/g, ' ').slice(0, 80)}`);
      broadcastStatus();
      break;
    }

    // 控制端选了今天讲的经文（书卷、章节）
    case 'sermon-passage': {
      if (ws.role !== 'capture') return;
      sermonPassage = { book: String(msg.book || '').trim().slice(0, 12), spec: String(msg.spec || '').trim().slice(0, 40), savedAt: Date.now() };
      if (!sermonPassage.book) sermonPassage.spec = '';
      try {
        fs.mkdirSync(cfg.dataDir, { recursive: true });
        fs.writeFileSync(paths.passage, JSON.stringify(sermonPassage), 'utf8');
      } catch (e) {
        console.warn(`[今天的经文] 保存失败: ${e.message}`);
      }
      pipeline.setPassage(sermonPassage.book, sermonPassage.spec);
      log.note(sermonPassage.book ? `今天的经文：${passageLabel()}` : '没有选今天的经文');
      broadcastStatus();
      break;
    }

    case 'manuscript': {
      if (ws.role !== 'capture') return;
      manuscriptText = String(msg.text || '').slice(0, 200000);
      try {
        fs.mkdirSync(cfg.dataDir, { recursive: true });
        fs.writeFileSync(paths.manuscript, manuscriptText, 'utf8');
      } catch (e) {
        console.warn(`[讲章] 保存失败: ${e.message}`);
      }
      pipeline.setManuscript(manuscriptText, prep.lines, prep.solo);
      const st = pipeline.manuscript.stats();
      if (pipeline.manuscript.active) {
        console.log(`[讲章] 已载入：${st.chars} 字，${st.sentences} 句，引号里的经文/引文 ${st.quotes} 段`);
        log.note(`更新讲章：${st.chars} 字，${st.sentences} 句`);
      } else {
        console.log('[讲章] 已清除');
        log.note('清除讲章');
      }
      startPrep();
      sendTo('capture', { type: 'manuscript-text', text: manuscriptText });
      broadcastStatus();
      break;
    }

    // 4.8：大屏收到字幕、字幕逐词出齐时回报一声：记下"服务器发出 → 大屏收到 / 出齐"花了多久（logs/*_display.jsonl），
    // 网络卡顿（字幕憋一阵再一起涌出来）时能看出来，控制端也会提醒
    case 'caption-ack': {
      if (ws.role !== 'display' || !ws.sentAt) return;
      const sentAt = ws.sentAt.get(Number(msg.id));
      if (sentAt === undefined) return;
      const ms = Date.now() - sentAt;
      // replay：重连后补发的那几条收到了（4.10.1 起也回报；不算进"网络慢"）
      const stage = msg.stage === 'shown' ? 'shown' : msg.stage === 'replay' ? 'replay' : 'recv';
      // late（4.11.1）：大屏自己估计的"这条字幕到大屏晚了多少"（只算发过去这一段；ms 是来回）。网络卡的时候分得清是发过去慢还是回来慢
      const late = Number.isFinite(msg.late) && msg.late >= 0 ? Math.round(msg.late) : undefined;
      log.display({ id: Number(msg.id), stage, ms, late: stage === 'shown' ? undefined : late, display: ws.displayNo, overlay: ws.overlay || undefined });
      if (stage === 'recv') noteDisplayDelay(ws, ms);
      break;
    }

    // 4.11.1：大屏收到心跳回的一声：没有字幕的时候也知道网络好不好
    case 'hb-ack': {
      if (ws.role !== 'display') return;
      const ms = Date.now() - Number(msg.t);
      if (!Number.isFinite(ms) || ms < 0 || ms > 120000) return;
      const late = Number.isFinite(msg.late) && msg.late >= 0 ? Math.round(msg.late) : undefined;
      log.display({ stage: 'hb', ms, late, display: ws.displayNo, overlay: ws.overlay || undefined });
      noteDisplayDelay(ws, ms, 'hb');
      break;
    }

    case 'ping':
      send(ws, { type: 'pong', t: msg.t });
      break;

    default:
      break;
  }
}

// 中西文混合：识别引擎给的时间和收到的声音对不上（连着三段）。系统已经自动改成"从上一段结束听到现在"，这里记一笔，方便以后查
pipeline.on('mixed-timing', (d) => {
  console.warn(`[讲员的语言] Azure 给的时间和收到的声音对不上（这句话说是在第 ${(d.audio.startMs / 1000).toFixed(1)}–${(d.audio.endMs / 1000).toFixed(1)} 秒，声音收到第 ${(d.latest / 1000).toFixed(1)} 秒）。已改成每一段"从上一段结束听到现在"。请把这次的 logs 发给开发者。`);
  log.audio({ type: 'timing', audioStartMs: d.audio.startMs, audioEndMs: d.audio.endMs, latestMs: d.latest, text: String(d.text || '').slice(0, 40) });
});

const MIXED_LABEL = { off: '只说中文', auto: '偶尔夹一句西班牙语（出现外文字母时才听声音）', always: '中文里夹着西班牙语（每一句都听声音）' };

pipeline.on('manuscript-pos', (pos) => {
  sendTo('capture', { type: 'manuscript-pos', pos });
});

// 4.14：程序内部出了意外（字幕照常，见 lib/pipeline.js）：记下来，同一个地方一分钟最多记一次
const faultAt = new Map();
pipeline.on('fault', ({ where, error }) => {
  const now = Date.now();
  if (now - (faultAt.get(where) || 0) < 60000) return;
  faultAt.set(where, now);
  console.error(`[意外错误，字幕照常] ${where}:`, error);
  log.note(`程序里出了一个意外错误（字幕照常）：${where}：${(error && error.stack ? error.stack : String(error)).split('\n').slice(0, 3).map((x) => x.trim()).join(' | ')}`);
});

pipeline.on('segment', (item) => {
  sendTo('capture', {
    type: 'segment',
    boot: BOOT_ID,
    id: item.id,
    zhRaw: item.zhRaw,
    zh: item.zh,
    corrections: item.corrections,
    bible: item.bible ? item.bible.zh : undefined,
    reason: item.reason,
    heard: item.clip ? true : undefined, // 这一段的声音也交给翻译引擎听了（中西文混合）
    audioOnly: item.audioOnly || undefined,
  });
});

// 主翻译引擎出问题（额度用完、key 不对、太频繁、超时）时提醒控制端的同工：同一类提醒最多每分钟一次。
// "改用备用引擎"和"翻译失败、字幕没上大屏"分开算：前面刚提醒过改用备用引擎，不能把更要紧的"翻译失败"压下去
const lastEngineWarnAt = { fallback: 0, failed: 0, 'display-slow': 0 };
function warnEngine(kind, message) {
  const now = Date.now();
  if (now - lastEngineWarnAt[kind] < 60000) return;
  lastEngineWarnAt[kind] = now;
  sendTo('capture', { type: 'warning', message });
}

// 主翻译引擎"再试也没用"的问题（4.10）：额度用完（402）、key 不对（401/403）、模型停用了（404，4.14）。有一次讲到 27 分钟 Gemini 的预付费额度用完了，
// 后面 32 分钟全是 DeepL 在翻（DeepL 不会根据上下文改识别错的字），控制端只闪了几次 12 秒的提醒，没人注意到。
// 现在这种情况会一直显示在控制端最上面（红色），记进讲道记录；主引擎恢复了自动去掉
// 4.14：没有备用引擎（或者备用引擎也翻不了）时更要紧——字幕已经停了，也一样显示（fallback 是空的）
const TROUBLE = { quota: '额度用完了', key: '的 key 不能用了', model: '找不到 .env 里写的模型（可能停用了）' };
function noteEngineTrouble(item, { test = false } = {}) {
  const err = String(item.primaryError || '');
  const kind = /\b402\b|\b456\b|预付费|额度用完了|每天最多|余额/.test(err) ? 'quota' : /找不到模型/.test(err) ? 'model' : /\b(401|403)\b|API key|拒绝访问/i.test(err) ? 'key' : null;
  if (!kind) return;
  const by = item.status === 'failed' ? '' : item.provider;
  if (engineTrouble && engineTrouble.kind === kind) {
    if (by && !test) engineTrouble.fallbacks++;
    if (engineTrouble.fallback === by) return;
    engineTrouble.fallback = by; // 备用引擎也开始翻不了了（或者又能翻了）
    broadcastStatus();
    return;
  }
  engineTrouble = { kind, engine: primary.name, fallback: by, message: err, since: Date.now(), fallbacks: by && !test ? 1 : 0 };
  const then = by ? `后面改用 ${by} 翻译` : '没有备用引擎可以用，字幕停了';
  log.note(`⚠ 主翻译引擎（${primary.name}）${TROUBLE[kind]}，${then}：${err}`);
  console.warn(`[翻译] ⚠ ${primary.name} ${TROUBLE[kind]}：${then}，直到它恢复`);
  broadcastStatus();
}
function clearEngineTrouble() {
  if (!engineTrouble) return;
  const mins = Math.round((Date.now() - engineTrouble.since) / 60000);
  log.note(`主翻译引擎（${primary.name}）恢复了（中间 ${mins} 分钟${engineTrouble.fallbacks ? `，有 ${engineTrouble.fallbacks} 段是备用引擎翻的` : ''}）`);
  console.log(`[翻译] ${primary.name} 恢复了`);
  sendTo('capture', { type: 'warning', good: true, message: `${primary.name} 恢复了，后面的字幕又由它来翻。` });
  engineTrouble = null;
  broadcastStatus();
}

// ---- 开始前的检查（4.14）：打开控制端时，识别、翻译、备用翻译各真的试一次（翻"平安"两个字）----
// 正在讲道的时候不查：字幕自己会说明问题
const listeningNow = () => Boolean(activeCapture && Date.now() - activeCapture.lastAt < 2 * 60000);
const tryTranslate = (p) => async (signal) => {
  const used = p.usage && { ...p.usage };
  try {
    const r = await p.translate('平安', cfg.sourceLang, cfg.targetLang, { context: {}, signal });
    if (!String((typeof r === 'string' ? r : r && r.text) || '').trim()) throw new Error('没有翻出东西');
  } finally {
    if (used && !listeningNow()) Object.assign(p.usage, used); // 检查用的这一次不算进"用了多少"
  }
};
const preflight = new Preflight({
  tests: [
    cfg.asr.engine === 'azure' && azure.configured && { name: 'azure', run: async () => void (azureTier = tierOf((await azure.getToken()).token) || azureTier) },
    ...[primary, fallback].map((p) => p && p.name !== 'mock' && { name: p.name, run: tryTranslate(p) }),
  ].filter(Boolean),
  onChange: () => broadcastStatus(),
});
let recheckTimer = null;
async function checkAll() {
  if (preflight.running || listeningNow()) return;
  clearTimeout(recheckTimer);
  const before = preflight.items;
  const items = await preflight.run();
  const of = (p) => (p && items.find((x) => x.name === p.name)) || null;
  const main = of(primary);
  if (main && main.ok) {
    translator.primaryDown = null; // 充好值了：不用等两分钟，马上用回主引擎
    clearEngineTrouble();
  } else if (main) noteEngineTrouble({ primaryError: main.error, provider: fallback && fallback.name, status: (of(fallback) || {}).ok ? 'shown' : 'failed' }, { test: true });
  for (const x of items) {
    const was = before.find((y) => y.name === x.name);
    if (!x.ok && (!was || was.error !== x.error)) console.warn(`[检查] ⚠ ${x.name} 现在不能用：${x.error}`);
    if (x.ok && was && !was.ok) console.log(`[检查] ${x.name} 可以用了`);
  }
  if (items.length && !before.length && items.every((x) => x.ok)) console.log(`[检查] ${items.map((x) => x.name).join('、')} 都能用`);
  // 有不能用的：开着控制端的时候，每分钟自己再试一次（充值、接上网络以后不用点）
  if (items.some((x) => !x.ok)) {
    recheckTimer = setTimeout(() => {
      if ([...wss.clients].some((c) => c.role === 'capture')) checkAll();
    }, 60000);
    recheckTimer.unref();
  }
}

// 4.12：认出了今天讲的是哪一段经文：前后几节的短句加进 Azure 热词（状态里带着，控制端收到就更新识别器的热词）
let notedPassages = '';
pipeline.on('passage-focus', (passages) => {
  const chapters = passages.map((p) => p.replace(/:.*$/, '')).join('、');
  if (chapters !== notedPassages) {
    notedPassages = chapters;
    log.note(`今天的经文（讲道里念到的）：${passages.join('、')}。这几段的 ${pipeline.focusClauses().length} 个短句加进识别热词`);
  }
  broadcastStatusSoon();
});

// 4.12：翻译引擎用了多少、大约多少钱：讲道当中每十分钟、停下来两分钟以后各记一笔，关掉服务器（Ctrl+C）时再记最后一笔
let usageNoted = { requests: 0, at: 0 };
setInterval(() => {
  const u = primary && primary.usage;
  if (!u || !u.requests || u.requests === usageNoted.requests) return;
  const now = Date.now();
  if (!usageNoted.at) usageNoted.at = now;
  const idle = !activeCapture || now - activeCapture.lastAt > 2 * 60000;
  if (!idle && now - usageNoted.at < 10 * 60000) return;
  usageNoted = { requests: u.requests, at: now };
  log.note(usageText(primary.name, u, captionsShown));
}, 30000).unref();
let leaving = false;
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    if (leaving) process.exit(0); // 又按了一次 Ctrl+C：不等了
    leaving = true;
    screen.stop();
    const u = primary && primary.usage;
    if (u && u.requests) {
      const text = usageText(primary.name, u, captionsShown);
      console.log(`\n${text}`);
      if (u.requests !== usageNoted.requests) log.note(text);
    }
    log.close().then(() => process.exit(0)); // 记录写完再走
  });
}

pipeline.on('hot-books', (books) => {
  if (books.length) log.note(`今天讲的书卷（讲道里提到了好几次 / 念经文时认出来的）：${books.join('、')}`);
  broadcastStatus();
});

pipeline.on('caption', (item) => {
  if (item.fellBack && item.primaryError) {
    noteEngineTrouble(item);
    // 额度用完 / key 不对：控制端最上面一直有红条，不用每分钟再闪一次黄色的提醒
    if (!engineTrouble) warnEngine('fallback', `主翻译引擎（${primary.name}）出错，现在用备用引擎（${item.provider}）翻译：${item.primaryError}`);
  } else if (engineTrouble && item.provider === primary.name) clearEngineTrouble();
  captionsShown++;
  const sentAt = Date.now();
  // lag：识别结果晚到了多久（控制端断线重连后补发的整句，见 asrLag）。大屏按"讲员说完到现在多久了"决定直接整块显示还是逐词出
  const lag = item.asrLagMs || 0;
  recentCaptions.push({ id: item.id, text: item.es, at: sentAt, lag });
  if (recentCaptions.length > RECENT_KEEP) recentCaptions.shift();
  lastCaptionId = item.id;
  // t = 这条消息发出的时间（4.11.1）：网络卡了一阵、几条一起到的时候，大屏看得出哪几条已经晚了很久
  const captionMsg = JSON.stringify({ type: 'caption', boot: BOOT_ID, id: item.id, text: item.es, t: sentAt, at: lag ? sentAt - lag : undefined });
  for (const ws of wss.clients) {
    if (ws.role !== 'display' || ws.readyState !== ws.OPEN) continue;
    ws.send(captionMsg);
    trackSent(ws, item.id, sentAt);
  }
  sendTo('capture', {
    type: 'caption',
    boot: BOOT_ID,
    id: item.id,
    zhRaw: item.zhRaw,
    zh: item.zh,
    es: item.es,
    corrections: item.corrections,
    bible: item.bible ? item.bible.zh : undefined,
    provider: item.provider,
    fellBack: item.fellBack,
    translateMs: item.latencyMs,
    waitMs: item.shownAt - item.committedAt,
    heard: item.clip ? true : undefined,
    audioOnly: item.audioOnly || undefined,
  });
  log.caption(item);
  console.log(`[#${item.id} ${item.provider}${item.fellBack ? '·备用' : ''} ${item.latencyMs}ms${item.clip ? ` 听${(item.clip.ms / 1000).toFixed(1)}s` : ''}] ${item.zh || item.zhRaw} → ${item.es}`);
});

pipeline.on('caption-skipped', (item) => {
  if (item.status === 'failed') {
    noteEngineTrouble(item);
    // 顶上的红条已经写着"现在没有字幕"的话，不用再说一遍；写着"现在是 DeepL 在翻"的话，这一次失败是别的原因（比如断网），要说
    if (!engineTrouble || engineTrouble.fallback) warnEngine('failed', `翻译失败，字幕没有上大屏：${item.error}`);
  }
  sendTo('capture', { type: 'segment-skipped', boot: BOOT_ID, id: item.id, status: item.status, error: item.error });
  log.skipped(item);
  if (item.status === 'failed') console.warn(`[#${item.id} 翻译失败] ${item.zh} — ${item.error}`);
});

// 心跳：及时发现掉线的连接（Wi-Fi 断了之类），浏览器那边收不到心跳也会自动重连。
// 4.10.1 按现场记录调整（大屏那台电脑的网络很慢，回音常常要 5~13 秒）：
// · 服务器这边 30 秒没有任何回音才断开（以前 10 秒）：网络只是慢的时候，不要把还活着的连接断掉
// · 每 3 秒给大屏发一次心跳：大屏 12 秒什么都没收到就知道断了，马上重连（以前 25 秒），重连后错过的字幕会补上
const DEAD_MS = 30000;
setInterval(() => {
  const now = Date.now();
  for (const ws of wss.clients) {
    if (now - (ws.lastSeenAt || 0) > DEAD_MS) {
      ws.closeWhy = 'no-response';
      ws.terminate();
      continue;
    }
    if (ws.readyState !== ws.OPEN) continue;
    try {
      ws.ping();
    } catch {
      /* 连接正在关闭 */
    }
    if (ws.role !== 'display') send(ws, { type: 'hb' });
  }
}, 10000);
// 4.11.1：心跳带着发出的时间，大屏回一声（hb-ack）：没有字幕的时候也一直知道每一块大屏的网络好不好（讲道开始前就能在控制端看到）
setInterval(() => {
  const hb = JSON.stringify({ type: 'hb', t: Date.now() });
  for (const ws of wss.clients) if (ws.role === 'display' && ws.readyState === ws.OPEN) ws.send(hb);
}, 3000);

/** 占着这个端口的是不是我们自己的服务器（又双击了一次、忘了关旧的）：是的话返回它的版本 */
async function runningServer() {
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/api/status`, { signal: AbortSignal.timeout(2000) });
    const st = await res.json();
    return st && st.type === 'status' && st.version ? st.version : null;
  } catch {
    return null;
  }
}

server.on('error', async (err) => {
  if (err.code !== 'EADDRINUSE') {
    console.error('服务器启动失败:', err.message);
    process.exit(1);
  }
  const url = `http://localhost:${cfg.port}`;
  const version = await runningServer();
  if (version === APP_VERSION) {
    console.log(`服务器已经开着了，用原来那个就行：${url}\n这个窗口可以关掉（原来的黑窗口不要关）。`);
    if (process.argv.includes('--open')) openUrl(url);
    process.exit(0);
  }
  console.error(
    version
      ? `旧版本的服务器（${version}）还开着，新的 ${APP_VERSION} 没有启动。先把原来那个黑窗口关掉，再启动一次。`
      : `端口 ${cfg.port} 被别的程序占用了：把那个程序关掉，或者在 .env 里写 PORT=${cfg.port + 1}，再启动一次。`,
  );
  process.exit(1);
});

// 讲道进行中，宁可记录错误继续运行，也不要因为一个意外错误让整个服务器停掉
process.on('uncaughtException', (err) => console.error('[意外错误，服务器继续运行]', err));
process.on('unhandledRejection', (err) => console.error('[意外错误，服务器继续运行]', err));

// 从这里起，往黑窗口里写字交给另一个小进程：有人点了黑窗口也不会让字幕停下来（见 lib/consoleRelay.js）
let screen = { stop() {} };
server.listen(cfg.port, () => {
  screen = relayConsole();
  const lan = lanAddresses();
  console.log('');
  console.log(`讲道实时翻译已启动  （版本 ${require('./package.json').version}，翻译：${translator.describe()}，西语圣经：${bibleVersion.short}，术语 ${glossary.entries.length} 个，纠错 ${(glossary.corrections.length + (glossary.patterns || []).length)} 条，标点模型：${punctuator ? '已启用' : '未启用'}）`);
  console.log(`语音识别：${cfg.asr.engine === 'azure' ? `Azure（${cfg.asr.azure.region}，${cfg.asr.azure.language}）` : 'Chrome 自带'}${cfg.asr.engine === 'azure' && !azure.configured ? '  ⚠ 没有设置 AZURE_SPEECH_KEY，控制端会改用 Chrome 自带识别' : ''}`);
  console.log(`在这台电脑上：  首页 http://localhost:${cfg.port}   控制端 http://localhost:${cfg.port}/capture.html`);
  for (const ip of lan) console.log(`别的电脑看字幕：http://${ip}:${cfg.port}/display.html`);
  if (pipeline.manuscript.active) {
    const st = pipeline.manuscript.stats();
    console.log(`讲章模式：      已载入讲章 ${st.chars} 字（${st.sentences} 句，预译 ${st.translated} 句${prep.available ? '' : '；翻译引擎不支持预译'}）。新的讲道请在控制端换讲章`);
  }
  reportProblems([...glossary.problems, ...(mishearing ? mishearProblems : [])]);
  if (log.paths) console.log(`这一场的记录：  ${path.relative(process.cwd(), log.paths.transcript)}（开始识别以后才有）`);
  console.log('');
  // 双击「启动.bat」打开的：顺便打开首页
  if (process.argv.includes('--open')) openUrl(`http://localhost:${cfg.port}`);
  // key 或区域写错了、额度用完了、上不了网：现在就能看到，不用等到讲道开始
  checkAll();
  if (azure.configured) {
    setTimeout(() => {
      azureHours = new AzureHours({ file: paths.azureHours, logDir: cfg.logDir });
      if (azureTier === 'free') broadcastStatus();
    }, 1000);
  }
});

/** 自己教会的词表里看不懂的行（4.14：以前悄悄不起作用）：黑窗口里写出来；tell = 刚改完，控制端也提醒 */
function reportProblems(list, tell = false) {
  if (!list.length) return;
  const which = list.slice(0, 3).map((p) => `${p.file} 第 ${p.line} 行「${p.text}」`).join('，');
  const how = list.some((p) => /terms/.test(p.file)) ? '中文和西语之间按一下 Tab 键' : list.some((p) => /mishear/.test(p.file)) ? '写成"写出来的 ~ 可能是"' : '写成"错写 => 正确写法"';
  const text = `${which}${list.length > 3 ? `，一共 ${list.length} 行` : ''}看不懂，没有用上：${how}`;
  console.warn(`[词表] ⚠ ${text}`);
  if (tell) sendTo('capture', { type: 'warning', message: text });
}

/** 今天的经文怎么写：找到了用标准写法（"士师记 6:1-16"），没找到就照控制端写的 */
function passageLabel() {
  if (!sermonPassage.book) return '';
  return (pipeline.today.ref && pipeline.today.ref.zh) || [sermonPassage.book, sermonPassage.spec].filter(Boolean).join(' ');
}

function readPassage() {
  try {
    const o = JSON.parse(fs.readFileSync(paths.passage, 'utf8'));
    return { book: String(o.book || ''), spec: String(o.spec || ''), savedAt: Number(o.savedAt) || 0 };
  } catch {
    return { book: '', spec: '', savedAt: 0 };
  }
}
