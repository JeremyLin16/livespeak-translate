#!/usr/bin/env node
/**
 * 字幕浮窗的端到端测试（开发用，可选）：真的打开 overlay/ 里的桌面小程序（Electron），检查
 *   连不上服务器时显示连接页、改地址后连上、字幕显示、按住拖动、拖角改大小、开着的时候又运行一次、位置和地址会记住。
 * 截图保存在 sim/output/overlay-*.png（背景透明）。
 *
 * 需要 playwright：npm i -D playwright；Linux 上要有图形界面（xvfb-run）。Windows、Mac 上也能运行（会用掉你自己浮窗的设置）。
 * 运行：node sim/overlay-e2e.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

let electron;
try {
  ({ _electron: electron } = require('playwright'));
} catch {
  console.error('需要先安装 playwright：npm i -D playwright');
  process.exit(1);
}
const { ensureElectron } = require('../overlay/launch');

const ROOT = path.join(__dirname, '..');
const { makeTempDataDir } = require('./tempData');
const DATA_DIR = makeTempDataDir(); // 测试时服务器写的东西不进 data/
const OUT = path.join(__dirname, 'output');
const PORT = Number(process.env.E2E_PORT || 3198);
const APP = path.join(ROOT, 'overlay', 'app');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const SAMPLES = [
  'De hecho, el sonambulismo, tanto en la medicina como en la psicología,',
  'se llama estado de disociación. Cuando una persona se encuentra en un sueño profundo,',
  'su corteza cerebral sufre de repente una especie de apagón y se enciende a medias.',
  'Sin embargo, el lóbulo frontal está dormido.',
];

function startServer(logDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, TRANSLATION_PROVIDER: 'mock', TRANSLATION_FALLBACK: 'none', PORT: String(PORT), LOG_DIR: logDir, DATA_DIR },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('讲道实时翻译已启动')) resolve(child);
    });
    child.on('exit', (code) => reject(new Error(`服务器启动失败 (${code}): ${out}`)));
  });
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const bin = await ensureElectron();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'overlay-e2e-'));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), APPDATA: path.join(home, 'AppData') };
  const extra = process.platform === 'linux' && process.getuid && process.getuid() === 0 ? ['--no-sandbox'] : [];
  const bounds = async (app) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());
  const check = (name, ok, detail = '') => {
    results.push(`${ok ? '✔' : '✘'} ${name}${detail ? `：${detail}` : ''}`);
    if (!ok) process.exitCode = 1;
  };

  // 1) 服务器还没开：显示连接页
  let app = await electron.launch({ executablePath: bin, args: [...extra, APP, '--reset', '--server', `localhost:${PORT}`], env });
  let page = await app.firstWindow();
  await sleep(2500);
  check('连不上服务器时显示连接页', page.url().includes('connect.html'));
  await page.screenshot({ path: path.join(OUT, 'overlay-connect.png'), omitBackground: true });

  // 2) 服务器开了：几秒内自动连上
  const server = await startServer(fs.mkdtempSync(path.join(os.tmpdir(), 'overlay-logs-')));
  try {
    for (let i = 0; i < 20 && !app.windows()[0].url().includes('display.html'); i++) await sleep(500);
    page = app.windows()[0];
    check('服务器开了以后自动连上', page.url().includes('display.html?overlay=1'));
    await sleep(800);
    const info = await page.evaluate(() => ({ overlay: document.documentElement.classList.contains('overlay'), bridge: Boolean(window.overlayHost), bg: getComputedStyle(document.body).backgroundColor }));
    check('浮窗样式（背景透明）', info.overlay && info.bridge && info.bg === 'rgba(0, 0, 0, 0)');
    const top = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isAlwaysOnTop());
    check('永远在最上层', top);

    // 3) 字幕
    for (const t of SAMPLES) {
      await page.evaluate((x) => window.__display.addCaption(x), t);
      await sleep(900);
    }
    await sleep(1500);
    const shown = await page.evaluate(() => document.querySelectorAll('.w.on').length);
    check('字幕显示出来', shown > 20, `${shown} 个词`);
    await page.screenshot({ path: path.join(OUT, 'overlay-captions.png'), omitBackground: true });

    // 3a) 没有字幕时自动隐去（4.14）：清空以后底色淡掉，只留一根光标；鼠标移上来又看得见；字幕一来马上出现
    const strip = () => page.evaluate(() => ({ alpha: Number((/rgba\(.*, ([\d.]+)\)/.exec(getComputedStyle(document.getElementById('stage')).backgroundColor) || [0, 1])[1]), caret: Number(getComputedStyle(document.querySelector('.waiting')).opacity) }));
    const full = await strip();
    await page.evaluate(() => window.__display.wipe());
    await sleep(2600);
    const idle = await strip();
    check('没有字幕：浮窗自动隐去，只留一根光标', full.alpha > 0.7 && idle.alpha < 0.05 && idle.caret > 0.3, `底色 ${full.alpha} → ${idle.alpha}，光标 ${idle.caret}`);
    await page.mouse.move(300, 80);
    await page.mouse.move(320, 90);
    await sleep(500);
    const hover = await strip();
    check('鼠标移上来：又看得见、可以拖', hover.alpha > 0.7, String(hover.alpha));
    await page.mouse.move(-5, -5);
    await page.evaluate(() => { window.__display.wipe(); window.__display.rest(); });
    for (const t of SAMPLES) await page.evaluate((x) => window.__display.addCaption(x), t);
    await sleep(600);
    const back = await strip();
    check('字幕一来马上出现', back.alpha > 0.7 && back.caret < 0.05, `底色 ${back.alpha}`);
    await sleep(3500);

    // 3b) 工具栏只有：透明度、A−、A+、关闭；拖"透明度"滑块只改背景（字不变透明），会记住
    await page.mouse.move(400, 60);
    await sleep(400);
    const tools = await page.evaluate(() =>
      [...document.querySelectorAll('#toolbar > *')].filter((el) => getComputedStyle(el).display !== 'none').map((el) => el.dataset.act || el.className),
    );
    check('工具栏很简洁（透明度、字号、样式、关闭）', JSON.stringify(tools) === JSON.stringify(['tb tb-range', 'smaller', 'bigger', 'style', 'quit']), tools.join(' / '));
    await page.evaluate(() => {
      const r = document.getElementById('alphaRange');
      r.value = '60';
      r.dispatchEvent(new Event('input'));
    });
    await sleep(700); // 背景颜色有 0.4 秒的过渡动画
    const bg = await page.evaluate(() => getComputedStyle(document.getElementById('stage')).backgroundColor);
    check('拖"透明度"滑块：背景变透明', /rgba\(17, 18, 21, 0\.4\d*\)/.test(bg), bg);
    await page.screenshot({ path: path.join(OUT, 'overlay-toolbar.png'), omitBackground: true });

    // 3c) 4.9：文字默认白色；点「样式」换成黄色、居中
    const ink0 = await page.evaluate(() => getComputedStyle(document.querySelector('.seg.new')).color);
    check('文字默认是白色', ink0 === 'rgb(255, 255, 255)', ink0);
    await page.mouse.move(420, 60);
    await sleep(300);
    await page.click('.toolbar [data-act="style"]');
    await sleep(300);
    await page.click('#stylePanel [data-ink="yellow"]');
    await page.click('#stylePanel [data-align="center"]');
    await sleep(400);
    const styled = await page.evaluate(() => {
      const vp = document.getElementById('viewport').getBoundingClientRect();
      return { color: getComputedStyle(document.querySelector('.seg.new')).color, left: Math.round(vp.left), right: Math.round(innerWidth - vp.right), width: Math.round((vp.width / innerWidth) * 100) };
    });
    // 4.10：居中 = 整块字幕在中间、左右留一样宽的边（默认九成宽），字一行写满再换行
    check('「样式」：换成黄色、居中（左右留的边一样宽）', styled.color === 'rgb(255, 228, 92)' && Math.abs(styled.left - styled.right) <= 2 && styled.width >= 82 && styled.width <= 90, JSON.stringify(styled));
    await page.screenshot({ path: path.join(OUT, 'overlay-style.png'), omitBackground: true });
    await page.click('#stylePanel [data-act="style"]');

    // 4) 拖角改大小（往左上拖 100×60）
    const b0 = await bounds(app);
    await page.mouse.move(b0.width - 6, b0.height - 6);
    await page.mouse.down();
    await page.mouse.move(b0.width - 106, b0.height - 66, { steps: 6 });
    await page.mouse.up();
    await sleep(500);
    const b1 = await bounds(app);
    check('拖右下角改大小', b1.width === b0.width - 100 && b1.height === b0.height - 60 && b1.x === b0.x && b1.y === b0.y, `${b0.width}×${b0.height} → ${b1.width}×${b1.height}`);

    // 5) 按住字幕拖动（模拟的鼠标事件跟着窗口一起动，所以这里只检查"动了"）
    await page.mouse.move(300, 60);
    await page.mouse.down();
    await page.mouse.move(330, 50, { steps: 3 });
    await page.mouse.up();
    await sleep(500);
    const b2 = await bounds(app);
    check('按住字幕拖动', b2.x !== b1.x || b2.y !== b1.y);

    // 5b) 开着的时候又运行了一次：真的再启动一个程序（参数由 Electron 转交，顺序会变），不能把服务器地址认错（4.14.1）
    const urls = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.webContents.getURL().replace(/[?&]prefs=.*/, '')));
    for (const [name, args, full] of [
      ['又双击一次（现在的写法）', [`--server=http://localhost:${PORT}`], false],
      ['又双击一次（旧的写法）', ['--server', `http://localhost:${PORT}`], false],
      ['再打开全屏字幕（现在的写法）', [`--server=http://localhost:${PORT}`, '--full'], true],
      ['再打开全屏字幕（旧的写法）', ['--server', `http://localhost:${PORT}`, '--full'], true],
    ]) {
      const code = await new Promise((r) => {
        const second = spawn(bin, [...extra, APP, ...args], { env, stdio: 'ignore' });
        const t = setTimeout(() => { second.kill(); r('没有退出'); }, 15000);
        second.on('exit', (c) => { clearTimeout(t); r(c); });
      });
      await sleep(1500);
      const now = await urls();
      const want = [`http://localhost:${PORT}/display.html?overlay=1`, ...(full ? [`http://localhost:${PORT}/display.html?full=1`] : [])];
      check(`浮窗开着，${name}：第二个程序自己退出，地址没有认错`, code === 0 && JSON.stringify(now.sort()) === JSON.stringify(want.sort()), code === 0 ? now.join('  ') : String(code));
      await app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) if (/full/.test(w.webContents.getURL())) w.close(); });
    }
    await app.close();

    // 6) 再打开：记住了服务器地址和位置
    app = await electron.launch({ executablePath: bin, args: [...extra, APP], env });
    page = await app.firstWindow();
    await sleep(2000);
    const b3 = await bounds(app);
    check('记住服务器地址', page.url().includes(`localhost:${PORT}/display.html`));
    check('记住位置和大小', b3.x === b2.x && b3.y === b2.y && b3.width === b2.width && b3.height === b2.height);
    const t = await page.evaluate(() => document.getElementById('alphaVal').textContent);
    check('记住透明度', t === '60%', t);
    const look = await page.evaluate(() => window.__display.look());
    check('记住文字颜色和位置', look.ink === 'yellow' && look.align === 'center', JSON.stringify(look));
    check('这些设置也交给了浮窗程序保管（用过以后从地址栏拿掉，自己刷新时不会退回旧的设置）', !/[?&]prefs=/.test(page.url()));
    // 刷新一下（Cmd+R）：还是现在的设置
    await page.evaluate(() => window.__display.setLook('ink', 'green'));
    await page.reload();
    await sleep(1500);
    const reloaded = await page.evaluate(() => window.__display.look());
    check('浮窗自己刷新以后：还是最新的设置', reloaded.ink === 'green', JSON.stringify(reloaded));
    await page.evaluate(() => window.__display.setLook('ink', 'yellow'));
    await sleep(800); // 浮窗程序过一会儿才写到硬盘上
    // 7) 网页自己记的设置没了（相当于服务器换了地址）：浮窗程序记着的还在
    await page.evaluate(() => localStorage.clear());
    await app.close();
    app = await electron.launch({ executablePath: bin, args: [...extra, APP], env });
    page = await app.firstWindow();
    await sleep(2000);
    const kept = await page.evaluate(() => ({ look: window.__display.look(), alpha: document.getElementById('alphaVal').textContent }));
    check('服务器换了地址（网页记的设置没了）：颜色、位置、透明度还在', kept.look.ink === 'yellow' && kept.look.align === 'center' && kept.alpha === '60%', JSON.stringify(kept));
    await app.close();
  } finally {
    server.kill();
  }
  console.log(results.join('\n'));
  console.log(`截图：${path.relative(ROOT, OUT)}/overlay-*.png`);
}

main().catch((e) => {
  console.log(results.join('\n')); // 做到一半出错：前面的结果也看得到
  console.error(e);
  process.exit(1);
});
