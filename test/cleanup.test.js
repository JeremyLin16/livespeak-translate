const test = require('node:test');
const assert = require('node:assert');
const { cleanSpokenChinese } = require('../lib/textUtils');

test('口语清理：去掉语气词、口头禅"好"和口吃重复', () => {
  const cases = [
    ['今天是从以弗所书的第五章，好，', '今天是从以弗所书的第五章，'],
    ['从第六节到第十四节啊来看这个主题哈，', '从第六节到第十四节来看这个主题，'],
    ['研究的学者呢', '研究的学者'],
    ['叫叫做唐奈德麦克博士哈。', '叫做唐奈德麦克博士。'],
    ['脑波的现象好，为什么呢？', '脑波的现象，为什么呢？'],
    ['这个这个叫做状态解离啊，', '这个叫做状态解离，'],
    ['你你你会觉得', '你会觉得'],
    ['但是呢在医学上跟心理学上呢，', '但是在医学上跟心理学上，'],
    ['好，我们来看', '我们来看'],
  ];
  for (const [input, expected] of cases) assert.strictEqual(cleanSpokenChinese(input), expected, input);
});

test('口语清理：有意思的字不动', () => {
  const keep = ['为什么呢？', '那你呢？', '好不好？', '这个很好。', '大家好，今天', '哈利路亚！', '我们看哈巴谷书', '你干嘛？', '天天读经', '常常祷告', '谢谢大家', '阿们'];
  for (const s of keep) assert.strictEqual(cleanSpokenChinese(s), s, s);
});
