/**
 * 把浏览器语音识别（Web Speech API）的结果整理成发给服务器的消息。
 * capture.html 在浏览器里用它；测试（test/asrClient.test.js、sim/e2e.js）用的也是这同一份代码。
 *
 * 修正了旧版的两个问题：
 *  1. Chrome 的"中间结果"经常被拆成两段（较稳定的前半 + 不稳定的后半），
 *     旧版逐段发送，服务器会把后半句的几个字单独拿去翻译 → 大屏跳出莫名其妙的碎片。
 *     现在把所有未定稿的段拼成完整的一句再发。
 *  2. Chrome 的识别会话会自动断开（onend），断开时正在说的那句话没有 final，
 *     旧版就把这句话丢了。现在断开时把它当作一句完整的话补发出去（flushPending）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AsrClient = api;
})(typeof self !== 'undefined' ? self : this, function () {
  class AsrResultTracker {
    /**
     * @param {object} opts
     * @param {function} opts.send  ({ utteranceId, text, final, reason? }) => void
     * @param {number} [opts.startUtteranceId]
     */
    constructor({ send, startUtteranceId = 1 }) {
      this.send = send;
      this.utteranceId = startUtteranceId;
      this.finalsSent = 0;
      this.lastInterim = '';
      this.closed = false;
    }

    /** 每次识别会话开始（onstart）时调用：新会话的 results 列表从头开始 */
    beginSession() {
      this.finalsSent = 0;
      this.lastInterim = '';
      this.closed = false;
    }

    /**
     * 处理一次 onresult 事件。
     * @returns {{ finals: string[], interim: string }} 给界面显示用
     */
    handleResult(event) {
      // 这个会话已经补发过（flushPending）：之后迟到的结果不再处理，否则同一句话会发两遍
      if (this.closed) return { finals: [], interim: '' };
      const results = event.results;
      if (results.length < this.finalsSent) this.finalsSent = 0; // 保险：浏览器换了新会话
      const finals = [];
      let i = this.finalsSent;
      while (i < results.length && results[i].isFinal) {
        const text = transcriptOf(results[i]);
        if (text.trim()) {
          this.send({ utteranceId: this.utteranceId, text, final: true });
          finals.push(text);
          this.utteranceId += 1;
        }
        this.lastInterim = '';
        i += 1;
      }
      this.finalsSent = i;

      let interim = '';
      for (let j = i; j < results.length; j++) {
        if (!results[j].isFinal) interim += transcriptOf(results[j]);
      }
      if (interim !== this.lastInterim) {
        this.lastInterim = interim;
        if (interim.trim()) this.send({ utteranceId: this.utteranceId, text: interim, final: false });
      }
      return { finals, interim };
    }

    /** 识别会话结束（onend）时调用：还没定稿的那句话直接当作完整的一句发出去，免得丢失 */
    flushPending(reason = 'end') {
      const text = this.lastInterim;
      this.lastInterim = '';
      this.closed = true;
      if (text && text.trim()) {
        this.send({ utteranceId: this.utteranceId, text, final: true, reason });
        this.utteranceId += 1;
        return text;
      }
      return '';
    }
  }

  function transcriptOf(result) {
    return (result && result[0] && result[0].transcript) || '';
  }

  return { AsrResultTracker };
});
