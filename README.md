# 讲道实时翻译

讲员讲中文，大屏上实时出西班牙语字幕。为华人教会的中文讲道做的：认得圣经人名地名，经文按会众用的那本西语圣经的说法翻，识别错的字会自动改。

**English.** Live Spanish captions for sermons preached in Mandarin Chinese. Speech recognition (Azure) → sentence segmentation and correction of misheard Bible words → translation (Gemini, DeepL as a backup) → captions on any screen. Runs on one laptop with your own API keys. The interface and docs are in Chinese; try it without any keys with `npm install` and `npm run demo`.

**Español.** Subtítulos en español, en directo, para predicaciones en chino mandarín. Funciona en un portátil con tus propias claves de Azure y Gemini. Para verlo sin claves: `npm install` y `npm run demo`.

![大屏上的字幕](docs/img/pantalla.png)

控制端：讲员说的和大屏上的字幕左右对照（下面画线的是自动改对的字），最右边选今天的经文、声音、大屏。

![控制端](docs/img/control.png)

## 先看一眼（不需要任何 key）

1. 装 [Node.js](https://nodejs.org)（选 LTS；18 以上都行）
2. 下载这个程序：页面右上角绿色的 **Code → Download ZIP**，解压
3. 在这个文件夹里打开终端（Windows：在文件夹的地址栏里输入 `cmd` 回车；Mac：在文件夹上右键 → 服务 → 新建位于文件夹位置的终端窗口），运行：

```
npm install
npm run demo
```

会自动打开大屏网页，放一段 6 分钟的示范讲道。识别和翻译是模拟的，其他都是真的。

## 真的用起来

### 要准备什么

| | 用来做什么 | 大约多少钱 |
|---|---|---|
| Azure 语音服务的 key | 把讲员的话变成文字 | 免费层每月 5 小时，用完当月就停；怕不够就改成标准层，约 1 美元 / 小时 |
| Gemini 的 key（要开通付费） | 翻译 | 约 1.3 美元 / 小时 |
| DeepL API 的 key（建议） | Gemini 出问题时自动顶上 | 免费版够用 |
| 一台笔记本（Windows 或 Mac）、Chrome | 识别、翻译、送字幕都在这台上 | |
| 从调音台接进笔记本的一路声音 | 只有讲员麦克风的声音，识别才准 | |

价钱是 2026 年 12 月按官网标价估算的，以各家账单为准。

### 安装

**Windows**：双击「启动.bat」。第一次会自动装好需要的东西，然后打开 `.env` 让你填 key（每一项去哪里申请，里面都写着）。填好、保存，再双击一次，浏览器会打开首页。以后每次都双击它。问要不要让 Node.js 通过防火墙时选"允许"，不然别的电脑连不上。

**Mac**：在这个文件夹里打开终端，

1. `npm install`（上面做过就不用了）
2. `cp .env.example .env`，然后 `open -e .env`，填上自己的 key，保存
3. `npm start`，用 Chrome 打开 `http://localhost:3000`

**建议再运行一次** `npm run setup-punct`：下载标点模型（约 65MB），断句会更自然。

### 每次讲道

1. 打开控制端。最上面写着 Azure、Gemini、DeepL 能不能用（真的各试了一次），都是绿点就可以开始
2. 选**今天的经文**（书卷；章节可以不填）。选了以后，这卷书的人名地名从第一句起就认得准
3. 选声音来源和声道，点**开始识别**，看电平：讲员正常说话时跳到一半左右
4. 打开大屏（首页上有三种）：
   - **全屏字幕**：整块屏幕都是字幕，会自动放到第二个屏幕上
   - **字幕浮窗**：半透明的一条，浮在 PPT 上面，可以拖、可以改大小
   - **大屏网页**：任何一台电脑、手机的浏览器都能看。会众用手机打开首页上写的那个地址，点 **Ver subtítulos** 就行
5. 唱诗的时候点**停止识别**，讲道时再开始
6. 控制端"大屏"那一栏写着每块屏幕的网络好不好。写着"网络很差"的那台电脑，最好插网线

怎么接几块屏幕、怎么在 Mac 上打开浮窗、怎么改颜色和字号：[docs/大屏.md](docs/大屏.md)

## 圣经译本

- **中文**：和合本，整本都在程序里（公有领域）。讲员念到哪一节都认得出来，识别错的字按原文改。
- **西班牙语**：在 `.env` 里写 `SPANISH_BIBLE=NVI`（默认）或 `RVR1960`，也可以写别的译本的名字。人名、地名、用语按那一本的写法；念经文时，告诉翻译引擎是哪一节，由它按那一本的说法翻。
- **程序里没有西语经文**：NVI（Biblica）和 RVR1960（Sociedades Bíblicas Unidas）都有版权，不能随程序发布，也请不要把经文提交到这里。字幕里的经文是翻译引擎翻的，**不保证和印出来的一字不差**。

## 换成自己教会的词

在 `data` 文件夹里建这几个文件（旁边的 `.example` 是样子，复制一份、去掉 `.example` 就行）。保存后立即生效，升级时不会被盖掉，也不会传到网上：

| 文件 | 写什么 | 例子 |
|---|---|---|
| `my-terms.tsv` | 人名、团契的名字、想改的译法 | `王牧师`〔Tab〕`pastor Wang` |
| `my-corrections.txt` | 识别总是写错的 | `往牧师 => 王牧师` |
| `my-mishearings.txt` | 可能听错、但写出来的也是正常词的 | `写了 ~ 喜乐` |

所有教会都用得上的（圣经人名、神学用语），欢迎提到 `glossary.tsv`、`corrections.txt` 里来，见 [docs/开发.md](docs/开发.md)。

## 快慢和费用

讲员说出来 → 认出文字约 0.3 秒 → 字幕上大屏，一般再 1 秒，九成在 2 秒以内。

为了快，讲员还没说完就先翻；猜错的那次就白翻了。想省钱可以在 `.env` 里改 `TRANSLATE_AHEAD`（用两场真实讲道的记录比较的，共 1789 条字幕）：

| | 每条字幕请求翻译几次 | 认出文字 → 翻好（一般 / 慢的时候） | Gemini 约多少钱一小时 |
|---|---|---|---|
| `max` | 3.0 | 1.2 / 2.3 秒 | 1.8 美元 |
| `normal`（默认） | 2.2 | 1.2 / 2.3 秒 | 1.3 美元 |
| `less` | 1.6 | 1.3 / 2.4 秒 | 1.0 美元 |
| `off` | 1.0 | 1.7 / 3.1 秒 | 0.6 美元 |

控制端一直显示用了多少次请求、大约多少钱。

## 出问题的时候

| 看到的 | 多半是 | 怎么办 |
|---|---|---|
| 控制端顶上红条："额度用完" | Gemini 的预付费用完了 | 去 AI Studio 的 Billing 充值，打开自动充值。这段时间字幕由 DeepL 顶着 |
| 控制端顶上红条："Azure 的免费时间用完了" | 免费层每月只有 5 小时 | 点红条里的「改用 Chrome 自带识别」先讲完（45 秒没有人点会自己换）。以后在 Azure 网页上把定价层改成标准层 S0 |
| 控制端顶上红条："连不上 Azure 已经半分钟了" | 这里的网络断了，或者 Azure 出了问题 | 先看这台电脑能不能打开别的网页。打得开：点「改用 Chrome 自带识别」；打不开：先修网络，好了会自己恢复 |
| 控制端顶上红条："找不到现在用的模型" | Google 停用了旧的型号 | `.env` 里的 `GEMINI_MODEL` 换成现在有的型号，重新启动 |
| 点「开始识别」没反应、说不让用麦克风 | 控制端不是在服务器这台电脑上打开的 | 用 `http://localhost:3000` 打开，允许麦克风 |
| 电平不动 | 声音来源或声道选错了 | 停止识别，换一个来源 / 声道 |
| 字幕停一阵、然后一下子出来几条 | 那块大屏的网络慢 | 看控制端"大屏"那一栏；插网线 |
| "声音来源断开了" | USB 线松了，或者调音台重新开机 | 接好就行，5 分钟以内会自动接着识别，不用点 |
| "服务器已经开着了" | 「启动.bat」双击了两次 | 用原来那个，新开的窗口可以关掉 |
| 别的电脑打不开大屏 | 防火墙，或者不在同一个网络 | 让 Node.js 通过 Windows 防火墙；两台连同一个路由器 |
| 某个词总是认错 | | 加进 `my-corrections.txt` |

讲道的记录在 `logs` 文件夹里，`*_transcript.txt` 是给人看的那一份：识别成了什么、改了哪些字、翻成了什么。

## 升级

下载新的 ZIP，然后：

- **Windows**：把里面的文件全部复制到原来的文件夹，同名的选"替换"。`.env`、`logs`、`data/my-*` 都不会动
- **Mac**：不要用新文件夹直接替换旧文件夹（旧的会整个被删掉）。解压成一个新文件夹，再把旧文件夹里的 `.env`、`logs`、`models`、`data/my-*`、`data/learned-*` 复制过来

再运行一次 `npm install`，然后照常启动。大屏会自动刷新。更新了什么看 [CHANGELOG.md](CHANGELOG.md)。

## 安全和隐私

- 只在教会自己的局域网里用，**不要让外网能访问到**（路由器上不要给它开端口转发）：控制端没有密码。
- `.env` 里的 `CONTROL_LOCAL_ONLY=on` 让控制端只有服务器这台电脑能用，别的设备只能看字幕。会众和大屏连同一个 Wi-Fi 时请保持打开。
- key 只在服务器的 `.env` 里，不会发给浏览器。不要把 `.env` 发给别人。
- 讲员的声音会送到 Azure，文字会送到 Gemini / DeepL。Gemini 免费版的内容 Google 会用来改进产品，付费版不会。
- 讲道记录只存在自己的电脑上（`logs`）。

## 其他文档

- [docs/大屏.md](docs/大屏.md)：几块屏幕怎么接、字幕的样子、网络
- [docs/设置.md](docs/设置.md)：`.env` 里所有的设置，换翻译引擎
- [docs/其他功能.md](docs/其他功能.md)：有讲章时、讲员夹着说西班牙语时、讲道以后让它越用越准
- [docs/开发.md](docs/开发.md)：程序是怎么工作的、怎么测试
- [CHANGELOG.md](CHANGELOG.md)：更新记录

## 许可证

程序是 [MIT](LICENSE)：可以免费使用、修改、分享。用到的别人的东西见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
