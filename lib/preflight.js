/**
 * 开始前的检查（4.14）：识别、翻译、备用翻译，各真的试一次，控制端上看得到结果。
 * 以前要等讲员开了口、第一句翻不出来，才知道额度用完了、key 过期了、网络不通。
 *
 * tests：[{ name, run: async (signal) => 说明文字或者什么都不返回 }]，抛错 = 不能用
 */
class Preflight {
  constructor({ tests = [], onChange = () => {}, timeoutMs = 9000, now = Date.now } = {}) {
    this.tests = tests;
    this.onChange = onChange;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.running = false;
    this.at = 0;
    this.items = [];
  }

  /** 该不该再查一次：没查过、上次有不行的、或者是十分钟以前查的 */
  get due() {
    return this.tests.length > 0 && !this.running && (!this.at || this.items.some((x) => !x.ok) || this.now() - this.at > 10 * 60000);
  }

  async run() {
    if (this.running || !this.tests.length) return this.items;
    this.running = true;
    this.onChange();
    const items = await Promise.all(this.tests.map((t) => this._try(t)));
    this.items = items;
    this.at = this.now();
    this.running = false;
    this.onChange();
    return items;
  }

  async _try({ name, run }) {
    const t0 = this.now();
    const ctrl = new AbortController();
    let timer;
    try {
      const late = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          ctrl.abort();
          reject(new Error(`${Math.round(this.timeoutMs / 1000)} 秒没有回应：检查这台电脑能不能上网`));
        }, this.timeoutMs);
      });
      const note = await Promise.race([Promise.resolve().then(() => run(ctrl.signal)), late]);
      return { name, ok: true, ms: this.now() - t0, ...(note ? { note: String(note) } : {}) };
    } catch (e) {
      return { name, ok: false, ms: this.now() - t0, error: String((e && e.message) || e).slice(0, 300) };
    } finally {
      clearTimeout(timer);
    }
  }

  status() {
    return this.tests.length ? { running: this.running, at: this.at, items: this.items } : null;
  }
}

module.exports = { Preflight };
