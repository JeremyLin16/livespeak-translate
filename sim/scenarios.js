/**
 * 模拟测试用的讲道脚本和场景。
 *
 * 每一行：
 *   zh   讲员实际说的话（带标点，只用于核对；模拟"识别不出标点"时会去掉）
 *   asr  语音识别实际识别出的文字（有同音错字时才写；不写就等于 zh）
 *   es   参考译文（模拟翻译用来生成"看起来真实"的西班牙语字幕）
 *   pause 这句说完后停顿多久（毫秒）；小于约 650ms 时浏览器不会判定"一句话结束"
 */

const { LINES } = require('./demoSermon');

// 场景一、五、六用：路加福音 15 章开头，正常语速，句子之间有停顿
const LUKE_INTRO = [
  { zh: '弟兄姊妹，平安！', es: '¡Hermanos, la paz del Señor sea con vosotros!' },
  { zh: '今天我们要一起来看路加福音第十五章。', es: 'Hoy vamos a ver juntos el capítulo 15 de Lucas.' },
  { zh: '这一章里面，耶稣讲了三个比喻。', es: 'En este capítulo Jesús cuenta tres parábolas.' },
  { zh: '失羊的比喻，失钱的比喻，还有浪子的比喻。', es: 'La parábola de la oveja perdida, la de la moneda perdida y la del hijo pródigo.' },
  { zh: '那时，众税吏和罪人都挨近耶稣，要听他讲道。', es: 'Muchos recaudadores de impuestos y pecadores venían a escuchar a Jesús.' },
  { zh: '法利赛人和文士私下议论说：这个人接待罪人，又同他们吃饭。', asr: '法力赛人和文士私下议论说这个人接待罪人又同他们吃饭', es: 'Los fariseos y los maestros de la ley se quejaban: «Este recibe a los pecadores y hasta come con ellos».' },
  { zh: '大家想一想，耶稣为什么要讲这三个比喻呢？', es: 'Pensad un momento: ¿por qué contó Jesús estas tres parábolas?' },
  { zh: '因为他要告诉我们，神是怎样寻找失丧的人。', es: 'Porque quería mostrarnos cómo busca Dios a los perdidos.' },
  { zh: '一只羊丢了，牧人就把九十九只留在旷野，去找那一只。', es: 'Si se pierde una oveja, el pastor deja las noventa y nueve en el desierto y va tras la perdida.' },
  { zh: '一块钱丢了，妇人就点上灯，打扫屋子，细细地找。', es: 'Si se pierde una moneda, la mujer enciende la lámpara, barre la casa y busca con diligencia.' },
  { zh: '找到了以后，他们都非常欢喜。', es: 'Y cuando la encuentran, se alegran muchísimo.' },
  { zh: '耶稣说，一个罪人悔改，在天上也要这样为他欢喜。', es: 'Jesús dice que en el cielo hacen fiesta cuando un pecador se arrepiente.' },
  { zh: '阿们！', es: '¡Amén!' },
  { zh: '所以弟兄姊妹，你是不是也曾经是那只迷失的羊？', es: 'Así que, hermanos, ¿no fuisteis también vosotros esa oveja perdida?' },
  { zh: '神没有放弃你，他一直在寻找你。', es: 'Dios no se rindió contigo; te ha estado buscando todo el tiempo.' },
];

// 场景二、七用：浪子的比喻，语速快，几乎不停顿
const PRODIGAL_FAST = [
  { zh: '我们来看第三个比喻，就是浪子的比喻。', es: 'Veamos la tercera parábola, la del hijo pródigo.' },
  { zh: '一个人有两个儿子，小儿子对父亲说：父亲，请你把我应得的家业分给我。', es: 'Un hombre tenía dos hijos. El pequeño le dijo: «Padre, dame ya mi parte de la herencia».' },
  { zh: '父亲就把产业分给他们，过了不多几日，小儿子就把他一切所有的都收拾起来，', es: 'El padre repartió sus bienes entre los dos. A los pocos días, el pequeño recogió todo lo suyo' },
  { zh: '往远方去了，在那里任意放荡，浪费资财。', es: 'y se marchó a otro país, y allí malgastó el dinero viviendo sin control.' },
  { zh: '你们想想看，这个小儿子其实代表的是谁呢？', es: 'Pensadlo: ¿a quién representa en realidad este hijo menor?' },
  { zh: '他代表的，就是我们每一个离开神的人。', es: 'Representa a cada uno de nosotros cuando nos alejamos de Dios.' },
  { zh: '我们以为离开父亲的家就自由了，但是结果呢？', es: 'Pensamos que lejos de la casa del padre seremos libres, pero ¿cuál es el resultado?' },
  { zh: '他花尽了一切，又遇到那地方大遭饥荒，就穷苦起来。', es: 'Cuando ya no le quedaba nada, faltó la comida en aquel país y empezó a pasarlo mal.' },
  { zh: '他甚至去给人放猪，恨不得拿猪吃的豆荚充饥，也没有人给他。', es: 'Acabó cuidando cerdos, y con gusto se habría comido lo mismo que ellos, pero nadie se lo ofrecía.' },
  { zh: '他醒悟过来，就说：我父亲有多少的雇工，口粮有余，我倒在这里饿死吗？', es: 'Entonces abrió los ojos y pensó: «Los trabajadores de mi padre comen de sobra, ¡y yo aquí muriéndome de hambre!».' },
  { zh: '我要起来，到我父亲那里去。', es: 'Voy a volver a casa de mi padre.' },
  { zh: '弟兄姊妹，这就是悔改，悔改不只是难过，而是转身回到父亲那里。', es: 'Hermanos, esto es el arrepentimiento: no es solo sentir tristeza, sino volver a la casa del Padre.' },
  { zh: '相离还远，他父亲看见，就动了慈心，跑去抱着他的颈项，连连与他亲嘴。', es: 'De lejos, su padre ya lo había visto venir; conmovido, echó a correr, lo abrazó y lo besó una y otra vez.' },
  { zh: '你看，这个父亲不是在家里等着他，是跑出去迎接他。', es: 'Mirad: este padre no se quedó esperando en casa, sino que salió corriendo a recibirle.' },
  { zh: '这就是我们的神，他的恩典永远比我们的罪更大。', es: 'Así es nuestro Dios: su gracia siempre es más grande que nuestro pecado.' },
];

// 场景三用：读经 + 大量圣经人名、书卷名、神学词（识别常见同音错字）
const SCRIPTURE_TERMS = [
  { zh: '请大家翻开以赛亚书第七章十四节。', asr: '请大家翻开以赛雅书第七章十四节', es: 'Por favor, abrid Isaías capítulo 7, versículo 14.' },
  { zh: '因此，主自己要给你们一个兆头，', es: 'El propio Señor os va a dar una señal:' },
  { zh: '必有童女怀孕生子，给他起名叫以马内利。', asr: '必有童女怀孕生子给他起名叫一马内力', es: 'una virgen quedará embarazada, tendrá un hijo y le pondrá Emanuel.' },
  { zh: '以马内利翻出来，就是神与我们同在。', asr: '一马内利翻出来就是神与我们同在', es: 'Emanuel significa: Dios con nosotros.' },
  { zh: '耶和华是我的牧者，我必不至缺乏。', asr: '也和华是我的牧者我必不至缺乏', es: 'El Señor es mi pastor: no me va a faltar nada.' },
  { zh: '箴言第三章说，你要专心仰赖耶和华，', asr: '真言第三章说你要专心仰赖也和华', es: 'Proverbios 3 dice que pongas toda tu confianza en el Señor' },
  { zh: '不可倚靠自己的聪明。', es: 'y que no te fíes solo de lo que tú sabes.' },
  { zh: '罗马书八章二十八节说，万事都互相效力，', asr: '罗马书八章二十八节说万事都互相效率', es: 'Romanos 8:28 dice que Dios hace que todo ayude al bien' },
  { zh: '叫爱神的人得益处。', es: 'de quienes lo aman.' },
  { zh: '保罗在加拉太书里面讲因信称义。', asr: '保罗在加拉太书里面讲因信成义', es: 'Pablo, en Gálatas, habla de la justificación por la fe.' },
  { zh: '我们不是靠行律法称义，乃是因信耶稣基督称义。', asr: '我们不是靠行律法成义乃是因信耶稣基督成义', es: 'No somos justos ante Dios por cumplir la ley, sino por creer en Jesucristo.' },
  { zh: '就像亚伯拉罕信神，这就算为他的义。', asr: '就像亚伯拉汗信神这就算为他的义', es: 'Como Abraham: creyó a Dios, y Dios lo aceptó como justo.' },
  { zh: '那些法利赛人自以为义，看不起别人。', asr: '那些法力赛人自以为义看不起别人', es: 'Aquellos fariseos se creían muy justos y miraban a los demás por encima del hombro.' },
  { zh: '耶稣在撒玛利亚遇到一个打水的妇人。', asr: '耶稣在撒马利亚遇到一个打水的妇人', es: 'En Samaria, Jesús encontró a una mujer que venía a sacar agua.' },
  { zh: '腓立比书四章十三节：我靠着那加给我力量的，凡事都能做。', asr: '非立比书四章十三节我靠着那加给我力量的凡事都能做', es: 'Filipenses 4:13: con la fuerza que él me da, puedo con todo.' },
  { zh: '哥林多前书十三章：爱是恒久忍耐，又有恩慈。', asr: '哥林多钱书十三章爱是恒久忍耐又有恩慈', es: '1 Corintios 13: el amor tiene paciencia y es bondadoso.' },
];

// 场景四用：说话一顿一顿、很多口头禅和会众回应
const CHOPPY = [
  { zh: '嗯', es: '', pause: 900 },
  { zh: '那个', es: '', pause: 1000 },
  { zh: '我们今天', es: 'Hoy', pause: 900 },
  { zh: '要一起来学习一个很重要的真理。', es: 'vamos a aprender juntos una verdad muy importante.' },
  { zh: '神爱我们。', es: 'Dios nos ama.' },
  { zh: '对不对？', es: '¿Verdad?' },
  { zh: '阿们。', es: 'Amén.' },
  { zh: '就是说', es: '', pause: 900 },
  { zh: '不管你过去做过什么，', es: 'No importa lo que hayas hecho en el pasado:' },
  { zh: '神都愿意', es: 'Dios siempre está dispuesto', pause: 850 },
  { zh: '接纳你。', es: 'a recibirte.' },
  { zh: '好。', es: 'Bien.' },
  { zh: '我们一起来祷告。', es: 'Oremos juntos.' },
  { zh: '哈利路亚！', es: '¡Aleluya!' },
  { zh: '感谢主。', es: 'Gracias al Señor.' },
];

// 场景八用：讲几句 → 长时间安静（祷告/唱诗）→ 再讲几句
const WITH_LONG_SILENCE = [
  { zh: '现在请大家低头，我们安静祷告。', es: 'Ahora inclinemos la cabeza y oremos en silencio.', pause: 25000 },
  { zh: '好，我们继续来看第二十节。', es: 'Bien, sigamos con el versículo 20.' },
  { zh: '父亲看见他，就动了慈心。', es: 'Su padre lo vio y se conmovió.' },
];

const SCENARIOS = [
  // npm run demo 用的：MOCK_SCENARIO=gideon 时，模拟翻译照这份讲稿的参考译文出字幕
  { id: 'gideon', name: '示范讲道（士师记 6 章）', lines: LINES, rate: 4.4, pause: [150, 420], seed: 7 },
  {
    id: 'normal',
    name: '正常语速，句子之间有停顿',
    lines: LUKE_INTRO,
    rate: 4.2,
    pause: [800, 1600],
    seed: 11,
  },
  {
    id: 'fast',
    name: '语速快、几乎不停顿（很少出现"一句话结束"）',
    lines: PRODIGAL_FAST,
    rate: 5.6,
    pause: [120, 380],
    longPauseEvery: 6,
    seed: 22,
  },
  {
    id: 'terms',
    name: '读经 + 圣经人名/书卷名被识别成同音错字',
    lines: SCRIPTURE_TERMS,
    rate: 4.4,
    pause: [300, 1300],
    seed: 33,
  },
  {
    id: 'choppy',
    name: '说话一顿一顿、口头禅、会众回应（阿们/对不对）',
    lines: CHOPPY,
    rate: 3.6,
    pause: [900, 1500],
    seed: 44,
  },
  {
    id: 'restarts',
    name: 'Chrome 识别会话频繁中断重启 + 一次 2 秒断网',
    lines: [...LUKE_INTRO, ...PRODIGAL_FAST.slice(0, 8)],
    rate: 4.8,
    pause: [150, 1200],
    sessionMaxMs: [14000, 22000],
    networkGapAt: 30000,
    seed: 55,
  },
  {
    id: 'slowapi',
    name: '翻译接口很慢（0.8–2.8 秒）、10% 报错、4% 卡死不返回',
    lines: LUKE_INTRO,
    rate: 4.6,
    pause: [300, 1200],
    translate: { latencyMs: 800, jitterMs: 2000, failRate: 0.1, hangRate: 0.04, fallback: { latencyMs: 250, jitterMs: 250 } },
    seed: 66,
  },
  {
    id: 'punct',
    name: '语速快，但识别结果带标点',
    lines: PRODIGAL_FAST,
    rate: 5.6,
    pause: [120, 380],
    longPauseEvery: 6,
    punctuation: true,
    seed: 77,
  },
  {
    id: 'silence',
    name: '中间长时间安静（祷告/唱诗 25 秒）',
    lines: WITH_LONG_SILENCE,
    rate: 4.2,
    pause: [900, 1300],
    seed: 88,
  },
];

module.exports = { SCENARIOS, LUKE_INTRO, PRODIGAL_FAST, SCRIPTURE_TERMS, CHOPPY };
