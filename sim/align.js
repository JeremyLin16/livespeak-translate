/**
 * 两段很长的中文逐字对齐（识别结果 vs 人工校对的对照稿），算错字率、看每个词识别成了什么。
 *
 * 做法：先找两边都只出现一次的 6 字片段当"锚点"（取顺序一致的最长一串），锚点之间的小段再用编辑距离逐字对齐。
 * 一整场讲道（两三万字）也只要零点几秒。识别结果只覆盖对照稿的一部分（比如只识别了 10 分钟）时，
 * 只算识别到的那一段，前后没识别的部分不算错。
 */

const K = 6;

/** 编辑距离 + 回溯：返回 ops [['=',h,r] | ['S',h,r] | ['D',-1,r] | ['I',h,-1]]（h、r 是在整段里的位置） */
function dpAlign(hyp, ref, h0, r0, ops) {
  const n = hyp.length;
  const m = ref.length;
  if (!n && !m) return;
  if (!n) {
    for (let j = 0; j < m; j++) ops.push(['D', -1, r0 + j]);
    return;
  }
  if (!m) {
    for (let i = 0; i < n; i++) ops.push(['I', h0 + i, -1]);
    return;
  }
  if (n * m > 6e6) {
    // 太大了（很少见）：按比例斜着对，只求个大概
    const L = Math.max(n, m);
    for (let k = 0; k < L; k++) {
      const i = Math.floor((k * n) / L);
      const j = Math.floor((k * m) / L);
      ops.push([hyp[i] === ref[j] ? '=' : 'S', h0 + i, r0 + j]);
    }
    return;
  }
  const W = m + 1;
  const D = new Uint32Array((n + 1) * W);
  for (let i = 0; i <= n; i++) D[i * W] = i;
  for (let j = 0; j <= m; j++) D[j] = j;
  for (let i = 1; i <= n; i++) {
    const hi = hyp.charCodeAt(i - 1);
    for (let j = 1; j <= m; j++) {
      const sub = D[(i - 1) * W + j - 1] + (hi === ref.charCodeAt(j - 1) ? 0 : 1);
      const del = D[i * W + j - 1] + 1;
      const ins = D[(i - 1) * W + j] + 1;
      D[i * W + j] = sub < del ? (sub < ins ? sub : ins) : del < ins ? del : ins;
    }
  }
  const out = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && D[i * W + j] === D[(i - 1) * W + j - 1] + (hyp[i - 1] === ref[j - 1] ? 0 : 1)) {
      out.push([hyp[i - 1] === ref[j - 1] ? '=' : 'S', h0 + i - 1, r0 + j - 1]);
      i--;
      j--;
    } else if (j > 0 && D[i * W + j] === D[i * W + j - 1] + 1) {
      out.push(['D', -1, r0 + j - 1]);
      j--;
    } else {
      out.push(['I', h0 + i - 1, -1]);
      i--;
    }
  }
  for (let k = out.length - 1; k >= 0; k--) ops.push(out[k]);
}

/** 最长递增子序列（按 ref 位置），返回选中的下标 */
function lis(values) {
  const tails = [];
  const tailIdx = [];
  const prev = new Int32Array(values.length).fill(-1);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = v;
    tailIdx[lo] = i;
    prev[i] = lo > 0 ? tailIdx[lo - 1] : -1;
  }
  const out = [];
  for (let i = tailIdx[tails.length - 1]; i >= 0 && out.length < tails.length; i = prev[i]) out.push(i);
  return out.reverse();
}

/**
 * @param {string} hyp 识别结果（只留汉字和字母数字，去掉标点空格以后的）
 * @param {string} ref 对照稿（同样处理过）
 * @returns {{ ops, hypToRef: Int32Array, refStart, refEnd, S, D, I, N, cer }}
 */
function alignTexts(hyp, ref) {
  const grams = (s) => {
    const m = new Map();
    for (let i = 0; i + K <= s.length; i++) {
      const g = s.slice(i, i + K);
      m.set(g, m.has(g) ? -1 : i);
    }
    return m;
  };
  const gh = grams(hyp);
  const gr = grams(ref);
  const pairs = [];
  for (const [g, hpos] of gh) {
    if (hpos < 0) continue;
    const rpos = gr.get(g);
    if (rpos === undefined || rpos < 0) continue;
    pairs.push([hpos, rpos]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  const chain = lis(pairs.map((p) => p[1])).map((k) => pairs[k]);

  const ops = [];
  let hEnd = 0;
  let rEnd = -1; // 还没有锚点
  let first = true;
  for (const [h, r] of chain) {
    if (first) {
      // 开头：识别结果前面一小段对照稿里对应的位置（不把对照稿前面没识别的部分算进来）；
      // 识别结果开头比对照稿多出很多（讲道前的诗歌、报告）时，只拿第一个锚点前面差不多长的一段来对，更前面的都当多出来的字
      const span = Math.round(h * 1.5) + 20;
      const rs = Math.max(0, r - span);
      const hs = Math.max(0, h - Math.round((r - rs) * 1.5) - 20);
      for (let i = 0; i < hs; i++) ops.push(['I', i, -1]);
      dpAlign(hyp.slice(hs, h), ref.slice(rs, r), hs, rs, ops);
      for (let k = 0; k < K; k++) ops.push(['=', h + k, r + k]);
      hEnd = h + K;
      rEnd = r + K;
      first = false;
      continue;
    }
    if (h >= hEnd && r >= rEnd) {
      dpAlign(hyp.slice(hEnd, h), ref.slice(rEnd, r), hEnd, rEnd, ops);
      for (let k = 0; k < K; k++) ops.push(['=', h + k, r + k]);
      hEnd = h + K;
      rEnd = r + K;
    } else if (h - r === hEnd - rEnd && h + K > hEnd) {
      // 和上一个锚点在同一条对角线上、互相重叠：接着往后对上
      for (let k = hEnd; k < h + K; k++) ops.push(['=', k, k - h + r]);
      hEnd = h + K;
      rEnd = r + K;
    }
  }
  if (first) {
    // 一个锚点都没有：整段直接对（很短的文字）
    dpAlign(hyp, ref.slice(0, Math.min(ref.length, Math.round(hyp.length * 1.5) + 20)), 0, 0, ops);
  } else {
    const rest = hyp.length - hEnd;
    const re = Math.min(ref.length, rEnd + Math.round(rest * 1.5) + 20);
    // 结尾同理：识别结果比对照稿多出很多（讲道后面的诗歌、祷告）时，多出来的部分不拿去和对照稿硬对
    const he = Math.min(hyp.length, hEnd + Math.round((re - rEnd) * 1.5) + 20);
    dpAlign(hyp.slice(hEnd, he), ref.slice(rEnd, re), hEnd, rEnd, ops);
    for (let i = he; i < hyp.length; i++) ops.push(['I', i, -1]);
  }
  // 两头：对照稿多出来、识别结果没有覆盖到的部分不算（去掉开头和结尾连续的 D）；
  // 反过来，识别结果比对照稿长（录音放得比对照稿多：讲道前后的诗歌、报告）时，
  // 对照稿开头之前、结尾之后多出来的字也不算（只有已经对到对照稿第一个字 / 最后一个字时才去掉，中间多出来的字照样算错）
  let a = 0;
  let b = ops.length;
  for (;;) {
    const a0 = a;
    const b0 = b;
    while (a < b && ops[a][0] === 'D') a++;
    while (b > a && ops[b - 1][0] === 'D') b--;
    let k = a;
    while (k < b && ops[k][0] === 'I') k++;
    if (k > a && k < b && ops[k][2] === 0) a = k;
    k = b;
    while (k > a && ops[k - 1][0] === 'I') k--;
    if (k < b && k > a && ops[k - 1][2] === ref.length - 1) b = k;
    if (a === a0 && b === b0) break;
  }
  const used = ops.slice(a, b);
  let S = 0;
  let D = 0;
  let I = 0;
  let N = 0;
  const hypToRef = new Int32Array(hyp.length).fill(-1);
  let lastRef = -1;
  let refStart = -1;
  let refEnd = -1;
  for (const [op, h, r] of used) {
    if (r >= 0) {
      N++;
      if (refStart < 0) refStart = r;
      refEnd = r + 1;
      lastRef = r;
    }
    if (op === 'S') S++;
    else if (op === 'D') D++;
    else if (op === 'I') I++;
    if (h >= 0) hypToRef[h] = r >= 0 ? r : lastRef;
  }
  return { ops: used, hypToRef, refStart, refEnd, S, D, I, N, cer: N ? (S + D + I) / N : 0 };
}

/** 普通的编辑距离（短文字用） */
function lev(a, b) {
  const n = a.length;
  const m = b.length;
  if (!n) return m;
  if (!m) return n;
  let prev = new Uint32Array(m + 1);
  let cur = new Uint32Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    for (let j = 1; j <= m; j++) {
      const s = prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      cur[j] = Math.min(s, prev[j] + 1, cur[j - 1] + 1);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[m];
}

module.exports = { alignTexts, lev };
