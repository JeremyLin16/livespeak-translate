const fs = require('fs');
const path = require('path');

/**
 * Azure 免费层（F0）每个月只能识别 5 小时，用完了当月就停，可能正好停在讲道中间（4.14）。
 *  - 是不是免费层：Azure 发的令牌里写着（product-id：SpeechServices.F0 / S0）。看不出来就当作不知道，控制端什么都不说
 *  - 这个月用了多久：控制端识别的时候每 4 分钟来换一次令牌，按这个估算，记在 data/azure-hours.json（只有月份和毫秒数）。
 *    第一次用这个功能时，前面用掉的从这个月的讲道记录里算出来
 */
const FREE_HOURS = 5;
const STEP_MS = 4 * 60 * 1000; // 控制端多久来换一次令牌（public/azure-asr.js 的 TOKEN_REFRESH_MS）

/** 令牌是哪一层的：'free' | 'standard' | ''（看不出来） */
function tierOf(token) {
  try {
    const claims = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    const id = String(claims['product-id'] || '');
    return /\bF0$/i.test(id) ? 'free' : /\bS\d+$/i.test(id) ? 'standard' : '';
  } catch {
    return '';
  }
}

const monthOf = (t) => new Date(t).toISOString().slice(0, 7); // Azure 按 UTC 的月份算

/** 这个月的讲道记录里，Azure 一共听了多久（两条识别结果隔了 5 分钟以上的不算） */
function hoursFromLogs(dir, month) {
  let ms = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(month) || !name.endsWith('_asr.jsonl')) continue;
    const text = fs.readFileSync(path.join(dir, name), 'latin1'); // 只找数字，不用管中文的编码
    if (!text.includes('"engine":"azure"')) continue;
    let last = 0;
    for (const m of text.matchAll(/^\{"t":(\d+)/gm)) {
      const t = Number(m[1]);
      if (last && t > last && t - last < 5 * 60000) ms += t - last;
      last = t;
    }
  }
  return ms;
}

class AzureHours {
  constructor({ file, logDir = null, now = Date.now }) {
    this.file = file;
    this.now = now;
    this.month = monthOf(now());
    this.ms = 0;
    this.last = 0;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.month === this.month) this.ms = Math.max(0, Number(saved.ms) || 0);
    } catch {
      try {
        if (logDir) this.ms = hoursFromLogs(logDir, this.month);
      } catch {
        /* 还没有记录 */
      }
    }
  }

  /** 控制端来换令牌：正在识别 */
  tick() {
    const t = this.now();
    if (monthOf(t) !== this.month) {
      this.month = monthOf(t);
      this.ms = 0;
    }
    const gap = t - this.last;
    this.ms += gap > 0 && gap < STEP_MS * 1.5 ? gap : STEP_MS / 2; // 刚开始的第一次：先算两分钟
    this.last = t;
    try {
      fs.writeFileSync(this.file, JSON.stringify({ month: this.month, ms: Math.round(this.ms) }));
    } catch {
      /* 写不进去：这次开机期间照样算 */
    }
  }

  status() {
    const ms = monthOf(this.now()) === this.month ? this.ms : 0;
    return { hours: Math.round(ms / 360000) / 10, free: FREE_HOURS };
  }
}

module.exports = { AzureHours, tierOf, hoursFromLogs, FREE_HOURS };
