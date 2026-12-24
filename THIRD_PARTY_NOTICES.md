# 用到的别人的东西

随程序一起发布的：

| 名称 | 用在哪里 | 许可 |
|---|---|---|
| 和合本圣经（Chinese Union Version，1919） | `data/bible-cuv.txt` | 公有领域。电子文本来自 npm 包 chinese-bible-search（MIT），用 OpenCC 转成简体 |
| [Inter](https://github.com/rsms/inter) 字体 | `public/fonts` | SIL Open Font License 1.1，全文在 `public/fonts/Inter-OFL.txt` |

`npm install` 时下载的（不在这里面）：

| 名称 | 用来做什么 | 许可 |
|---|---|---|
| microsoft-cognitiveservices-speech-sdk | Azure 语音识别 | MIT |
| pinyin-pro | 汉字转拼音 | MIT |
| express、ws、dotenv | 网页服务器、实时连接、读 `.env` | MIT、MIT、BSD-2-Clause |
| sherpa-onnx-node、seek-bzip | 标点模型（可选） | Apache-2.0、MIT |

第一次用到时下载的：

| 名称 | 用来做什么 | 许可 |
|---|---|---|
| [Electron](https://github.com/electron/electron) | 全屏字幕、字幕浮窗 | MIT |
| sherpa-onnx 的中英文标点模型（ct-transformer） | `npm run setup-punct` | 见 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) |

**西班牙语圣经不在里面。** NVI（Nueva Versión Internacional）的版权属于 Biblica，Reina-Valera 1960 的版权属于 Sociedades Bíblicas Unidas。词表里只有人名、地名、用语的写法和经文的出处。
