/**
 * 全屏字幕放在哪个屏幕（4.11）。只用屏幕列表（Electron 的 screen.getAllDisplays()），不依赖 Electron，方便测试。
 * 屏幕 = { id, bounds: { x, y, width, height }, workArea: { … } }
 */

const sameRect = (a, b) => Boolean(a && b) && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** 从左到右（同样靠左的，从上到下） */
function leftToRight(displays) {
  return [...(displays || [])].filter((d) => d && d.bounds).sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y);
}

/**
 * 全屏字幕放哪个屏幕：
 *   1. 只有一个屏幕 → 它，single = true（这时不能整屏盖住：那是操作的人自己的屏幕）
 *   2. 上次放的那个屏幕还在（按编号认；编号变了，按位置和大小认）→ 它
 *   3. 不是主屏幕的第一个（从左往右）→ 它（投影 / 矩阵一般接在这里）
 * remembered = { id, bounds }（上次放的那个屏幕）
 */
function pickDisplay(displays, primaryId, remembered) {
  const list = leftToRight(displays);
  if (!list.length) return null;
  if (list.length === 1) return { display: list[0], single: true };
  const want = remembered || {};
  const again = list.find((d) => want.id != null && d.id === want.id) || list.find((d) => sameRect(d.bounds, want.bounds));
  if (again) return { display: again, single: false };
  return { display: list.find((d) => d.id !== primaryId) || list[0], single: false };
}

/** 「换屏幕」：从左往右的下一个屏幕（最后一个的下一个是第一个） */
function nextDisplay(displays, currentId) {
  const list = leftToRight(displays);
  if (!list.length) return null;
  const i = list.findIndex((d) => d.id === currentId);
  return list[(i + 1) % list.length];
}

/** 只有一个屏幕时：放在屏幕中间、占六成，不盖住整个屏幕 */
function centeredBounds(display, frac = 0.6) {
  const a = display.workArea || display.bounds;
  const width = Math.round(a.width * frac);
  const height = Math.round(a.height * frac);
  return { x: a.x + Math.round((a.width - width) / 2), y: a.y + Math.round((a.height - height) / 2), width, height };
}

/** 第几个屏幕（从左往右数，从 1 开始）、一共几个 */
function displayIndex(displays, id) {
  const list = leftToRight(displays);
  return { index: list.findIndex((d) => d.id === id) + 1, count: list.length };
}

module.exports = { pickDisplay, nextDisplay, centeredBounds, displayIndex, sameRect };
