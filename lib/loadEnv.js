/**
 * 读 .env（和 dotenv 一样：电脑里已经设置了的环境变量优先）。多照顾两种 Windows 上常见的情况（4.14）：
 *  - 记事本另存为时偷偷加了 .txt（".env.txt"，文件夹里看不出来）：没有 .env 时就用它
 *  - 存成了 UTF-16 / GBK（见 readText.js）
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { readText } = require('./readText');

function loadEnv(root = path.join(__dirname, '..'), { env = process.env, log = console } = {}) {
  let file = path.join(root, '.env');
  if (!fs.existsSync(file)) {
    const alt = path.join(root, '.env.txt');
    if (!fs.existsSync(alt)) return null;
    file = alt;
    log.log('（没有 .env，用了 .env.txt：Windows 藏起了后面的 .txt。想改名的话，在命令行里运行  ren .env.txt .env ）');
  }
  dotenv.populate(env, dotenv.parse(readText(file)));
  return file;
}

module.exports = { loadEnv };
