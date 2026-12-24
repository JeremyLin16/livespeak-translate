// 运行全部自动测试：npm test
// （直接 require 各个测试文件；Node 18 及以上都能用，Windows / Mac 一样）
const fs = require('fs');
const path = require('path');

for (const f of fs.readdirSync(__dirname).filter((x) => x.endsWith('.test.js')).sort()) {
  require(path.join(__dirname, f));
}
