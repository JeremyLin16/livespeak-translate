const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionLog } = require('../lib/sessionLog');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ls-log-'));
const item = { id: 1, zhRaw: '神爱世人', zh: '神爱世人', es: 'Dios amó al mundo', provider: 'gemini', shownAt: 1000, committedAt: 500 };

test('4.14 记录文件到有东西要写时才建：只开了一下服务器不留空文件；关掉时写完再走', async () => {
  const dir = path.join(tmp(), 'logs');
  const log = new SessionLog({ dir });
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  log.asr({ text: '神爱' });
  log.caption(item);
  log.note('清空大屏');
  await log.close();
  const names = fs.readdirSync(dir).map((f) => f.replace(/^.*?_.*?_/, '')).sort();
  assert.deepStrictEqual(names, ['asr.jsonl', 'segments.jsonl', 'transcript.txt']);
  const text = fs.readFileSync(log.paths.transcript, 'utf8');
  assert.match(text, /神爱世人[\s\S]*Dios amó al mundo[\s\S]*清空大屏/);
});

test('4.14 写不进去（磁盘满了）：不抛错，过一会儿再试', async (t) => {
  const dir = tmp();
  const log = new SessionLog({ dir });
  const warn = t.mock.method(console, 'warn', () => {});
  const good = log.paths.segments;
  log.paths.segments = path.join(dir, 'nope', 'x', 'segments.jsonl'); // 写不进去的地方
  log.caption(item);
  await new Promise((r) => setTimeout(r, 60));
  log.caption(item); // 刚失败过：先不试
  assert.strictEqual(warn.mock.callCount(), 1);
  log.paths.segments = good;
  log.failedAt.segments -= 60000; // 过了半分钟以上
  log.caption({ ...item, id: 7 });
  await log.close();
  assert.strictEqual(JSON.parse(fs.readFileSync(good, 'utf8')).id, 7);
  assert.strictEqual(fs.readFileSync(log.paths.transcript, 'utf8').match(/译文/g).length, 3, '别的记录不受影响');
});

test('LOG_ASR=off：不记识别结果', async () => {
  const dir = tmp();
  const log = new SessionLog({ dir, logAsr: false });
  log.asr({ text: '神爱' });
  await log.close();
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});
