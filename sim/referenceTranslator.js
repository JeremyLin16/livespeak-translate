/**
 * 模拟翻译用的"参考译文查找器"：给一段中文（可能只是半句），在讲道脚本里找到它的位置，
 * 按比例取出对应的西班牙语参考译文。这样模拟出来的大屏字幕看起来和真实的一样，
 * 截图、阅读时间统计都更接近实际情况。（它不代表真实翻译质量——真实质量要用 node sim/compare.js 实测。）
 */

const { PUNCT_RE } = require('./asrModel');

const FILLER_ES = 'y que de la el en a los se las por un para con no una su al lo como más pero sus le ya o este sí porque esta entre cuando muy sin sobre también me hasta hay donde quien desde todo nos durante todos uno les ni contra otros ese eso ante ellos e esto mí antes algunos qué unos yo otro otras otra él tanto esa estos mucho quienes nada muchos cual poco ella estar estas algunas algo nosotros'.split(' ');

class ReferenceTranslator {
  constructor(lines) {
    this.lines = [];
    let truth = '';
    let asr = '';
    const tMap = [];
    const aMap = [];
    lines.forEach((line, li) => {
      const t = line.zh.replace(PUNCT_RE, '');
      const a = (line.asr ?? line.zh).replace(PUNCT_RE, '');
      const words = (line.es || '').split(/\s+/).filter(Boolean);
      this.lines.push({ start: truth.length, len: t.length, aStart: asr.length, aLen: a.length, words });
      for (let i = 0; i < t.length; i++) tMap.push(li);
      for (let i = 0; i < a.length; i++) aMap.push(li);
      truth += t;
      asr += a;
    });
    this.truth = truth;
    this.asr = asr;
    this.tMap = tMap;
    this.aMap = aMap;
    this.cursor = 0;
  }

  translate(zh) {
    const q = String(zh).replace(PUNCT_RE, '');
    if (!q) return '';
    const hit = this._locate(q);
    if (!hit) return this._pseudo(q.length);
    const { start, end, stream } = hit;
    this.cursor = start;
    const out = [];
    const firstLine = stream === 'truth' ? this.tMap[start] : this.aMap[start];
    const lastLine = stream === 'truth' ? this.tMap[end - 1] : this.aMap[end - 1];
    for (let li = firstLine; li <= lastLine; li++) {
      const L = this.lines[li];
      const ls = stream === 'truth' ? L.start : L.aStart;
      const ll = stream === 'truth' ? L.len : L.aLen;
      if (!L.words.length || !ll) continue;
      const a = Math.max(0, (Math.max(start, ls) - ls) / ll);
      const b = Math.min(1, (Math.min(end, ls + ll) - ls) / ll);
      let from = Math.round(a * L.words.length);
      let to = Math.round(b * L.words.length);
      if (to <= from) to = Math.min(L.words.length, from + 1);
      if (from >= L.words.length) from = L.words.length - 1;
      out.push(...L.words.slice(from, to));
    }
    return out.join(' ');
  }

  _locate(q) {
    for (const stream of ['truth', 'asr']) {
      const hay = this[stream];
      const from = Math.max(0, this.cursor - 60);
      let idx = hay.indexOf(q, from);
      if (idx < 0) idx = hay.indexOf(q);
      if (idx >= 0) return { start: idx, end: idx + q.length, stream };
    }
    // 找不到整段（里面有识别错字）：用开头几个字和结尾几个字分别定位
    for (const stream of ['truth', 'asr']) {
      const hay = this[stream];
      const from = Math.max(0, this.cursor - 60);
      for (let n = Math.min(4, q.length); n >= 2; n--) {
        const head = hay.indexOf(q.slice(0, n), from);
        const tail = hay.indexOf(q.slice(-n), Math.max(from, head));
        if (head >= 0 && tail >= head && tail - head < q.length * 2 + 6) {
          return { start: head, end: tail + n, stream };
        }
      }
    }
    return null;
  }

  _pseudo(n) {
    const words = [];
    const count = Math.max(1, Math.round(n * 0.7));
    for (let i = 0; i < count; i++) words.push(FILLER_ES[(n * 7 + i * 13) % FILLER_ES.length]);
    return words.join(' ');
  }
}

module.exports = { ReferenceTranslator };
