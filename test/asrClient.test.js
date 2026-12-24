const test = require('node:test');
const assert = require('node:assert');
const { AsrResultTracker } = require('../public/asr-client');

function ev(parts) {
  const results = parts.map(([transcript, isFinal]) => {
    const r = { isFinal, length: 1 };
    r[0] = { transcript };
    return r;
  });
  return { resultIndex: 0, results };
}

test('中间结果被 Chrome 拆成两段时，拼成完整的一句再发送', () => {
  const sent = [];
  const t = new AsrResultTracker({ send: (m) => sent.push(m) });
  t.beginSession();
  t.handleResult(ev([['我们今天要', false], ['来看', false]]));
  assert.deepStrictEqual(sent.at(-1), { utteranceId: 1, text: '我们今天要来看', final: false });
});

test('定稿结果按顺序发送，每句一个编号', () => {
  const sent = [];
  const t = new AsrResultTracker({ send: (m) => sent.push(m) });
  t.beginSession();
  t.handleResult(ev([['第一句', true], ['第二', false]]));
  t.handleResult(ev([['第一句', true], ['第二句', true], ['第三', false]]));
  const finals = sent.filter((m) => m.final);
  assert.deepStrictEqual(finals.map((m) => [m.utteranceId, m.text]), [[1, '第一句'], [2, '第二句']]);
  assert.deepStrictEqual(sent.at(-1), { utteranceId: 3, text: '第三', final: false });
});

test('识别会话中断时，没定稿的那句补发成 final，之后迟到的结果不重复发送', () => {
  const sent = [];
  const t = new AsrResultTracker({ send: (m) => sent.push(m) });
  t.beginSession();
  t.handleResult(ev([['一只羊丢了牧人就', false]]));
  t.flushPending('end');
  assert.deepStrictEqual(sent.at(-1), { utteranceId: 1, text: '一只羊丢了牧人就', final: true, reason: 'end' });
  const before = sent.length;
  t.handleResult(ev([['一只羊丢了牧人就去找', true]])); // 会话结束后迟到的结果
  assert.strictEqual(sent.length, before);
  t.beginSession();
  t.handleResult(ev([['去找那一只', false]]));
  assert.deepStrictEqual(sent.at(-1), { utteranceId: 2, text: '去找那一只', final: false });
});

test('内容没变化时不重复发送', () => {
  const sent = [];
  const t = new AsrResultTracker({ send: (m) => sent.push(m) });
  t.beginSession();
  t.handleResult(ev([['感谢主', false]]));
  t.handleResult(ev([['感谢主', false]]));
  assert.strictEqual(sent.length, 1);
});
