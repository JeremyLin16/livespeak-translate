/**
 * Azure 语音识别在服务器这边要做的两件事：
 *  1. 用 API key 换"临时令牌"（10 分钟有效）交给控制端网页——key 只留在这台电脑的 .env 里，不会出现在浏览器
 *  2. 整理"热词"：术语表里的圣经人名、书卷、神学用语，今天讲道信息里的人名术语，以及贴上的经文（按逗号句号拆成短句）
 */

const { fetchWithRetry, networkReason } = require('./retry');

// 令牌 10 分钟有效。同一个令牌只在换来后的 3 分钟内重复给出去：控制端每 4 分钟来换一次，
// 手上的令牌最差也还有 3 分钟有效（断线重连时 SDK 用的就是它）
const TOKEN_REUSE_MS = 3 * 60 * 1000;

class AzureTokenIssuer {
  /**
   * @param {object} o
   * @param {string} o.key       AZURE_SPEECH_KEY
   * @param {string} o.region    AZURE_SPEECH_REGION，例如 westeurope
   * @param {string} [o.tokenUrl] 自定义换令牌的地址（用 Azure AI Foundry 的自定义域名资源时才需要）
   */
  constructor({ key, region, tokenUrl, fetchImpl, now } = {}) {
    this.key = String(key || '').trim();
    this.region = String(region || '').replace(/\s+/g, '').toLowerCase(); // 写成 "West Europe" 也行
    this.tokenUrl = tokenUrl || (this.region ? `https://${this.region}.api.cognitive.microsoft.com/sts/v1.0/issueToken` : '');
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.now = now || Date.now;
    this.cached = null;
    this.inflight = null;
  }

  get configured() {
    return Boolean(this.key && this.region);
  }

  async getToken() {
    if (!this.configured) throw new Error('服务器没有设置 Azure 语音服务：请在 .env 里填 AZURE_SPEECH_KEY 和 AZURE_SPEECH_REGION，然后重启服务器');
    if (this.cached && this.now() < this.cached.reuseUntil) return this.cached;
    if (!this.inflight) {
      this.inflight = this._issue().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  async _issue() {
    let res;
    try {
      res = await fetchWithRetry(() => this.fetch(this.tokenUrl, {
        method: 'POST',
        headers: { 'Ocp-Apim-Subscription-Key': this.key, 'Content-Length': '0' },
        signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      }));
    } catch (e) {
      const why = e.name === 'TimeoutError' ? '8 秒没有回应' : (e.cause && networkReason(e.cause)) || e.message;
      // 区域写错的话，这个地址根本不存在（ENOTFOUND）
      const todo = /ENOTFOUND/.test(why) ? '检查这台电脑能不能上网，以及 AZURE_SPEECH_REGION 是不是写对了（例如 westeurope）' : '检查这台电脑的网络';
      throw new Error(`连不上 Azure（${this.region}，${why}）：${todo}`);
    }
    if (!res.ok) {
      const said = plainMessage(await res.text().catch(() => ''));
      if (/quota/i.test(said)) throw new Error('Azure 说用量超过了：这个月的免费 5 小时用完了，下个月 1 号重新算');
      if (res.status === 401 || res.status === 403) {
        // 401 就是 key 不对；403 还可能是别的（比如资源设了防火墙），把 Azure 的原话带上
        throw new Error(`Azure 不接受这个 key（${res.status}）：检查 .env 里的 AZURE_SPEECH_KEY，以及 AZURE_SPEECH_REGION 是不是这个资源所在的区域${res.status === 403 && said ? `（${said}）` : ''}`);
      }
      throw new Error(`Azure 换令牌失败（${res.status}）${said ? `：${said}` : ''}`);
    }
    const token = (await res.text()).trim();
    if (!token) throw new Error('Azure 返回了空令牌');
    const now = this.now();
    this.cached = { token, region: this.region, issuedAt: now, reuseUntil: now + TOKEN_REUSE_MS, expiresAt: now + 10 * 60 * 1000 };
    return this.cached;
  }
}

/** Azure 的错误回复里给人看的那一句（{"error":{"message":"…"}}）；不是这种格式就取开头一段 */
function plainMessage(body) {
  try {
    const o = JSON.parse(body);
    return String((o.error && o.error.message) || o.message || '').slice(0, 160);
  } catch {
    return String(body || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  }
}

const CJK_RE = /[㐀-鿿]/;
const CJK_ONLY = (s) => String(s || '').replace(/[^㐀-鿿]/g, '');

/**
 * 热词列表（Azure 最多 2000 个，并且说列表越长对速度和准确度影响越大，所以只放真正有用的），按重要程度排：
 *  1. 贴上的经文：按经文原文的标点拆成 4–16 个字的短句（读经时整句都认得更准）
 *  2. 讲章模式：讲章里引号中的经文/引文（也按标点拆成短句）、《书名》、引号里强调的短词
 *  3. 以前讲道时学到的词（识别错、被翻译引擎改对的词：回转、外邦、大卫…）
 *  4. 今天讲道信息里写成 "中文=Español" 的术语
 *  5. 纠错表里"改成"的那个词（这些是识别常错的词）
 *  6. 术语表里的书卷名、人名、地名、神的名称（识别最容易错的）
 *  7. 术语表里其他的词（神学用语、教会用语、节期…），长的在前
 * 术语表里标了 nophrase 的不放（很常见、本来就认得对的词，和整句经文）；标了 "@士师记" 的只在今天讲这卷书时才放（books）。
 * later：今天用不上的不常见的人名地名，排到最后（放不下就不放，见 Glossary.minorNames）。
 * 最多 max 个（.env 的 AZURE_PHRASE_MAX，默认 1500）。
 */
function buildPhraseList({ glossary, clauses = [], extra = [], learned = [], books = [], later = null, max = 1500 } = {}) {
  const out = [];
  const seen = new Set();
  const add = (p) => {
    const s = String(p || '').trim();
    if (!s || seen.has(s) || !CJK_RE.test(s)) return;
    const n = CJK_ONLY(s).length;
    if (n < 2 || n > 16) return;
    seen.add(s);
    out.push(s);
  };
  for (const clause of clauses) {
    const c = CJK_ONLY(clause);
    if (c.length >= 4) add(c.length <= 16 ? c : c.slice(0, 16));
  }
  // 讲章里的《书名》、引号里强调的词
  for (const p of extra) add(p);
  // 以前讲道时识别错、被翻译引擎改对的词（data/learned-phrases.txt，见 lib/learn.js）
  for (const p of learned) add(p);
  if (glossary) {
    const usable = (e) => !(e.flags && e.flags.has && e.flags.has('nophrase')) && !(e.books && !e.books.some((b) => books.includes(b)));
    for (const e of glossary.extraEntries || []) add(e.zh);
    for (const c of glossary.corrections || []) add(c[1]);
    const entries = (glossary.entries || []).filter(usable);
    const put = (list) => {
      for (const e of list) if (e.flags && e.flags.has && e.flags.has('name')) add(e.zh);
      for (const e of list) add(e.zh);
    };
    put(entries.filter((e) => !(later && later.has(e.zh))));
    if (later) put(entries.filter((e) => later.has(e.zh))); // 今天用不上的：放得下才放
  }
  return out.slice(0, Math.max(0, Math.min(2000, max)));
}

module.exports = { AzureTokenIssuer, buildPhraseList };
