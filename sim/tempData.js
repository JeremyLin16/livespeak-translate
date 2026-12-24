/**
 * 测试工具用的临时 data 文件夹：只复制术语表、纠错表、可能听错的词、和合本（和它的拼音缓存），
 * 不带讲道信息、讲章、学到的热词这些现场的数据。测试时服务器写的东西（学过哪些记录之类）
 * 也都写在临时文件夹里，不会动到 data/。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FILES = ['glossary.tsv', 'glossary-rvr1960.tsv', 'corrections.txt', 'mishearings.txt', 'common-words.txt', 'bible-cuv.txt', '.cache/bible-syllables.bin', '.cache/bible-syllables.bin.json'];

/** @returns {string} 临时 data 文件夹的路径 */
function makeTempDataDir({ from = path.join(ROOT, 'data'), prefix = 'livespeak-data-' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const f of FILES) {
    const src = path.join(from, f);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(dir, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    // 拼音缓存按和合本文件的修改时间认：保持一样，测试时不用重新算
    const st = fs.statSync(src);
    fs.utimesSync(dst, st.atime, st.mtime);
  }
  return dir;
}

module.exports = { makeTempDataDir };
