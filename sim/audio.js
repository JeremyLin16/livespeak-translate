/**
 * 读音频文件 → 16 kHz、单声道、16 位的 PCM（语音识别要的格式）。
 *  - .wav：直接读（任何采样率/声道数；8/16/24/32 位整数或 32 位浮点）
 *  - 其他格式（mp3、m4a、YouTube 下载的音频……）：用 ffmpeg 转换。
 *    找 ffmpeg 的顺序：.env 里的 FFMPEG_PATH → 系统里装的 ffmpeg → npm 包 ffmpeg-static
 */
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');

const TARGET_RATE = 16000;

/**
 * @param {string} file
 * @param {object} [o]
 * @param {number} [o.fromSec=0]   从第几秒开始
 * @param {number} [o.seconds]     读多少秒（不填 = 读到结尾）
 * @param {'1'|'2'|'mix'} [o.channel='mix']  多声道文件用哪一路
 * @returns {Promise<{ pcm: Int16Array, sampleRate: 16000, seconds: number, via: string }>}
 */
async function loadAudio(file, { fromSec = 0, seconds, channel = 'mix' } = {}) {
  if (!fs.existsSync(file)) throw new Error(`找不到音频文件：${file}`);
  const head = Buffer.alloc(12);
  const fd = fs.openSync(file, 'r');
  fs.readSync(fd, head, 0, 12, 0);
  fs.closeSync(fd);
  if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WAVE') {
    const pcm = readWav(fs.readFileSync(file), { fromSec, seconds, channel });
    return { pcm, sampleRate: TARGET_RATE, seconds: pcm.length / TARGET_RATE, via: 'wav' };
  }
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) {
    throw new Error(
      '这个音频不是 wav 格式，需要 ffmpeg 来转换，但这台电脑上没找到 ffmpeg。任选一种办法：\n' +
        '  1) 在程序文件夹里运行：npm install ffmpeg-static --no-save\n' +
        '  2) Windows 上运行：winget install --id Gyan.FFmpeg -e（装好后重新打开命令行窗口）\n' +
        '  3) 自己把音频转成 wav 再用',
    );
  }
  const pcm = await decodeWithFfmpeg(ffmpeg, file, { fromSec, seconds, channel });
  return { pcm, sampleRate: TARGET_RATE, seconds: pcm.length / TARGET_RATE, via: 'ffmpeg' };
}

function findFfmpeg() {
  const candidates = [];
  if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH);
  candidates.push('ffmpeg');
  try {
    // eslint-disable-next-line global-require
    const p = require('ffmpeg-static');
    if (p) candidates.push(p);
  } catch {
    /* 没装 */
  }
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ['-version'], { stdio: 'ignore', timeout: 10000 });
      if (r.status === 0) return c;
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

function decodeWithFfmpeg(ffmpeg, file, { fromSec, seconds, channel }) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (fromSec > 0) args.push('-ss', String(fromSec));
  if (seconds > 0) args.push('-t', String(seconds));
  args.push('-i', file);
  if (channel === '1' || channel === '2') args.push('-af', `pan=mono|c0=c${Number(channel) - 1}`);
  else args.push('-ac', '1');
  args.push('-ar', String(TARGET_RATE), '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1');
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let err = '';
    p.stdout.on('data', (d) => chunks.push(d));
    p.stderr.on('data', (d) => {
      err += d;
    });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg 转换失败（${code}）：${err.slice(0, 400)}`));
      const buf = Buffer.concat(chunks);
      const pcm = new Int16Array(buf.length >> 1);
      for (let i = 0; i < pcm.length; i++) pcm[i] = buf.readInt16LE(i * 2);
      resolve(pcm);
    });
  });
}

/** 解析 wav → 16 kHz 单声道 Int16 */
function readWav(buf, { fromSec = 0, seconds, channel = 'mix' } = {}) {
  let pos = 12;
  let fmt = null;
  let data = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    let size = buf.readUInt32LE(pos + 4);
    const start = pos + 8;
    if (id === 'data' && (size === 0 || size === 0xffffffff || start + size > buf.length)) size = buf.length - start; // 录音软件没写完头部时
    if (id === 'fmt ') {
      let format = buf.readUInt16LE(start);
      const channels = buf.readUInt16LE(start + 2);
      const rate = buf.readUInt32LE(start + 4);
      const bits = buf.readUInt16LE(start + 14);
      if (format === 0xfffe && size >= 26) format = buf.readUInt16LE(start + 24); // WAVE_FORMAT_EXTENSIBLE
      fmt = { format, channels, rate, bits };
    } else if (id === 'data') {
      data = { start, size };
      break;
    }
    pos = start + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('wav 文件格式不对（找不到 fmt 或 data）');
  if (!(fmt.format === 1 || fmt.format === 3)) throw new Error(`不支持这种 wav 编码（${fmt.format}），请先转成普通 PCM wav`);
  const bytes = fmt.bits / 8;
  const frameBytes = bytes * fmt.channels;
  const totalFrames = Math.floor(data.size / frameBytes);
  const first = Math.min(totalFrames, Math.round(fromSec * fmt.rate));
  const last = seconds > 0 ? Math.min(totalFrames, first + Math.round(seconds * fmt.rate)) : totalFrames;
  const n = last - first;
  const mono = new Float32Array(n);
  const read = (off) => {
    if (fmt.format === 3) return bytes === 8 ? buf.readDoubleLE(off) : buf.readFloatLE(off);
    if (bytes === 1) return (buf[off] - 128) / 128;
    if (bytes === 2) return buf.readInt16LE(off) / 32768;
    if (bytes === 3) return ((buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16)) << 8 >> 8) / 8388608;
    return buf.readInt32LE(off) / 2147483648;
  };
  const ch = channel === '2' && fmt.channels >= 2 ? 1 : channel === '1' || fmt.channels === 1 ? 0 : -1;
  for (let i = 0; i < n; i++) {
    const base = data.start + (first + i) * frameBytes;
    if (ch >= 0) mono[i] = read(base + ch * bytes);
    else {
      let s = 0;
      for (let c = 0; c < fmt.channels; c++) s += read(base + c * bytes);
      mono[i] = s / fmt.channels;
    }
  }
  return toInt16(fmt.rate === TARGET_RATE ? mono : resample(mono, fmt.rate, TARGET_RATE));
}

/** 带低通滤波的重采样（加窗 sinc），避免降采样时高频"折叠"成杂音 */
function resample(x, from, to) {
  const ratio = from / to;
  const n = Math.floor(x.length / ratio);
  const out = new Float32Array(n);
  const cutoff = Math.min(1, to / from) * 0.95; // 相对输入采样率的截止频率（留一点余量）
  const half = 24; // 每边 24 个点
  const span = Math.ceil(half / cutoff);
  for (let i = 0; i < n; i++) {
    const t = i * ratio;
    const c = Math.floor(t);
    let acc = 0;
    let wsum = 0;
    for (let k = c - span + 1; k <= c + span; k++) {
      if (k < 0 || k >= x.length) continue;
      const d = (t - k) * cutoff;
      const sinc = d === 0 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d);
      const w = 0.5 + 0.5 * Math.cos((Math.PI * (t - k)) / (span + 1)); // Hann 窗
      const h = sinc * w;
      acc += x[k] * h;
      wsum += h;
    }
    out[i] = wsum ? acc / wsum : 0;
  }
  return out;
}

function toInt16(f) {
  const out = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) {
    const v = Math.max(-1, Math.min(1, f[i]));
    out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
  }
  return out;
}

/** 写 16 kHz 单声道 wav（测试用） */
function writeWav(file, pcm, rate = TARGET_RATE) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length * 2, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length * 2, 40);
  fs.writeFileSync(file, Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]));
}

/** "1:30" / "90" → 秒 */
function parseTime(v) {
  if (v === undefined || v === null || v === '') return 0;
  const parts = String(v).split(':').map(Number);
  if (parts.some((x) => !Number.isFinite(x))) throw new Error(`时间格式不对：${v}（例如 1:30 或 90）`);
  return parts.reduce((acc, x) => acc * 60 + x, 0);
}

module.exports = { loadAudio, readWav, resample, writeWav, findFfmpeg, parseTime, TARGET_RATE };
