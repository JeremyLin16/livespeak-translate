/**
 * 读文本文件（词表、.env）：Windows 上用记事本、Excel 改过的文件，存出来的编码可能不是 UTF-8。
 * 以前认不出来就整个文件变成乱码、悄悄不起作用；现在 UTF-8（带不带 BOM）、UTF-16、GBK 都认（4.14）。
 */
const fs = require('fs');

function decodeText(buf) {
  if (typeof buf === 'string') return buf;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf); // 中文 Windows 的"ANSI"
    } catch {
      return buf.toString('utf8');
    }
  }
}

/** 读不到（没有这个文件）返回空字符串 */
function readText(file) {
  try {
    return decodeText(fs.readFileSync(file));
  } catch {
    return '';
  }
}

module.exports = { readText, decodeText };
