/**
 * 讲员的声音（4.9，中西文混合讲道用）。
 *
 * 讲员夹着说西班牙语时，只懂中文的识别引擎写出来的是一串没有意思的字母、或者同音的汉字、或者干脆什么都不写。
 * 所以控制端除了把声音交给识别引擎，还把同一路声音（16 kHz、16 位、单声道）发给服务器；
 * 这里留着最近两分钟的声音，翻译某一段时把它对应的那几秒切出来（WAV），和文字一起交给翻译引擎——它自己听讲员到底说了什么。
 *
 * 控制端发来的每一包（WebSocket 的二进制消息）：
 *   'LSA1'（4 字节）+ 这一路声音的编号（uint32）+ 这一包从第几个采样开始（uint32）+ PCM（16 位，低字节在前）
 * 每次（重新）连接识别引擎都是新的一路：编号 +1、采样从 0 数起——和识别结果里的时间
 *（audioStartMs / audioEndMs：这句话在声音的第几毫秒）是同一把尺子，所以按时间切出来的正好是那句话的声音。
 */

const MAGIC = Buffer.from('LSA1', 'latin1');
const HEADER_BYTES = 12;

class AudioTap {
  /**
   * @param {object} [o]
   * @param {number} [o.sampleRate] 采样率（控制端固定发 16000）
   * @param {number} [o.keepMs]     每一路声音留多久
   * @param {number} [o.maxStreams] 最多留几路（重新连接识别引擎以后，上一路还可能有没翻完的段）
   */
  constructor({ sampleRate = 16000, keepMs = 120000, maxStreams = 3 } = {}) {
    this.sampleRate = sampleRate;
    this.keepMs = keepMs;
    this.maxStreams = maxStreams;
    this.streams = new Map(); // 编号 → { chunks: [{ start, end, pcm, rms }], end, floor }
    this.stats = { chunks: 0, bytes: 0, bad: 0 };
  }

  static isAudioFrame(buf) {
    return Buffer.isBuffer(buf) && buf.length > HEADER_BYTES && buf.subarray(0, 4).equals(MAGIC);
  }

  /** 控制端要发的一包：给测试和录音工具用（浏览器里的代码见 public/pcm-tap.js） */
  static frame(stream, startSample, pcm) {
    const head = Buffer.alloc(HEADER_BYTES);
    MAGIC.copy(head, 0);
    head.writeUInt32LE(stream >>> 0, 4);
    head.writeUInt32LE(startSample >>> 0, 8);
    return Buffer.concat([head, pcm]);
  }

  /** 收到控制端的一包声音；格式不对返回 null，否则返回 { stream, startMs, endMs } */
  push(buf) {
    if (!AudioTap.isAudioFrame(buf) || (buf.length - HEADER_BYTES) % 2) {
      this.stats.bad++;
      return null;
    }
    return this.pushPcm(buf.readUInt32LE(4), buf.readUInt32LE(8), buf.subarray(HEADER_BYTES));
  }

  /** 一段 PCM（Buffer，16 位低字节在前）接到某一路声音的 startSample 位置上 */
  pushPcm(stream, startSample, pcm) {
    const samples = pcm.length >> 1;
    if (!samples) return null;
    let st = this.streams.get(stream);
    if (!st) {
      st = { chunks: [], end: 0, floor: null, at: 0 };
      this.streams.set(stream, st);
      while (this.streams.size > this.maxStreams) this.streams.delete(this.streams.keys().next().value);
    }
    // 自己留一份：WebSocket 库给的 Buffer 可能会被重用
    const copy = Buffer.from(pcm.subarray(0, samples * 2));
    let sum = 0;
    for (let i = 0; i < copy.length; i += 2) {
      const v = copy.readInt16LE(i);
      sum += v * v;
    }
    const rms = Math.sqrt(sum / samples);
    // 背景噪声的大小：声音比它小就马上跟下来，比它大就很慢地往上跟（讲员停顿时它就落到真正的背景噪声上）
    st.floor = st.floor === null ? rms : rms < st.floor ? rms : st.floor + (rms - st.floor) * 0.002;
    st.chunks.push({ start: startSample, end: startSample + samples, pcm: copy, rms });
    st.end = Math.max(st.end, startSample + samples);
    st.at = Date.now();
    const keep = Math.round((this.keepMs / 1000) * this.sampleRate);
    while (st.chunks.length > 1 && st.chunks[0].end < st.end - keep) st.chunks.shift();
    this.stats.chunks++;
    this.stats.bytes += copy.length;
    return { stream, startMs: this._ms(startSample), endMs: this._ms(startSample + samples) };
  }

  has(stream) {
    const st = this.streams.get(stream);
    return Boolean(st && st.chunks.length);
  }

  /** 这一路声音已经多久没有新的包了（毫秒）；正常情况下每 0.1 秒来一包 */
  idleMs(stream) {
    const st = this.streams.get(stream);
    return st && st.at ? Date.now() - st.at : Infinity;
  }

  /** 这一路声音现在收到第几毫秒 / 手上最早的是第几毫秒 */
  latestMs(stream) {
    const st = this.streams.get(stream);
    return st ? this._ms(st.end) : 0;
  }

  earliestMs(stream) {
    const st = this.streams.get(stream);
    return st && st.chunks.length ? this._ms(st.chunks[0].start) : 0;
  }

  _ms(samples) {
    return Math.round((samples * 1000) / this.sampleRate);
  }

  _samples(ms) {
    return Math.round((ms * this.sampleRate) / 1000);
  }

  // 比背景噪声大两倍半才算"有人说话"。上限 700：背景很吵、或者一直有人说话（估不出背景噪声）时，
  // 宁可把这一截都当成有人说话（多听一点没关系，漏掉讲员的话不行）
  _threshold(st) {
    return Math.max(120, Math.min(700, (st.floor || 0) * 2.5));
  }

  /**
   * 从 fromMs 往后找第一处"有人说话"的地方（明显比背景噪声大），返回它前面 150 毫秒；
   * 到 toMs 都很安静就返回 toMs。用来去掉一段声音开头的停顿（不用把几秒钟的安静也交给翻译引擎）。
   */
  firstSoundMs(stream, fromMs, toMs) {
    const st = this.streams.get(stream);
    if (!st || fromMs >= toMs) return toMs;
    const threshold = this._threshold(st);
    const a = this._samples(fromMs);
    const b = this._samples(toMs);
    for (const c of st.chunks) {
      if (c.end <= a) continue;
      if (c.start >= b) break;
      if (c.rms >= threshold) return Math.max(fromMs, Math.min(toMs, this._ms(c.start) - 150));
    }
    return toMs;
  }

  /**
   * 上一段字幕的声音到 fromMs 为止。它后面、toMs 之前，从哪里起还有"没写成文字的话"：
   *  - fromMs 后面一直在说（超过 tailMs 都没停）：就从 fromMs 听起（讲员没有停顿，接着说了西语，识别引擎没写）
   *  - 先安静了一下、后来又有人说话：从后来开始说话的地方（前面留 150 毫秒）听起
   *  - 一直安静（只是停顿）：返回 toMs
   * fromMs 附近那一点声音是上一段最后一个字的尾巴，不算。
   */
  resumeMs(stream, fromMs, toMs, tailMs = 800) {
    const st = this.streams.get(stream);
    if (!st || fromMs >= toMs) return toMs;
    const threshold = this._threshold(st);
    const a = this._samples(fromMs);
    const b = this._samples(toMs);
    let tail = 0; // 从 fromMs 起连续有声音的时间
    let quiet = false;
    for (const c of st.chunks) {
      if (c.end <= a) continue;
      if (c.start >= b) break;
      const loud = c.rms >= threshold;
      if (!quiet) {
        if (loud) {
          tail += this._ms(Math.min(c.end, b) - Math.max(c.start, a));
          if (tail > tailMs) return fromMs;
        } else quiet = true;
      } else if (loud) return Math.max(fromMs, Math.min(toMs, this._ms(c.start) - 150));
    }
    return quiet ? toMs : fromMs;
  }

  /**
   * [startMs, endMs) 这段声音：{ pcm, startMs, endMs }。范围超出手上有的声音时只给有的那部分；
   * 中间缺的（网络断过）补成静音；一点都没有时返回 null。
   */
  slice(stream, startMs, endMs) {
    const st = this.streams.get(stream);
    if (!st || !st.chunks.length) return null;
    const a = Math.max(this._samples(startMs), st.chunks[0].start);
    const b = Math.min(this._samples(endMs), st.end);
    if (b <= a) return null;
    const pcm = Buffer.alloc((b - a) * 2);
    for (const c of st.chunks) {
      if (c.end <= a) continue;
      if (c.start >= b) break;
      const from = Math.max(a, c.start);
      const to = Math.min(b, c.end);
      c.pcm.copy(pcm, (from - a) * 2, (from - c.start) * 2, (to - c.start) * 2);
    }
    return { pcm, startMs: this._ms(a), endMs: this._ms(b) };
  }

  /** 同上，包成 WAV 文件再转成 base64（翻译引擎要的格式）：{ base64, bytes, ms, startMs, endMs } */
  wav(stream, startMs, endMs) {
    const s = this.slice(stream, startMs, endMs);
    if (!s) return null;
    const file = Buffer.concat([wavHeader(s.pcm.length, this.sampleRate), s.pcm]);
    return { base64: file.toString('base64'), bytes: file.length, ms: s.endMs - s.startMs, startMs: s.startMs, endMs: s.endMs };
  }
}

/** 16 位单声道 PCM 的 WAV 文件头（44 字节） */
function wavHeader(dataBytes, sampleRate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1');
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write('WAVE', 8, 'latin1');
  h.write('fmt ', 12, 'latin1');
  h.writeUInt32LE(16, 16); // fmt 块的大小
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // 单声道
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28); // 每秒多少字节
  h.writeUInt16LE(2, 32); // 每个采样 2 字节
  h.writeUInt16LE(16, 34); // 16 位
  h.write('data', 36, 'latin1');
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

module.exports = { AudioTap, wavHeader, HEADER_BYTES };
