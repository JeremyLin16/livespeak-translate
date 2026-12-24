/**
 * 示范讲道《你靠着你这能力去》（士师记 6 章，约 8 分钟）：专门为这个程序写的，不是哪一位讲员的录音。
 * npm run demo（不需要任何 key，看看字幕是什么样子）和 npm run rehearsal（全系统彩排）都用它。
 *
 * 每一行：zh 讲员说的话（经文是和合本）；asr 识别引擎认错时写出来的字；es 参考译文；pause 说完以后停多久（毫秒）。
 */

const LINES = [
  { zh: '弟兄姊妹，平安！', es: '¡Hermanos, la paz del Señor sea con vosotros!', pause: 1100 },
  { zh: '今天我们要开始读一卷新的书，就是士师记。', asr: '今天我们要开始读一卷新的书，就是事实记。', es: 'Hoy empezamos a leer un libro nuevo: el libro de los Jueces.' },
  { zh: '请大家翻开士师记第六章，从第一节开始。', asr: '请大家翻开四世纪第六章，从第一节开始。', es: 'Por favor, abrid la Biblia en Jueces, capítulo 6, desde el versículo 1.', pause: 1300 },
  { zh: '我先给大家讲一下那个时候的背景。', es: 'Primero os explico el contexto de aquella época.' },
  { zh: '约书亚去世以后，以色列人没有了带领他们的人。', es: 'Después de la muerte de Josué, los israelitas se quedaron sin líder.' },
  { zh: '他们住在迦南地，周围的人都去拜巴力。', asr: '他们住在迦南地，周围的人都去拜巴黎。', es: 'Vivían en Canaán, y todos los pueblos de alrededor adoraban a Baal.' },
  { zh: '慢慢地，他们也跟着去拜了。', es: 'Poco a poco, ellos también empezaron a adorarlo.', pause: 900 },
  { zh: '士师记里面有一个循环，你会看到它出现了一次又一次。', asr: '事实记里面有一个循环，你会看到它出现了一次又一次。', es: 'En Jueces hay un ciclo que se repite una y otra vez.' },
  { zh: '百姓离弃神，神就让仇敌来欺压他们。', es: 'El pueblo abandona a Dios, y Dios permite que el enemigo lo oprima.' },
  { zh: '他们受不了了，就呼求神。', es: 'Cuando ya no pueden más, claman a Dios.' },
  { zh: '神听见了，就兴起一位士师来拯救他们。', asr: '神听见了，就兴起一位史诗来拯救他们。', es: 'Dios los escucha y levanta a un juez para salvarlos.' },
  { zh: '可是这位士师一死，他们又回到老样子。', es: 'Pero cuando ese juez muere, vuelven a lo mismo.', pause: 900 },
  { zh: '你有没有觉得，这个循环也很像我们自己？', es: '¿No os parece que este ciclo también se parece a nosotros?', pause: 1200 },
  { zh: '好，我们来看第一节。', es: 'Bien, vamos al versículo 1.' },
  { zh: '以色列人又行耶和华眼中看为恶的事，', es: 'Los israelitas volvieron a hacer lo que desagrada al Señor,' },
  { zh: '耶和华就把他们交在米甸人手里七年。', asr: '耶和华就把他们交在米店人手里七年。', es: 'y él los dejó en manos de los madianitas durante siete años.', pause: 1000 },
  { zh: '你注意这个"又"字。', es: 'Fijaos en la palabra "volvieron".' },
  { zh: '这不是第一次，也不是第二次。', es: 'No es la primera vez, ni la segunda.' },
  { zh: '米甸人有多厉害呢？', asr: '米店人有多厉害呢？', es: '¿Cómo de fuertes eran los madianitas?' },
  { zh: '圣经说，他们来的时候像蝗虫那样多。', es: 'La Biblia dice que llegaban como una plaga de langostas.' },
  { zh: '以色列人撒了种，还没有收割，他们就上来了。', es: 'Los israelitas sembraban, y antes de la cosecha ellos ya estaban allí.' },
  { zh: '粮食抢走了，牛羊也抢走了。', es: 'Se llevaban el grano, y también los bueyes y las ovejas.' },
  { zh: '以色列人只好躲到山洞里去住。', es: 'A los israelitas no les quedó más remedio que esconderse en cuevas.' },
  { zh: '你想一想，七年过这样的日子，是什么感觉？', es: 'Pensad: ¿cómo será vivir así siete años?', pause: 1200 },
  { zh: '到了这个时候，他们才想起来要呼求神。', es: 'Solo entonces se acordaron de clamar a Dios.' },
  { zh: '我们常常也是这样，对不对？', es: 'A nosotros nos pasa lo mismo, ¿verdad?' },
  { zh: '顺利的时候把神忘了，出了问题才来祷告。', es: 'Cuando todo va bien nos olvidamos de Dios, y solo oramos cuando hay problemas.' },
  { zh: '但是感谢主，神没有说，你们现在才来找我。', es: 'Pero, gracias a Dios, él no les dijo: "¿Ahora venís a buscarme?".' },
  { zh: '他听了他们的祷告。', es: 'Él escuchó su oración.', pause: 1300 },
  { zh: '神要用谁来拯救以色列人呢？', es: '¿A quién va a usar Dios para salvar a Israel?' },
  { zh: '他找到了一个人，名字叫基甸。', asr: '他找到了一个人，名字叫机电。', es: 'Encontró a un hombre que se llamaba Gedeón.' },
  { zh: '基甸那个时候在做什么呢？', asr: '机电那个时候在做什么呢？', es: '¿Y qué estaba haciendo Gedeón en ese momento?' },
  { zh: '他在酒醡那里打麦子。', es: 'Estaba trillando trigo en un lagar.' },
  { zh: '大家可能不知道，打麦子应该在什么地方。', es: 'Quizá no sabéis dónde se trillaba normalmente el trigo.' },
  { zh: '应该在高的地方，在外面，让风把糠吹走。', es: 'Se hacía en un lugar alto, al aire libre, para que el viento se llevara la paja.' },
  { zh: '可是基甸躲在一个坑里打麦子。', asr: '可是鸡店躲在一个坑里打麦子。', es: 'Pero Gedeón estaba trillando escondido en un hoyo.' },
  { zh: '为什么？因为他怕米甸人看见。', asr: '为什么？因为他怕米店人看见。', es: '¿Por qué? Porque tenía miedo de que lo vieran los madianitas.', pause: 1100 },
  { zh: '就在这个时候，耶和华的使者来了。', es: 'Justo en ese momento llegó el ángel del Señor.' },
  { zh: '使者对他说的第一句话是什么？', es: '¿Qué fue lo primero que le dijo?', pause: 900 },
  { zh: '大能的勇士啊，耶和华与你同在！', es: '"Valiente guerrero, ¡el Señor está contigo!".', pause: 1400 },
  { zh: '弟兄姊妹，你不觉得这句话很奇怪吗？', es: 'Hermanos, ¿no os parece extraño?' },
  { zh: '一个躲起来的人，神叫他大能的勇士。', es: 'A un hombre escondido, Dios lo llama valiente guerrero.' },
  { zh: '神看人和我们看人是不一样的。', es: 'Dios no ve a las personas como las vemos nosotros.' },
  { zh: '我们看见的是他现在的样子，', es: 'Nosotros vemos cómo es ahora;' },
  { zh: '神看见的是他靠着神可以成为的样子。', es: 'Dios ve lo que puede llegar a ser con su ayuda.', pause: 1200 },
  { zh: '也许你今天坐在这里，觉得自己什么都做不了。', es: 'Quizá hoy estás aquí sentado pensando que no sirves para nada.' },
  { zh: '可是神对你说的话，和你对自己说的话不一样。', es: 'Pero lo que Dios dice de ti no es lo que tú dices de ti mismo.', pause: 1200 },
  { zh: '我们继续往下看，基甸怎么回答呢？', asr: '我们继续往下看，机电怎么回答呢？', es: 'Sigamos: ¿cómo respondió Gedeón?' },
  { zh: '他说，主啊，耶和华若与我们同在，', es: 'Dijo: "Señor, si de verdad estás con nosotros,' },
  { zh: '我们为什么遭遇这一切的事呢？', es: '¿por qué nos pasa todo esto?".', pause: 1100 },
  { zh: '我觉得基甸很诚实。', asr: '我觉得几点很诚实。', es: 'Me parece que Gedeón es muy sincero.' },
  { zh: '他心里有问题，他就直接问神。', es: 'Tiene dudas en el corazón, y se las pregunta a Dios directamente.' },
  { zh: '你有没有问过神这样的问题？', es: '¿Alguna vez le has preguntado algo así a Dios?' },
  { zh: '主啊，你既然爱我，为什么我会失业？', es: 'Señor, si me amas, ¿por qué me he quedado sin trabajo?' },
  { zh: '为什么我的家人会生病？', es: '¿Por qué ha enfermado alguien de mi familia?', pause: 900 },
  { zh: '你可以把这些话都告诉神。', es: 'Puedes contarle todo eso a Dios.', pause: 1100 },
  { zh: '你看神怎么回答他。', es: 'Mirad cómo le responde Dios.' },
  { zh: '神没有跟他解释原因，', es: 'Dios no le explica el motivo;' },
  { zh: '神给了他一个使命。', es: 'le da una misión.' },
  { zh: '神说，你靠着你这能力去，从米甸人手里拯救以色列人。', asr: '神说，你靠着你这能力去，从米店人手里拯救以色列人。', es: 'Le dice: "Ve con esa fuerza que tienes y libra a Israel de los madianitas".', pause: 1300 },
  { zh: '基甸听了以后，马上说，我不行。', es: 'Al oírlo, Gedeón contesta enseguida: "Yo no puedo".' },
  { zh: '他说我家在玛拿西支派中是至贫穷的，', es: '"Mi familia es la más pobre de la tribu de Manasés,' },
  { zh: '我在我父家是至微小的。', es: 'y yo soy el menor de mi casa".', pause: 900 },
  { zh: '你看，他给了两个理由。', es: 'Fijaos: da dos razones.' },
  { zh: '第一个，我的家庭不行；第二个，我自己也不行。', es: 'Primero, mi familia no vale; segundo, yo tampoco.', pause: 1100 },
  { zh: '我们教会里也常常听到这样的话。', es: 'En la iglesia también oímos esto a menudo.' },
  { zh: '请你带小组，你说我没有恩赐。', es: '"¿Puedes dirigir el grupo?" "No tengo ese don".' },
  { zh: '请你出来作见证，你说我不会讲话。', es: '"¿Puedes dar tu testimonio?" "No sé hablar en público".' },
  { zh: '请你跟邻居传福音，你说我的西班牙语不好。', es: '"¿Puedes hablarle de Jesús a tu vecino?" "No hablo bien español".', pause: 1100 },
  { zh: '可是你听神怎么回答基甸。', asr: '可是你听神怎么回答机电。', es: 'Pero escuchad lo que Dios le contesta a Gedeón.' },
  { zh: '神没有说，你其实很厉害。', es: 'No le dice: "En realidad eres muy fuerte".' },
  { zh: '神说，我与你同在。', es: 'Le dice: "Yo estaré contigo".', pause: 1300 },
  { zh: '这就是答案。', es: 'Esa es la respuesta.' },
  { zh: '重点不是你有多大的能力，', es: 'Lo importante no es cuánta fuerza tienes,' },
  { zh: '重点是谁与你同在。', es: 'sino quién está contigo.', pause: 1300 },
  { zh: '我给大家讲一个例子。', es: 'Os pongo un ejemplo.' },
  { zh: '一个小孩子跟爸爸一起搬桌子，', es: 'Un niño ayuda a su padre a mover una mesa.' },
  { zh: '他用尽了全身的力气，桌子动了。', es: 'Empuja con todas sus fuerzas, y la mesa se mueve.' },
  { zh: '他很高兴地说，爸爸你看，我搬动了！', es: 'Muy contento, dice: "¡Mira, papá, la he movido!".' },
  { zh: '其实是谁在搬呢？是爸爸。', es: '¿Quién la movía en realidad? El padre.' },
  { zh: '但是爸爸很喜欢跟他一起搬。', es: 'Pero al padre le encanta hacerlo con él.' },
  { zh: '神用我们，也是这样。', es: 'Así nos usa Dios también a nosotros.', pause: 1300 },
  { zh: '后来基甸打仗的时候，本来有三万两千人。', asr: '后来几点打仗的时候，本来有三万两千人。', es: 'Más tarde, cuando Gedeón fue a la batalla, tenía treinta y dos mil hombres.' },
  { zh: '神说，人太多了。', es: 'Dios dijo: "Son demasiados".' },
  { zh: '最后只剩下多少人？三百人。', es: '¿Cuántos quedaron al final? Trescientos.' },
  { zh: '为什么神要这样做？', es: '¿Por qué hizo Dios eso?' },
  { zh: '因为神不要以色列人夸口说，是我们自己救了自己。', es: 'Para que Israel no presumiera diciendo: "Nos hemos salvado nosotros solos".', pause: 1300 },
  { zh: '所以今天我想请你记住三件事。', es: 'Así que hoy quiero que recordéis tres cosas.' },
  { zh: '第一，神听祷告，就算你很久没有来找他。', es: 'Primera: Dios escucha la oración, aunque lleves mucho tiempo sin buscarlo.', pause: 900 },
  { zh: '第二，神看见的你，比你自己看见的更多。', es: 'Segunda: Dios ve en ti más de lo que tú ves.', pause: 900 },
  { zh: '第三，神叫你去的时候，他会与你同去。', es: 'Tercera: cuando Dios te envía, él va contigo.', pause: 1200 },
  { zh: '这个星期，请你想一想，神叫你去做什么？', es: 'Esta semana, piensa: ¿a qué te está enviando Dios?' },
  { zh: '也许是给一个很久没有联系的朋友打电话。', es: 'Quizá a llamar a un amigo con el que hace mucho que no hablas.' },
  { zh: '也许是跟你的家人说一声对不起。', es: 'Quizá a pedir perdón a alguien de tu familia.', pause: 900 },
  { zh: '不要说我不行，要说，主啊，你与我同在。', es: 'No digas "no puedo"; di: "Señor, tú estás conmigo".', pause: 1300 },
  { zh: '我们一起来祷告。', es: 'Vamos a orar juntos.', pause: 1500 },
  { zh: '亲爱的天父，我们感谢你。', es: 'Querido Padre celestial, te damos gracias.' },
  { zh: '谢谢你听我们的祷告，谢谢你没有放弃我们。', es: 'Gracias por escuchar nuestra oración y por no rendirte con nosotros.' },
  { zh: '求你赐给我们信心，像基甸那样起来跟随你。', es: 'Danos fe para levantarnos y seguirte, como Gedeón.' },
  { zh: '奉主耶稣的名祷告，阿们！', asr: '奉主耶稣的名祷告，亚门！', es: 'En el nombre de Jesús. ¡Amén!' },
];

const PASSAGE = { book: '士师记', spec: '6:1-16' };

/** 固定种子的随机数：每次跑出来完全一样 */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const isWord = (ch) => /[㐀-鿿A-Za-z0-9]/.test(ch);

/**
 * 把讲稿变成 Azure 那样的识别记录（和 logs/*_asr.jsonl 同一种格式）：
 * 中间结果每 0.3 秒左右来一次、不带标点、比说话晚约 0.35 秒；停顿半秒多才给带标点的定稿（带每个字的时间）。
 */
function azureRows({ lines = LINES, seed = 7, charsPerSec = 4.4, startAt = 1767000000000 } = {}) {
  const rand = rng(seed);
  const between = (a, b) => a + rand() * (b - a);
  const rows = [];
  let t = 800; // 声音里的时间（毫秒）
  let id = 0;
  let u = []; // 这一句话里的字：{ ch, at（说完的时间）, dur }
  const flush = () => {
    if (!u.length) return;
    id++;
    const words = u.filter((c) => c.dur);
    const end = words[words.length - 1].at;
    const row = (at, text, final, audioMs, more = {}) => rows.push({ t: Math.round(startAt + at), sessionId: 'azure', utteranceId: id, text, final, audioMs: Math.round(audioMs), ...more });
    let last = '';
    for (let now = words[0].at + between(350, 650); now < end + 350; now += between(270, 360)) {
      const heard = words.filter((c) => c.at <= now - 350);
      const text = heard.map((c) => c.ch).join('');
      if (!text || text === last) continue;
      last = text;
      row(now, text, false, heard[heard.length - 1].at);
    }
    row(end + between(520, 700), u.map((c) => c.ch).join(''), true, end, { words: words.map((c) => [c.ch, Math.round(c.at - c.dur), Math.round(c.dur)]) });
    u = [];
  };
  for (const line of lines) {
    for (const ch of line.asr || line.zh) {
      if (!isWord(ch)) {
        u.push({ ch, at: t, dur: 0 });
        if (/[，；]/.test(ch)) t += between(60, 220);
        continue;
      }
      const dur = (1000 / charsPerSec) * between(0.7, 1.3);
      t += dur;
      u.push({ ch, at: t, dur });
    }
    const pause = line.pause || between(150, 420);
    if (pause >= 500 || t - u[0].at > 18000) flush();
    t += pause;
  }
  flush();
  return rows;
}

module.exports = { LINES, PASSAGE, azureRows };
