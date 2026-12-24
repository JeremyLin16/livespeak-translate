#!/usr/bin/env node
/**
 * 下载并检查"标点模型"（可选功能，只需运行一次）：   npm run setup-punct
 *
 * 标点模型的作用：Chrome 的语音识别结果没有标点，断句器只能靠"所以/但是/吗/呢…"这些词猜句子在哪里结束。
 * 装上标点模型后，系统能知道哪里是一句话、一个意群的结尾，切出来的每一段更完整，
 * 交给翻译引擎的中文也带上了逗号句号，翻译更准。
 *
 * 模型来自开源项目 sherpa-onnx（Apache-2.0 许可），约 65MB 下载，解压后约 75MB，放在 models/ 文件夹。
 * 不装也完全没关系：系统会自动退回"按关键词断句"。
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');

const NAME = 'sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8';
const MODEL_URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/punctuation-models/${NAME}.tar.bz2`;
const modelsDir = path.join(__dirname, '..', 'models');
const targetDir = path.join(modelsDir, NAME);
const modelFile = path.join(targetDir, 'model.int8.onnx');

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('重定向次数太多'));
    const req = https.get(url, { headers: { 'User-Agent': 'livespeak-translate-setup' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return resolve(download(next, dest, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`下载失败：HTTP ${res.statusCode}`));
      }
      const total = Number(res.headers['content-length']) || 0;
      let got = 0;
      let lastPct = -1;
      const out = fs.createWriteStream(dest);
      res.on('data', (chunk) => {
        got += chunk.length;
        const pct = total ? Math.floor((got / total) * 100) : -1;
        if (pct !== lastPct && pct % 5 === 0) {
          lastPct = pct;
          process.stdout.write(`\r  已下载 ${(got / 1048576).toFixed(1)} MB${total ? ` / ${(total / 1048576).toFixed(1)} MB（${pct}%）` : ''}   `);
        }
      });
      res.pipe(out);
      out.on('finish', () => {
        process.stdout.write('\n');
        out.close(() => resolve());
      });
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(60000, () => req.destroy(new Error('网络超时')));
  });
}

/**
 * 解压 .tar.bz2。Windows 自带的 tar 不支持 bz2（会报 "unable to run program bzip2 -d"），
 * 所以优先用纯 JavaScript 的解压包 seek-bzip（npm install 时自动安装），不行再试系统的 tar。
 */
function extractTarBz2(archive, destDir) {
  let Bunzip = null;
  try {
    Bunzip = require('seek-bzip');
  } catch {
    Bunzip = null;
  }
  if (!Bunzip) {
    execFileSync('tar', ['-xf', archive, '-C', destDir], { stdio: 'inherit' });
    return;
  }
  const tarBuf = Bunzip.decode(fs.readFileSync(archive));
  const root = path.resolve(destDir);
  let off = 0;
  while (off + 512 <= tarBuf.length) {
    const h = tarBuf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0[\s\S]*$/, '');
    let name = str(0, 100);
    const prefix = str(345, 500);
    if (str(257, 263).startsWith('ustar') && prefix) name = `${prefix}/${name}`;
    const size = parseInt(str(124, 136).trim() || '0', 8) || 0;
    const type = h[156] ? String.fromCharCode(h[156]) : '0';
    const dataStart = off + 512;
    off = dataStart + Math.ceil(size / 512) * 512;
    const base = path.basename(name);
    if ((type !== '0' && type !== '5') || !name || base.startsWith('._')) continue; // 只要普通文件和文件夹
    const target = path.resolve(root, name);
    if (target !== root && !target.startsWith(root + path.sep)) continue; // 不允许解压到 models 文件夹外面
    if (type === '5') {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // 先写成 .part 再改名：写到一半被关掉的话，下次不会把半个文件当成装好了
    fs.writeFileSync(`${target}.part`, tarBuf.subarray(dataStart, dataStart + size));
    fs.renameSync(`${target}.part`, target);
  }
}

function manualHelp() {
  console.log('');
  console.log('可以手动安装：');
  console.log(`  1. 用浏览器下载 ${MODEL_URL}`);
  console.log(`  2. 解压（Windows 可以用 7-Zip），把里面的 model.int8.onnx 放到：`);
  console.log(`     ${targetDir}${path.sep}model.int8.onnx`);
  console.log('  3. 再运行一次 npm run setup-punct 检查');
}

async function main() {
  console.log('== 标点模型安装 ==');

  // 1) 程序包：sherpa-onnx-node（package.json 里的可选依赖，npm install 时自动安装）
  let hasPackage = true;
  try {
    require.resolve('sherpa-onnx-node');
  } catch {
    hasPackage = false;
    console.log('· 还没有安装 sherpa-onnx-node 程序包。请先在这个文件夹里运行：  npm install');
    console.log('  （如果 npm install 之后还是没有，说明这台电脑的系统不支持，可以不用标点模型）');
  }

  // 2) 模型文件
  if (fs.existsSync(modelFile)) {
    console.log(`· 模型文件已经在了：${path.relative(process.cwd(), modelFile)}`);
  } else {
    fs.mkdirSync(modelsDir, { recursive: true });
    const archive = path.join(modelsDir, `${NAME}.tar.bz2`);
    console.log('· 正在下载模型（约 65MB）…');
    try {
      await download(MODEL_URL, archive);
    } catch (e) {
      console.log(`\n下载没有成功：${e.message}`);
      manualHelp();
      process.exitCode = 1;
      return;
    }
    console.log('· 正在解压（大约 10–30 秒）…');
    try {
      extractTarBz2(archive, modelsDir);
    } catch (e) {
      console.log(`解压没有成功：${e.message}`);
      console.log(`下载好的文件在：${archive}`);
      manualHelp();
      process.exitCode = 1;
      return;
    }
    try {
      fs.unlinkSync(archive);
    } catch {
      /* 删不掉也没关系 */
    }
    if (!fs.existsSync(modelFile)) {
      console.log('解压后没有找到 model.int8.onnx');
      manualHelp();
      process.exitCode = 1;
      return;
    }
    console.log('· 模型已下载');
  }

  // 3) 试运行
  if (!hasPackage) {
    process.exitCode = 1;
    return;
  }
  const { createPunctuator } = require('../lib/punctuator');
  const p = createPunctuator({ modelDir: targetDir, log: { log() {}, warn: console.warn } });
  if (!p) {
    console.log('标点模型加载失败（见上面的错误信息）。不影响其他功能，系统会使用关键词断句。');
    process.exitCode = 1;
    return;
  }
  const sample = '弟兄姊妹我们今天来看以弗所书第五章你们不要被人虚浮的话欺哄因这些事神的忿怒必临到那悖逆之子';
  const t0 = Date.now();
  const marks = p.marks(sample);
  const ms = Date.now() - t0;
  let shown = '';
  for (let i = 0; i < sample.length; i++) shown += sample[i] + (marks.get(i + 1) || '');
  console.log('');
  console.log('试运行：');
  console.log(`  输入：${sample}`);
  console.log(`  结果：${shown}   （${ms} 毫秒）`);
  console.log('');
  console.log('标点模型已经可以用了。重新启动服务器（npm start）后，启动信息里会显示"标点模型：已启用"。');
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
