/**
 * 控制端：从已经选好声道的那一路声音里取出 16 kHz、16 位、单声道的 PCM，每 100 毫秒一包（4.9，中西文混合讲道用）。
 *
 * 平时 Azure 的 SDK 自己从麦克风取声音。讲员夹着说西班牙语时，翻译引擎也要听同一段声音，
 * 所以改成我们自己取：每一包同时 ① 交给 Azure（推送流）② 发给服务器（见 lib/audioTap.js）。
 * 两边拿到的是同一串采样、从同一个 0 数起，Azure 说"这句话在第 12.3 秒到 15.8 秒"，服务器切出来的正好是那一段。
 *
 * 优先用 AudioWorklet（页面被挡住也照常工作）；浏览器不支持就退回老的 ScriptProcessor。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PcmTap = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  const RATE = 16000;
  const CHUNK = 1600; // 一包 100 毫秒
  const HEADER_BYTES = 12;

  /** Float32（-1…1）→ 16 位整数 */
  function toInt16(f32) {
    const out = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const v = Math.max(-1, Math.min(1, f32[i]));
      out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
    }
    return out;
  }

  /** 发给服务器的一包：'LSA1' + 这一路声音的编号 + 这一包从第几个采样开始 + PCM（都是低字节在前） */
  function frame(streamId, startSample, int16) {
    const buf = new ArrayBuffer(HEADER_BYTES + int16.length * 2);
    const view = new DataView(buf);
    view.setUint8(0, 0x4c); // L
    view.setUint8(1, 0x53); // S
    view.setUint8(2, 0x41); // A
    view.setUint8(3, 0x31); // 1
    view.setUint32(4, streamId >>> 0, true);
    view.setUint32(8, startSample >>> 0, true);
    for (let i = 0; i < int16.length; i++) view.setInt16(HEADER_BYTES + i * 2, int16[i], true);
    return buf;
  }

  class PcmTap {
    /**
     * @param {object} o
     * @param {MediaStream} o.stream     已经选好声道的那一路声音
     * @param {function} o.onChunk       (Int16Array) => void，每 100 毫秒一包
     * @param {string} [o.workletUrl]    pcm-tap-worklet.js 的地址
     * @param {function} [o.AudioContextClass] 测试用
     */
    constructor({ stream, onChunk, workletUrl = 'pcm-tap-worklet.js', AudioContextClass }) {
      this.stream = stream;
      this.onChunk = onChunk;
      this.workletUrl = workletUrl;
      this.AC = AudioContextClass || root.AudioContext || root.webkitAudioContext;
      this.ctx = null;
      this.node = null;
      this.kind = '';
      this.chunks = 0;
    }

    async start() {
      if (!this.AC) throw new Error('这个浏览器不能处理声音（没有 AudioContext）');
      const ctx = new this.AC({ sampleRate: RATE });
      this.ctx = ctx;
      try {
        if (Math.round(ctx.sampleRate) !== RATE) throw new Error(`浏览器不肯用 16 kHz（给的是 ${ctx.sampleRate}）`);
        // 浏览器可能先把它暂停着（自动播放限制）：最多等 1.5 秒让它开始；还是没开始就算失败，
        // 控制端会改回"让 Azure 自己取声音"——不然 Azure 一点声音都收不到，字幕全停
        if (ctx.state !== 'running') await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
        if (ctx.state !== 'running') throw new Error(`浏览器没有让声音处理开始（${ctx.state}）`);
        const src = ctx.createMediaStreamSource(this.stream);
        const emit = (f32) => {
          this.chunks++;
          this.onChunk(toInt16(f32));
        };
        try {
          if (!ctx.audioWorklet || typeof root.AudioWorkletNode !== 'function') throw new Error('没有 AudioWorklet');
          await ctx.audioWorklet.addModule(this.workletUrl);
          const node = new root.AudioWorkletNode(ctx, 'pcm-tap', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
          node.port.onmessage = (e) => emit(e.data);
          src.connect(node);
          this.node = node;
          this.kind = 'worklet';
        } catch (e) {
          // 老办法：ScriptProcessor（要接到输出上才会运行，所以后面接一个音量为 0 的节点）
          const node = ctx.createScriptProcessor(2048, 1, 1);
          const buf = new Float32Array(CHUNK);
          let n = 0;
          node.onaudioprocess = (ev) => {
            const ch = ev.inputBuffer.getChannelData(0);
            let i = 0;
            while (i < ch.length) {
              const take = Math.min(ch.length - i, CHUNK - n);
              buf.set(ch.subarray(i, i + take), n);
              n += take;
              i += take;
              if (n === CHUNK) {
                emit(buf.slice(0));
                n = 0;
              }
            }
          };
          const mute = ctx.createGain();
          mute.gain.value = 0;
          src.connect(node);
          node.connect(mute);
          mute.connect(ctx.destination);
          this.node = node;
          this.kind = 'script';
        }
        return this.kind;
      } catch (e) {
        this.stop();
        throw e;
      }
    }

    stop() {
      const ctx = this.ctx;
      this.ctx = null;
      try {
        if (this.node) {
          if (this.node.port) this.node.port.onmessage = null;
          else this.node.onaudioprocess = null;
          this.node.disconnect();
        }
      } catch (e) {
        /* 已经断开了 */
      }
      this.node = null;
      if (ctx) ctx.close().catch(() => {});
    }
  }

  return { PcmTap, toInt16, frame, RATE, CHUNK, HEADER_BYTES };
});
