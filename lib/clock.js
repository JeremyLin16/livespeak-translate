/**
 * 时钟：正式运行用真实时间；模拟测试用"虚拟时钟"，几十分钟的讲道几秒钟就能跑完，
 * 而且每次结果完全一样（方便比较参数改动前后的效果）。
 */

const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id),
};

class VirtualClock {
  constructor(start = 0) {
    this.t = start;
    this.timers = new Map(); // id -> { at, fn, every }
    this.nextId = 1;
  }

  now() {
    return this.t;
  }

  setTimeout(fn, ms = 0) {
    const id = this.nextId++;
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn, every: 0, order: id });
    return id;
  }

  clearTimeout(id) {
    this.timers.delete(id);
  }

  setInterval(fn, ms) {
    const id = this.nextId++;
    this.timers.set(id, { at: this.t + ms, fn, every: ms, order: id });
    return id;
  }

  clearInterval(id) {
    this.timers.delete(id);
  }

  _next() {
    let best = null;
    let bestId = null;
    for (const [id, t] of this.timers) {
      if (!best || t.at < best.at || (t.at === best.at && t.order < best.order)) {
        best = t;
        bestId = id;
      }
    }
    return best ? [bestId, best] : null;
  }

  /** 把时间推进到 tEnd，按顺序执行期间到点的所有定时器（每执行一个都先让 Promise 回调跑完） */
  async runUntil(tEnd) {
    for (;;) {
      await flushMicrotasks();
      const next = this._next();
      if (!next || next[1].at > tEnd) break;
      const [id, timer] = next;
      this.t = Math.max(this.t, timer.at);
      if (timer.every) {
        timer.at += timer.every;
        timer.order = this.nextId++;
      } else {
        this.timers.delete(id);
      }
      timer.fn();
    }
    this.t = Math.max(this.t, tEnd);
    await flushMicrotasks();
  }
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

module.exports = { realClock, VirtualClock, flushMicrotasks };
