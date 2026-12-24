/**
 * 会众用哪一本西班牙语圣经（.env 的 SPANISH_BIBLE）：书卷人名、用语、读经的说法都跟着它。
 *   NVI（默认）     Nueva Versión Internacional：data/glossary.tsv 就是按它写的
 *   RVR1960         Reina-Valera 1960：data/glossary-rvr1960.tsv 里的说法盖过 glossary.tsv 里的
 *   其他名字         比如 NTV、LBLA、DHH：提示词里告诉翻译引擎是哪一本，术语表用 glossary.tsv
 *
 * 这里只有译本的名字和用词，没有经文：NVI、RVR1960 都有版权，经文不能放进程序里（见 README"关于圣经译本"）。
 */

const path = require('path');

const VERSIONS = {
  NVI: { id: 'NVI', name: 'Nueva Versión Internacional (NVI)', short: 'NVI', overrides: null },
  RVR1960: { id: 'RVR1960', name: 'Reina-Valera 1960', short: 'Reina-Valera 1960', overrides: 'glossary-rvr1960.tsv' },
};

function spanishBible(env = process.env) {
  const raw = String((env && env.SPANISH_BIBLE) || '').trim();
  if (!raw) return VERSIONS.NVI;
  const key = raw.toUpperCase().replace(/[\s._-]+/g, '');
  if (key === 'NVI' || /^NUEVAVERSI/.test(key)) return VERSIONS.NVI;
  if (/^(RVR?60|RVR?1960|REINAVALERA(1960)?)$/.test(key)) return VERSIONS.RVR1960;
  return { id: raw, name: raw, short: raw, overrides: null };
}

/**
 * 术语表、纠错表这几个文件在哪里（服务器和测试工具用同一份）。
 * my- 开头的是自己教会的：人名、团契名字、想改的译法；升级程序时不会被盖掉，也不会跟着程序一起放到网上。
 */
function glossaryFiles(dataDir, bible = spanishBible()) {
  return {
    glossaryPath: path.join(dataDir, 'glossary.tsv'),
    overridesPath: bible.overrides ? path.join(dataDir, bible.overrides) : null,
    myTermsPath: path.join(dataDir, 'my-terms.tsv'),
    correctionsPath: path.join(dataDir, 'corrections.txt'),
    myCorrectionsPath: path.join(dataDir, 'my-corrections.txt'),
  };
}

module.exports = { spanishBible, glossaryFiles, VERSIONS };
