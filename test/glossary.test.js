const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { Glossary, parseSermonTerms } = require('../lib/glossary');

const glossary = Glossary.load({
  glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
  correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
});

test('识别错字被纠正成正确的圣经用语', () => {
  const cases = [
    ['必有童女怀孕生子给他起名叫一马内力', '以马内利'],
    ['那些法力赛人自以为义', '法利赛人'],
    ['也和华是我的牧者', '耶和华'],
    ['真言第三章说', '箴言第三章'],
    ['我们不是靠行律法成义', '称义'],
    ['就像亚伯拉汗信神', '亚伯拉罕'],
    ['耶稣在撒马利亚遇到一个妇人', '撒玛利亚'],
    ['非立比书四章十三节', '腓立比书'],
    ['哥林多钱书十三章', '哥林多前书'],
    ['请大家翻开以赛雅书', '以赛亚书'],
    ['他的恩点够我们用', '恩典'],
    ['哈里路亚赞美主', '哈利路亚'],
    ['米赛亚来了', '弥赛亚'],
    ['我们一起来读使徒行转', '使徒行传'],
  ];
  for (const [input, expected] of cases) {
    const out = glossary.correct(input).text;
    assert.ok(out.includes(expected), `${input} → ${out}（应包含 ${expected}）`);
  }
});

test('正常的句子不会被误改', () => {
  const normal = [
    '我们要完成义务', '这是自家的事情', '耶稣就是主', '我哥哥他说', '把福音传到人的心里', '一马当先',
    '生灵涂炭', '包罗万象', '十全十美', '今天天气很好', '我们大家一起来', '他是一个好人', '各个方面都很好',
    '我们要有信心', '主日学的老师', '这个比喻告诉我们', '他们一起去吃饭', '感谢主的恩典', '我们来看路加福音十五章',
    '父亲看见他就动了慈心', '他花尽了一切', '我要起来到我父亲那里去', '真理使你们得以自由', '这是一个非常熟悉的故事',
    '我们一起来祷告', '请大家站起来', '弟兄姊妹平安', '上帝爱世人', '你们要彼此相爱', '他成了我们的救主',
    '以色列人出埃及', '约翰福音三章十六节', '耶和华是我的牧者', '在十字架上', '圣灵充满', '我们都是罪人',
    '在小组里面分享', '这是一片树林', '他在做公益活动', '他们关系很暧昧', '他拿着一副手术刀', '他做了一台手术',
    '你没有办法接受一粒沙', '一个人有两个儿子',
  ];
  for (const s of normal) {
    const r = glossary.correct(s);
    assert.strictEqual(r.text, s, `不应该改动：${s} → ${r.text}（${r.changes.map((c) => `${c.from}→${c.to}`).join(',')}）`);
  }
});

test('术语查找：长词优先、不重叠', () => {
  const found = glossary.findTerms('请看撒玛利亚人的比喻和约翰福音');
  const zh = found.map((t) => t.zh);
  assert.ok(zh.includes('撒玛利亚人'));
  assert.ok(!zh.includes('撒玛利亚'));
  assert.ok(zh.includes('约翰福音'));
});

test('断句保护范围包含术语和章节号', () => {
  const text = '我们来看路加福音十五章十一到三十二节';
  const spans = glossary.protectedSpans(text);
  const covered = (a, b) => spans.some(([s, e]) => s <= a && e >= b);
  assert.ok(covered(text.indexOf('路加福音'), text.indexOf('路加福音') + 4));
  assert.ok(covered(text.indexOf('十五章'), text.length));
});

test('今日讲道信息里的 "中文=Español" 行成为当天术语', () => {
  const entries = parseSermonTerms('题目：浪子回头\n王牧师=pastor Wang\n青田 = Qingtian\n这一行没有等号');
  assert.deepStrictEqual(entries.map((e) => [e.zh, e.es]), [['王牧师', 'pastor Wang'], ['青田', 'Qingtian']]);
  const g = Glossary.load({
    glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
    correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
  });
  g.setExtraEntries(entries);
  assert.ok(g.findTerms('今天王牧师要讲道').some((t) => t.es === 'pastor Wang'));
  assert.ok(g.deeplEntries().some(([zh]) => zh === '王牧师'));
});

test('DeepL 术语表里没有一字词和标了 nodeepl 的词', () => {
  const entries = glossary.deeplEntries();
  assert.ok(entries.length > 200);
  assert.ok(entries.every(([zh]) => zh.length >= 2));
  assert.ok(!entries.some(([zh]) => zh === '雅各' || zh === '称义' || zh === '新约'));
  assert.ok(entries.some(([zh, es]) => zh === '耶和华' && es === 'Señor'), JSON.stringify(entries.find(([zh]) => zh === '耶和华')));
});

test('讲道录音测试里发现的错字（v3 补充）', () => {
  const cases = [
    ['你在组里面分享', '在主里面'],
    ['我们在竹里面要醒着', '在主里面'],
    ['你这个鼠龄沉睡的人', '属灵沉睡'],
    ['把查验圈起来', '察验'],
    ['写给以佛所教会', '以弗所教会'],
    ['今天的以夫所属因为', '以弗所书'],
    ['我们从一幅手术第五章', '以弗所书第五章'],
    ['临到那被逆之子', '悖逆之子'],
    ['封耶稣的命祷告', '奉耶稣的名'],
    ['大家说阿妹', '阿们'],
  ];
  for (const [input, expected] of cases) {
    const out = glossary.correct(input).text;
    assert.ok(out.includes(expected), `${input} → ${out}（应包含 ${expected}）`);
  }
});

test('纠错表的 "@ 上下文"：两种写法都是正常词语时，只在相关的话里改', () => {
  assert.strictEqual(glossary.correct('一切良善公益诚实').text, '一切良善公义诚实');
  assert.strictEqual(glossary.correct('神是公益的神').text, '神是公义的神');
  assert.strictEqual(glossary.correct('他在做公益活动').text, '他在做公益活动');
  assert.strictEqual(glossary.correct('从前你们是暧昧的').text, '从前你们是暗昧的');
  assert.strictEqual(glossary.correct('他们关系很暧昧').text, '他们关系很暧昧');
});

test('今日讲道信息里写了书卷名：这个书卷名放宽比对', () => {
  const g = Glossary.load({
    glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
    correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
  });
  const s1 = '今天我们从一副手术第五章这段经文来学习';
  const s2 = '乙方所述大家注意';
  assert.strictEqual(g.correct(s1).text, s1, '没写今日讲道信息时不改');
  assert.strictEqual(g.correct(s2).text, s2);
  g.setTodayText('题目：梦游症候群\n经文：以弗所书 5:6-14');
  assert.strictEqual(g.correct(s1).text, '今天我们从以弗所书第五章这段经文来学习');
  assert.strictEqual(g.correct(s2).text, '以弗所书大家注意');
  // 放宽也有底线：后面紧跟着能组成别的词的字就不改；别的书卷名不放宽
  assert.strictEqual(g.correct('他拿着一副手术刀').text, '他拿着一副手术刀');
  assert.strictEqual(g.correct('一个手术很成功').text, '一个手术很成功');
  // 贴了整段经文时，只有书卷名、人名、地名放宽；经文里的一般用语不放宽
  g.setTodayText('经文：以弗所书 5:6-14\n6 不要被人虚浮的话欺哄；因这些事，神的忿怒必临到那悖逆之子。');
  assert.strictEqual(g.correct('就会把那些虚妄的话').text, '就会把那些虚妄的话');
  assert.strictEqual(g.correct('今天的一副手术因为').text, '今天的以弗所书因为');
});

test('书卷名后面的"X张"改成"X章"，别的"张"不动', () => {
  assert.strictEqual(glossary.correct('这个以赛亚书六十张第一节').text, '这个以赛亚书六十章第一节');
  assert.strictEqual(glossary.correct('罗马书的第八张十八节').text, '罗马书的第八章十八节');
  assert.strictEqual(glossary.correct('请看下一张').text, '请看下一张');
  assert.strictEqual(glossary.correct('这是第四张图片').text, '这是第四张图片');
});

test('纠错表不把更长的术语改坏（"以萨 => 以撒" 不改"以萨迦"）；术语表扩充后不误改常见的话', () => {
  const g = Glossary.load({ glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'), correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt') });
  assert.strictEqual(g.correct('利亚给他起名叫以萨迦').text, '利亚给他起名叫以萨迦');
  assert.strictEqual(g.correct('亚伯拉罕的儿子以萨').text, '亚伯拉罕的儿子以撒');
  for (const t of [
    '当我们看到神的荣耀的时候', // 不能改成"得荣耀"
    '整本圣经有四分之一都是讲未来的事', // 不能改成"十分之一"
    '宣教是我们每一个人的使命', // 不能改成"宣教士"
    '他用大力拉开这扇门', // 不能改成"大利拉"
    '我们以立法的方式来保护', // 不能改成"以利法"
    '神得到荣耀',
    '只有米粒大小',
  ]) assert.strictEqual(g.correct(t).text, t, t);
  // 补充的书卷名、地名、人名
  assert.strictEqual(g.correct('我们来看历代记上第十章').text, '我们来看历代志上第十章');
  assert.strictEqual(g.correct('耶路撒冷就是西安，以色列的圣山').text, '耶路撒冷就是锡安，以色列的圣山');
  assert.strictEqual(g.correct('我去过西安旅游').text, '我去过西安旅游');
  assert.strictEqual(g.correct('大伟杀了歌利亚').text, '大卫杀了歌利亚');
  assert.strictEqual(g.correct('我的朋友张大伟').text, '我的朋友张大伟');
});

test('Azure 热词：书卷名、人名、地名优先；标了 nophrase 的不放；最多 2000 个', () => {
  const { buildPhraseList } = require('../lib/azureSpeech');
  const g = Glossary.load({ glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'), correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt') });
  const list = buildPhraseList({ glossary: g });
  assert.ok(list.length > 800 && list.length <= 1500, `${list.length} 个`);
  assert.ok(!list.includes('祷告') && !list.includes('神就是爱'), 'nophrase 的词不放');
  assert.ok(list.indexOf('希西家') < list.indexOf('圣灵充满'), '人名在一般用语前面');
  assert.ok(list.includes('回转') && list.includes('殿里面'), '纠错表里改成的词也在');
  assert.strictEqual(buildPhraseList({ glossary: g, max: 100 }).length, 100);
  assert.ok(buildPhraseList({ glossary: g, max: 99999 }).length <= 2000);
});

test('纠错表的 re: 正则（4.10）："五个瓦""31个锅"→"五个王""31个王"，只在讲列王、打仗的书卷时改；"一个玩游戏"不动', () => {
  const joshua = { hotBooks: ['约书亚记'] };
  const cases = [
    ['以色列人就抓住了这五个瓦', '以色列人就抓住了这五个王'],
    ['总共打了31个锅吧。', '总共打了31个王吧。'],
    ['东面的那两个玩的话', '东面的那两个王的话'],
    ['击败南方的五个瓦以及北方的联军', '击败南方的五个王以及北方的联军'],
    ['都有哪些网总共列了', '都有哪些王总共列了'],
  ];
  for (const [input, expected] of cases) assert.strictEqual(glossary.correct(input, joshua).text, expected, input);
  // 不是在讲这些书卷：不改
  assert.strictEqual(glossary.correct('总共打了31个锅吧。').text, '总共打了31个锅吧。');
  // 后面接着别的字（组成了别的词）：不改
  for (const s of ['我们试着从一个玩游戏的角度', '这五个网友', '我洗了两个碗筷']) assert.strictEqual(glossary.correct(s, joshua).text, s, s);
  // 正则写错了的一行不用，也不影响别的
  const { parseCorrections } = require('../lib/glossary');
  const bad = parseCorrections('re:([abc => x\n公益 => 公义 @ 神');
  assert.strictEqual(bad.length, 1);
});

test('纠错表的 "@@ 书卷名"（4.10）：今天讲的是这卷书（讲道信息里写了，或者讲道里提到好几次）才改', () => {
  assert.strictEqual(glossary.correct('就出现了新的角色叫机变', { hotBooks: ['约书亚记'] }).text, '就出现了新的角色叫基遍');
  assert.strictEqual(glossary.correct('这个人很机变').text, '这个人很机变');
  const g = Glossary.load({
    glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
    correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
  });
  g.setTodayText('经文：约书亚记 9 章');
  assert.strictEqual(g.correct('机变人来求和').text, '基遍人来求和');
  assert.strictEqual(g.correct('打这个机变哇').text, '打这个基遍哇');
});

test('今天这卷书里的两个字的人名地名（4.10）：读音完全一样的错字改过来，常用词、虚词开头的不改', () => {
  const g = Glossary.load({
    glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
    correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
  });
  // 假装的"约书亚记"：这几个名字各出现好几次
  const fake = '立拿立拿立拿底璧底璧底璧基遍基遍基遍迦勒迦勒迦勒示剑示剑示剑利未利未利未耶末耶末耶末';
  g.bookText = (zh) => (zh === '约书亚记' ? fake : '');
  const joshua = { hotBooks: ['约书亚记'] };
  const fixes = [
    ['在利拿在拉吉', '在立拿在拉吉'],
    ['到了底壁啊', '到了底璧啊'],
    ['保护了畸变并且将', '保护了基遍并且将'],
    ['但是呢家乐选择了这个地方', '但是呢迦勒选择了这个地方'],
    ['有耶路撒冷耶莫拉吉', '有耶路撒冷耶末拉吉'],
  ];
  for (const [input, expected] of fixes) assert.strictEqual(g.correct(input, joshua).text, expected, input);
  const keep = [
    '这个事件很重要', // 分词词典里的词
    '这12块石头就立为一个记号', // "为"是虚词
    '这段经文我读了几遍', // 数词开头
    '神的道就是剑', // "是"开头
    '我们去家乐福买东西', // "家乐"在"家乐福"里面
  ];
  for (const s of keep) assert.strictEqual(g.correct(s, joshua).text, s, s);
  // 今天讲的不是这卷书：不改
  assert.strictEqual(g.correct('在利拿在拉吉').text, '在利拿在拉吉');
  // 和合本还没载入好：不改，也不出错
  g.bookText = () => '';
  assert.strictEqual(g.correct('在利拿在拉吉', { hotBooks: ['士师记'] }).text, '在利拿在拉吉');
});

test('现场讲道里的错词（4.12）：改过来；长得一样但意思正常的不动', () => {
  const g = Glossary.load({
    glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
    correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
  });
  const fixes = [
    ['我报给你们大写的信息', '我报给你们大喜的信息'],
    ['道造成了肉身住在我们中间', '道成了肉身住在我们中间'],
    ['乌鸦人在野地里', '牧羊人在野地里'],
    ['那天时，向牧羊人报了一个大喜的信息', '那天使，向牧羊人报了一个大喜的信息'],
    ['就是天时在葬在他们的身旁', '就是天使在站在他们的身旁'],
    ['你知道艺术是为我降生的吗', '你知道耶稣是为我降生的吗'],
    ['我们里面的句话就是比较', '我们里面的惧怕就是比较'],
    ['这里没有说有一个因海为民出生了', '这里没有说有一个婴孩为民出生了'],
    ['你里面的有一些苦读', '你里面的有一些苦毒'],
    ['为什么他还要节选友大', '为什么他还要拣选犹大'],
    ['从神的神判里面', '从神的审判里面'],
    ['所以救助是为你们生的', '所以救主是为你们生的'],
  ];
  for (const [input, expected] of fixes) assert.strictEqual(g.correct(input).text, expected, input);
  const keep = [
    '以利亚的时候乌鸦叼饼来', '他是学艺术的', '每一个人都喜欢艺术', '造成了很多的问题', '我说的这句话是真的', '他在学校里面苦读了三年',
    '山虽因海涨而战抖', '神判断人不看外表', '神判我们无罪', '我们的青少年很烦心', '教会要救助穷人', '第三天时在坟墓里', '每天时时祷告', '我们去罗马超市',
  ];
  for (const s of keep) assert.strictEqual(g.correct(s).text, s, s);
});

test('4.12 福音书、圣诞节的用语在术语表里（翻译时提示，识别时当热词）', () => {
  const g = Glossary.load({
    glossaryPath: path.join(__dirname, '..', 'data', 'glossary.tsv'),
    correctionsPath: path.join(__dirname, '..', 'data', 'corrections.txt'),
  });
  const es = (zh) => (g.findTerms(zh).find((t) => t.zh === zh) || {}).es;
  assert.match(es('马槽'), /pesebre/);
  assert.match(es('牧羊人'), /pastor/);
  assert.match(es('惧怕'), /temor|temer|miedo/);
  assert.match(es('记号'), /señal/);
  assert.match(es('道成了肉身'), /Verbo/);
  const { buildPhraseList } = require('../lib/azureSpeech');
  const phrases = buildPhraseList({ glossary: g });
  for (const w of ['马槽', '牧羊人', '婴孩', '道成了肉身']) assert.ok(phrases.includes(w), w);
  assert.ok(phrases.length <= 1500);
});
