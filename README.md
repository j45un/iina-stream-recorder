# Live Recorder — IINA 直播录制插件

边看边录 IINA 里正在播放的直播流，不转码、不二次拉流。

[![ci](https://github.com/j45un/iina-stream-recorder/actions/workflows/ci.yml/badge.svg)](https://github.com/j45un/iina-stream-recorder/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![IINA](https://img.shields.io/badge/IINA-1.4%2B-lightgrey)

```
IINA → 设置 → 插件 → 安装插件 → From GitHub → j45un/iina-stream-recorder
```

macOS · IINA 1.4+ · MIT · 无依赖、无构建步骤、不联网

## 功能

| 能力 | 说明 |
| --- | --- |
| 一键录制 | 菜单「插件 › 直播录制 › 开始录制直播」，或 `⌃⇧R` |
| 录制面板 | IINA 侧边栏里的插件标签页：状态、开始/停止、定时停止、保存目录与常用开关都在一屏（IINA 1.5+） |
| 原样落盘 | 走 mpv 的 `stream-record`，直接写 demuxer 收到的数据，不重新编码，CPU 几乎零开销 |
| 自动命名 | `{title}_{date}-{time}.<源容器>`，标题取自 `media-title`，URL 会退化成「频道名 - 域名」 |
| 定时停止 | 菜单里可选 30 / 60 / 120 分钟，或偏好里设默认时长 |
| 暂停即收尾 | 网络流暂停 3 秒后自动停止并保存（mpv 暂停就不再读数据，挂着只会让计时虚增）；3 秒内继续播放会取消；本地文件不生效 |
| 推流结束收尾 | 推流结束（EOF）时立即停止并保存——IINA 默认 `keep-open=yes`，此时 mpv 只暂停不卸载文件，不会发 `end-file`，插件用 `eof-reached` 识别 |
| 悬浮指示层 | 录制时右上角显示 `● REC 00:12:34 · 128 MB` 小胶囊，停止即消失，不拦截鼠标 |
| 断流续录 | 直播流换轨道或长时间无数据时 mpv 会自行停止写入，插件检测到后自动开新分段接上 |
| 状态查询 | 菜单「录制状态」显示已录时长、当前文件大小、文件名 |
| 可选转封装 | 结束后调 ffmpeg `-c copy` 转 MP4（经 MPEG-TS 重建参数集，保证 macOS 能预览），成功后直接删除原文件 |
| 跟随旋转 | 在 IINA 里转过的画面，转封装时补进 MP4：默认写 display matrix（零重编码），也可选重编码把像素真的转过来 |
| 含缓存起录 | 点开始时先把进度条位置到缓存末尾这一段用 `dump-cache` 导出来，再续录实时数据，结束时拼在一起（需开启转封装且有 ffmpeg；失败自动退回从新包开始录） |
| 自动录制 | 打开网络地址时自动开录（默认关） |
| 多语言 | 菜单、OSD、设置页、录制面板支持简体中文 / English，默认跟随系统，可在设置页切换 |

插件在 IINA 的「插件」菜单里只占 **4 个一级项**：`开始录制直播` / `录制面板` / `定时停止` / `录制选项`，中间没有分隔符。IINA 对每个插件只渲染前 5 个一级项，多出来的会被塞进一个 `More…` 子菜单——那样看上去就像被拆成了好几个插件。录制状态、保存目录、打开文件夹、悬浮层自检都收在 `录制选项` 里。

唯一的例外：**开了「结束后转封装为 MP4」但本机没有 ffmpeg** 时，会多出第 5 项 `⚠ 未找到 ffmpeg · 安装方法`，正好用满 IINA 的 5 项上限。装好 ffmpeg 后这一项自动消失。

## 安装

### 从 GitHub 装（推荐给别人用）

IINA 的插件管理器支持直接输入仓库名：

1. 打开 IINA →「设置 › 插件」→「安装插件」→ 选 **From GitHub**
2. 输入 `j45un/iina-stream-recorder`
3. 重启 IINA，在插件列表里启用 **Live Recorder**

IINA 优先下载 latest release 里的 `*.iinaplgz`；拿不到时（比如 `api.github.com` 被限流）退回 `archive/main.zip`，此时仓库根就是插件目录。两条路都必须能用，所以运行时文件放在仓库根、`release.yml` 负责挂 `.iinaplgz` 资产。

### 从源码装（开发）

```bash
make dev      # 生成 dev 清单 + 同步运行时文件进 build/dev 并挂进 IINA，改 main.js 重启 IINA 即生效
make undev    # 撤掉软链
```

开发版在 IINA 里显示为 **Live Recorder (dev)**，identifier 带 `.dev` 后缀，可以和正式安装的版本共存，互不覆盖设置。

装完重启 IINA →「设置 › 插件」→ 启用 **Live Recorder (dev)**。偏好页在同一面板的 Preferences 标签。

## 使用

1. 用 IINA 打开直播地址（HLS / FLV / RTSP / 直链 TS 都行），正常播放。
2. `⌃⇧R` 开始录制，OSD 提示文件名。
3. 再按一次停止，文件写入保存目录并在 Finder 中显示。

默认保存到 `~/Movies/IINA Recordings`，目录不可写时自动回退到插件数据目录，并在 OSD 里说明。

## 录制面板（侧边栏）

菜单「插件 › Live Recorder › 录制面板」会打开 IINA 侧边栏里的插件标签页（也可以从侧边栏的「插件」组切过去）。面板里能做这些事：

- 看状态：录制中/未录制、已录时长、当前文件与体积
- 一键开始/停止（和 `⌃⇧R` 同一个动作）
- 临时设定时停止：不限 / 30 分 / 1 时 / 2 时
- 改常用设置：保存目录（系统面板选择）、结束后转封装 MP4、暂停时停止、录制角标、Finder 定位、画面旋转
- 看 ffmpeg 状态并「重新检测」

面板是 IINA 1.5 起才有的 `sidebarTab`（`Info.json` 里声明，标签页标题走 `localized.sidebarTab`）。1.4.x 上没有 `iina.sidebar`，此时插件会 OSD 提示「当前版本不支持面板」，菜单和快捷键照常可用。

> 控制条（OSC）上的按钮是 IINA 内置枚举 `Preference.ToolBarButton`，插件 API 没有开放注册，`overlay` 又挂在控制条**下面**，所以「把录制按钮塞进控制条」做不到。侧边栏面板是目前最接近的官方入口。

## ffmpeg 是可选的

**录制本身完全不需要 ffmpeg。** 落盘走的是 mpv 的 `stream-record`，把 demuxer 收到的数据包直接写进文件，不调用任何外部程序。

只有「结束后转封装为 MP4」这一步需要 ffmpeg（以及同目录的 ffprobe，用来看编码和首个关键帧）。没装的话：

- 录制照常进行，文件完整
- 转封装被跳过，OSD 提示「未找到 ffmpeg，已保留原始文件」
- 原文件不会被删除

三处会告诉你这件事：

| 位置 | 内容 |
| --- | --- |
| 设置 › 插件 › Live Recorder | ffmpeg 路径下面一行状态：`✓ 已找到：/opt/homebrew/bin/ffmpeg` 或橙色的 `⚠ 未找到 ffmpeg`，附安装命令和「重新检测」按钮 |
| 插件菜单 | 开了转封装又找不到 ffmpeg 时，一级菜单多出 `⚠ 未找到 ffmpeg · 安装方法`，点一下 OSD 给命令 |
| 首次启动 | 装好插件第一次启动时提示一次（之后不再重复打扰，菜单里那条常驻） |

安装（任选一种）：

```bash
brew install ffmpeg                       # Homebrew
# 或者从 https://ffmpeg.org/download.html 下静态包，解压后把 ffmpeg/ffprobe 放进 PATH
```

装好**不用重启 IINA**：插件每次转封装前都会重新查找，菜单项下一次重建（切换录制状态、改设置等）就会消失。设置页那个「重新检测」按钮会立刻刷新状态。

查找顺序：设置页填的路径 → `PATH` 里的 `ffmpeg` → `/opt/homebrew/bin` → `/usr/local/bin` → `/usr/bin`。之所以把 Homebrew 目录写死，是因为从 Finder 启动的 App 拿到的 `PATH` 往往不含 `/opt/homebrew/bin`，光靠 `PATH` 会找不到。

## 输出容器为什么跟着源流走

mpv 的 recorder 不解码也不转封装，它把 demuxer 收到的包直接交给 libavformat 写文件，**输出容器必须和源流一致**，否则写出来的是空文件或坏文件。

所以插件不再提供「容器格式」选项，而是自动判断：

| 源 | 扩展名 |
| --- | --- |
| HLS / MPEG-TS / RTSP | `.ts` |
| FLV（抖音、B 站部分直播） | `.flv` |
| MP4 / MOV 直链 | `.mp4` |
| Matroska / WebM | `.mkv` |

看到 `.flv` 说明源流本身就是 FLV，这是正确行为，不是 bug。想要 MP4 就在偏好里开「结束后转封装为 MP4」，插件会用 ffmpeg `-c copy` 无损转一次。

## 转出来的 MP4 在 macOS 上没缩略图、空格预览打不开

**症状**：文件在 IINA / VLC / ffmpeg 里播放完全正常，但 Finder 不显示缩略图，空格键预览报「无法打开 / 无法解码」，QuickTime Player 也打不开。

**根因不是编码，是 `avcC` 里的参数集是错的。**

MP4 的 `avcC` 盒子（H.264 解码器配置记录）里有一份 SPS/PPS 副本，播放器理论上应该照它建解码器。mpv 的 `stream-record` 写进容器的这份副本是**占位数据**：

| | profile / compat | level_idc | 对应能力 |
| --- | --- | --- | --- |
| 坏文件里的 `avcC` | `42 00` | `0x0a` = **Level 1.0** | 最大 128×96 |
| 真实码流 | `42 c0` | `0x1f` = **Level 3.1** | 720×1280 |

差别在于容错度：

- **ffmpeg / mpv** 忽略这份错误信息，改用码流里带内的 SPS 解码 → 播放正常，`ffmpeg -v error -i x.mp4 -f null -` 一个错误都不报。
- **AVFoundation**（Finder 缩略图、Quick Look、QuickTime）严格按 `avcC` 建解码器 → 发现 SPS 声称只能解 Level 1.0 的 128×96，实际帧是 720×1280 → 直接 `Cannot Decode`。

所以这不是「编码有问题」，而是**容器里的元数据撒谎**。

**修法**：经 MPEG-TS 中转一次，逼 ffmpeg 从真实码流重建参数集：

```bash
# 第一趟：MP4/FLV → MPEG-TS（avcC 里的 NAL 转成 annexb，参数集随码流重新走一遍）
ffmpeg -i in.flv -map 0:v:0 -map 0:a:0? -dn -sn -c copy \
       -bsf:v h264_mp4toannexb -f mpegts tmp.ts
# 第二趟：MPEG-TS → MP4（muxer 用带内 SPS 重新生成 avcC）
ffmpeg -i tmp.ts -map 0:v:0 -map 0:a:0? -dn -sn -c copy \
       -movflags +faststart -avoid_negative_ts make_zero out.mp4
```

全程 `-c copy`，不重新编码，画质无损，只是多读写一遍。插件已经这么做了。

顺带修掉第二个问题：录制是从当前读取位置开始的，通常落在 GOP 中间，**开头那几帧 P 帧没有参考帧，解出来是花屏**——而缩略图取的正是开头。所以插件会先用 ffprobe 找到首个关键帧，从那里开始封装（超过 12 秒就不裁，避免丢太多内容）。

**已有的坏文件不用重录**，直接原地修：

```bash
./scripts/fix-mp4.sh ~/Movies/IINA\ Recordings            # 批量生成 *.fixed.mp4，原文件不动
./scripts/fix-mp4.sh 某个文件.mp4 --replace                # 修好后替换原文件
./scripts/fix-mp4.sh ~/Movies/IINA\ Recordings --check     # 只检查哪些坏了（不改文件）
```

`--check` 和修复后的验证都走系统自己的 `/usr/bin/avconvert`（AVFoundation 同一条解码链路），解码前 3 秒能过就说明 Finder/Quick Look 能预览。

## 悬浮指示层会不会被录进去？

**不会。** 这不是靠「隐藏图层」实现的，而是录制机制本身决定的：

`stream-record` 写的是 demuxer 收到的**原始数据包**，属于解复用层；悬浮层是渲染之后叠加在视频视图上的原生视图，两者根本不在同一条链路上。所以不止悬浮层，IINA 的 OSC、字幕、OSD、画中画边框，统统不会出现在录制文件里。

换句话说：即使你把悬浮层关掉，录出来的文件也一模一样。它纯粹是给你自己看的状态提示。

实现上：`overlay.loadFile("overlay.html")`，每 1 秒通过 `postMessage` 更新一次计时，每 3 秒 `stat` 一次文件大小。不可点击，鼠标事件全部穿透给播放器。

注意 `overlay.loadFile()` 是**异步生效**的（见下方第 3 个坑），所以插件不会在 `loadFile` 后立刻 `show()`，而是在 4 秒窗口内每 250ms 重试一次，直到 webview 真正就绪。

### 悬浮层不显示时怎么查

它渲染在一个 WKWebView 里，从外面完全看不出来卡在哪一段，而且 IINA 的每个 overlay 调用失败时都是**静默返回**。所以插件做了三段可观测：

1. 页面加载后主动回传 `hello`（带视口尺寸和胶囊位置），收到 `state` 后回传 `ack`
2. 每一步都追加到 `@data/overlay-debug.log`（每次启动清空，只保留 300 行）
3. 菜单 **插件 › 录制选项 › 悬浮层自检**：立刻尝试显示一次，并把整条链路打在 OSD 上——
   `API 可用，开关 开，loadFile 已调用，加载事件 有，页面 已加载，消息 通，show 次数 3`，1.6 秒后在 Finder 里显示日志文件

对照着读：

| 现象 | 说明 |
| --- | --- |
| `loadFile 未调用` | `showIndicator` 关了，或 `iina.overlay` 不存在 |
| `loadFile 已调用` + `加载事件 无` | webview 没加载完：路径不对，或窗口还没加载好 |
| `加载事件 有` + `页面 无响应` | 视图挂上了但页面没跑起来（`hello` 没发出来） |
| `页面 已加载` + `消息 未通` | `postMessage` 到不了页面 |
| 全都有 + 还是看不见 | 视图没挂在窗口上，或被别的视图盖住了 |

## 为什么用 `stream-record` 而不是 ffmpeg

播放器已经把流拉下来了，鉴权 Cookie、解析后的 manifest、选中的码率都在 mpv 手里。再起一个 ffmpeg 去拉同一个地址，等于二次请求、可能 403、还会从直播边缘重新开始。`stream-record` 写的就是播放器正在读的那份数据：设置路径后，mpv 在读到**下一个包**时才创建录制器，只把之后新读到的包写进文件，不会回放 demuxer 缓存里已有的数据。所以默认情况下录制起点是**点击那一刻的实时数据（读取位置）**，不是进度条上显示的播放位置——进度条比实时边缘落后一个缓存/预读的量（IINA 默认 `demuxer-max-bytes=150MiB`，缓冲可能相当可观）。

## 含缓存起录：dump-cache 路线

想让录到的内容从「你正在看的位置」（进度条时间）开始，而不是从实时边缘开始，靠 seek 是不行的（见下），插件走的是 mpv 的 `dump-cache`：

1. 点击开始录制时，先正常打开 `stream-record` 写主文件（实时新到的包从这里开始录，一个不丢）。
2. 紧接着调用 `mpv.command("dump-cache", [进度条位置, 缓存末尾 + 5s, head 文件])`，把 demuxer 缓存里 `[进度条位置, 缓存末尾]` 的包导出到主文件同目录的 `.live-recorder-head.<ext>`。mpv 会把起点对齐到之前最近的关键帧；`end` 超出缓存时 mpv 不会等新数据，直接倒完现有缓存就返回。
3. 停止录制后，转封装的第一趟用 ffmpeg 的 concat demuxer 把 head 和主文件拼成一个输入，再走原来的 MPEG-TS 重建参数集 + MP4 输出。

几个实测结论（用 IINA 自带的 libmpv 0.41 + 限速 HTTP 流验证）：

- **接缝可以做到帧级连续**：head 的最后一个视频包后面紧跟主文件的第一个视频包，没有丢帧；主文件开头那几帧 P/B 帧单独解码会报 `non-existing PPS`，拼在 head 后面有了参考帧就能正常解出来。
- **时间戳要手动校正**：两段文件各自从 0 开始计时，且主文件的首个视频包往往比它的时间轴零点晚一点（先读到的是音频包）。直接 concat 会在接缝处产生 0.2s 左右的停顿/音画不同步。插件用 ffprobe 取 `缓存段时长 - 续录段首个视频包 pts` 作为续录段在 concat 列表里的 `duration`（起始偏移），接缝处视频 PTS 完全连续。
- **失败自动回退**：`includeCache` 关闭、没开「结束后转封装为 MP4」、找不到 ffmpeg、缓存里没有领先数据（`cache-end <= time-pos + 0.5`）、`dump-cache` 没写出数据（0 字节）——任一情况都退回原来的「从新包开始录」，不留隐藏文件。
- **主文件没数据时 head 顶上**：例如暂停时点了录制，`stream-record` 写不出新包，就把 head 改名为正式文件再转封装。
- **代价**：`dump-cache` 是 mpv 的实验特性，文档标注输出文件末尾可能轻微损坏、倒大缓存会卡住播放器——实测 56MB 缓存约 54ms，150MiB 上限下点击瞬间可能顿一下；缓存里领先的数据越多，成品开头多出的内容越多。需要开启「结束后转封装为 MP4」且有 ffmpeg（拼接在转封装那一趟完成）。

为什么不用 seek 回进度条位置再录：mpv 的 seek 分两条路（`demux/demux.c`）——目标在缓存内走 `execute_cache_seek`，只挪播放游标、不会把缓存包重新喂给录制器，录出来的起点仍是实时边缘，还多了一次画面回跳；目标在缓存外才走 `execute_seek` 让 demuxer 真去重读，但直播流基本 `seekable=false` 直接失败。`mpv.command("seek", ...)` 返回成功也分辨不出走的是哪条路。

实现上就是把 mpv 的 `stream-record` 属性设成一个文件路径：

```js
mpv.set("stream-record", "/path/to/out.ts"); // 开始
mpv.set("stream-record", "");                // 停止（mpv 销毁 recorder 并关闭文件）
```

mpv 源码 `demux/demux.c` 的 `update_opts()` 里对 `record_file` 做新旧值比较，变了就销毁旧 recorder、按新路径重开——所以运行中切换路径等于「换文件继续录」，这也是断流续录的实现方式。

## 已知限制

- **输出格式必须和源流一致**。插件已强制自动判断，不提供覆盖选项；选错容器会写不出数据，看门狗会在 12 秒后报错停止。
- **转 MP4 要多读写一遍**。因为要经 MPEG-TS 重建参数集，比单趟 copy 慢一倍左右，但换来的是 macOS 原生可预览。不喜欢就在偏好里关掉「结束后转封装」。
- **暂停会收尾**。mpv 暂停后不再读取数据，录制器写不出东西，继续挂着只会让已录时长虚增。插件在暂停 3 秒后自动停止并保存，3 秒内继续播放则取消。判据是「网络资源」而不是「时长未知」——HTTP-FLV 直播在 mpv 里也有 `duration`（还会随时间递增），HLS 直播是当前窗口长度，拿时长判断直播永远不成立。本地文件暂停不会停录；偏好里可以关掉网络流的这个行为。
- **推流结束靠 `eof-reached` 收尾**。IINA 默认 `keep-open=yes`：推流结束时 mpv 停在最后一帧并自己暂停，文件不卸载，IINA 不会给插件发 `mpv.end-file`。插件在 `pause.changed` 和 watchdog 里检查 `eof-reached`，为真就立即停止并保存（不等暂停的 3 秒宽限）。
- **录制中拖动进度条会破坏文件**。mpv 文档明确：seek 到缓存外会在输出里留下跳变。直播流本身不可 seek，影响有限。
- **切台/换文件会先收尾**。插件监听 `file-loaded` 和 `end-file`，自动停止并保存上一段，不会把两个流写进同一个文件；推流自然结束（keep-open 暂停）由 `eof-reached` 兜底。
- **App Store 版 IINA 受沙盒限制**，可能写不进 `~/Movies`；插件会自动回退到 `@data` 目录。要录到任意位置，用官网直装版。
- **菜单项不就地改写**。多开时 IINA 会释放非活动窗口的菜单项，插件改为「整表重建」来规避（见下面第 4 个坑）。副作用是每次开始/停止录制会重建一次 Plugins 菜单，视觉上无感。
- **画面旋转在转封装那一步补，且只在转 MP4 时生效**。`stream-record` 写的是 demuxer 出来的原始包，而 IINA 的旋转设的是 `video-rotate`——mpv 在渲染层把 `codec->rotate + video_rotate` 合成到帧上，只影响显示，不进码流。所以录下来是原始朝向（源文件自带旋转元数据的也一样，容器头不跟着走）。插件在转封装时按停止那一刻的角度补上（角度直接取 mpv 合成后的 `video-params/rotate`，不要再加 `video-rotate`——它已经包含在里面了），两种方式（设置页「成品画面旋转」）：

  | 方式 | 做法 | 代价 |
  |---|---|---|
  | 跟随（默认） | 写 MP4 的 display matrix（`tkhd` 矩阵），播放器按它旋转显示 | 零重编码，分辨率/画质不变 |
  | 跟随（重编码画面） | `-vf transpose` + libx264 crf 18 把像素真的转过来 | 慢，轻微画质损失，但不怕元数据被剥掉 |

  FLV/TS 没有 display matrix 这种机制，所以关掉「结束后转封装为 MP4」时旋转不会进文件。事后补救（零重编码）：

  ```bash
  # IINA 里顺时针转了 90° → display_rotation 270（这个参数按逆时针计）
  ffmpeg -display_rotation 270 -i input.mp4 -c copy output.mp4
  ```

## 六个 IINA API 的坑（写插件时踩过）

**1. `iina.file.delete()` 只能删 `@tmp` 和 `@data` 里的文件。**
源码里对其它路径直接抛错：`file.delete can only be called for @tmp and @data files.`。所以不能用「写一个探针文件再删掉」来判断目录是否可写——删不掉会被当成不可写，录制就静默落到插件数据目录去了。现在改用 `/bin/test -w`，零副作用。同理，转封装成功后删原文件走的是 `/bin/rm -f`，不是 `file.trash()`——废纸篓里留一个几百 MB 的残骸没意义。

**2. 运行中的插件实例可能读不到设置页刚写入的偏好。**
IINA 把偏好放在 `JavascriptPlugin` 的内存字典里，设置页写的是同一个字典，但插件实例偶尔会拿到一份不含新键的旧快照。插件的 `pref()` 因此加了兜底：内存里取不到时，直接读 `.preferences/<identifier>.plist`（1 秒缓存），保证改完设置立刻生效。

**3. `overlay.loadFile()` 之后不能立刻 `show()` / `postMessage()`。**
`JavascriptAPIOverlay.loadFile()` 把 `overlayViewLoaded = true` 放在 `DispatchQueue.main.async` 里，而 `show()`、`hide()`、`postMessage()`、`onMessage()` 全部以 `guard pluginInstance.overlayViewLoaded` 开头，标志为 false 时**静默返回、不报错**。插件 JS 又跑在后台串行队列上，所以同一个同步轮里连着写的

```js
overlay.loadFile("overlay.html");
overlay.show();                    // 被丢弃
overlay.postMessage("state", {});  // 被丢弃
```

后两句一定失效——表现就是「悬浮层设了但看不见，日志里啥也没有」。正确做法是只发一次 `loadFile`，把 `show()`/`postMessage()` 推迟到 `iina.plugin-overlay-loaded` 事件（由 `PluginOverlayView.didFinish` 发出），并保留一段重试窗口兜底。

**还有更隐蔽的一层**：`pluginInstance.overlayView` 是 `lazy var`，IINA 只在 `loadFile` 的 `DispatchQueue.main.async` 块里首次访问它，而 `PluginOverlayView.attachTo()`（创建容器 NSView + `addSubview`）**不在** `executeOnMainThread` 保护里。所以如果在 `loadFile` 之后立刻调 `overlay.setClickable(false)`，就会从插件的后台队列抢先触发这个懒加载 → AppKit 视图在非主线程上创建、挂载 → 视图层级静默损坏，`show()` 解的是那个没挂到窗口上的视图，屏幕上什么都不出现。现在 `setClickable` 只在加载事件之后才调（默认值本来就是 `false`，那行其实是多余的）。

**另外**：`permissions` 是插件**加载时**从 `Info.json` 读的。给已装插件新增 `video-overlay` 权限后必须重启 IINA，否则 `loadFile()` 会抛 `overlay API called without permission.`（现在插件会 OSD 提示这一点）。

**4. 多开 IINA 时，创建后再改写菜单项会让整个 App `abort()`。**

症状：开两个窗口，切一下窗口再换台/换片，IINA 直接闪退（SIGABRT），崩溃日志里是：

```
PlayerCore.fileLoaded → EventController.emit → JavascriptPluginMenuItem.selected.setter
→ swift_abortRetainUnowned → abort()
```

机制在 IINA 源码里：

```swift
// JavascriptPluginMenuItem.swift
unowned var nsMenuItem: NSMenuItem?      // 非可选 unowned，对象一释放就是悬垂指针

// MenuController.swift
func updatePluginMenu() {
  pluginMenu.removeAllItems()            // ← 全 App 只有一个 Plugins 菜单，先把旧的清空
  for instance in PlayerCore.active.plugins { ... }   // ← 只重建「当前活动窗口」的插件项
}

// PlayerWindowController.swift
func windowDidBecomeMain(_:) { ...; updatePluginMenu() }   // ← 每次切窗口都会触发
```

所以切窗口时，**非活动窗口的 `NSMenuItem` 全部被释放**，而它的 `JavascriptPluginMenuItem` 还拿着 `unowned` 引用。之后那个窗口再加载文件、开始/停止录制，只要往 `.title` / `.selected` / `.enabled` 写一次，就是 use-after-free，Swift 直接 `abort()`——JS 的 `try/catch` 拦不住，因为那是进程级 abort。

这是 IINA 的设计缺陷（`unowned` + 只重建活动窗口），但插件能规避：**菜单项创建之后一律不再改写，需要变化就整表重建**。

```js
// 不要这样
item.title = "停止录制并保存";

// 这样
menu.removeAllItems();
buildMenuItems();   // 全新对象，没有悬垂 unowned
menu.forceUpdate(); // 让 IINA 重新读取；不是活动窗口时它会在切回来时自动补上
```

代价是每次状态变化重建一次菜单（几毫秒），换来的是多开不崩。

**5. 插件入口里绝不能调 `menu.forceUpdate()`——会让 IINA 一启动就崩。**

`JavascriptAPIMenu.forceUpdate()` 走 `Utility.executeOnMainThread`，而这个方法**在主线程上是同步执行**的：

```swift
static func executeOnMainThread<T>(block: () -> T) -> T {
  if Thread.isMainThread { return block() }
  else { return DispatchQueue.main.sync { block() } }
}
```

插件入口（`main.js` 顶层代码）是在 `dispatch_once` 里被求值的：

```
AppDelegate.applicationDidFinishLaunching
→ PlayerCore.createPlayerCore()      ← dispatch_once
→ loadPlugins → JavascriptPluginInstance.init → evaluateFile(main.js)
```

于是 `forceUpdate()` → `updatePluginMenu()` → `PlayerCore.active` 的 once-token → **重入同一个 `dispatch_once`**：

```
BUG IN CLIENT OF LIBDISPATCH: trying to lock recursively
→ SIGTRAP / Trace/BPT trap
```

表现就是双击 IINA 图标、窗口还没出来就闪退，反复启动反复崩。

规矩：**入口只往 `menuItems` 里塞 item，不要求刷新**。IINA 自己在 `windowDidBecomeMain` 里建菜单。本插件用一个 `menuBooted` 标志，启动 1 秒后才允许调 `forceUpdate()`。

**6. `sidebar.loadFile()` 有两个前置条件，顺序错了面板就是空白。**

源码里（`JavascriptAPISidebarView.swift`）：

```swift
func loadFile(_ path: String) {
  guard player!.mainWindow.loaded else {
    throwError(withMessage: "sidebar.loadFile called when window is not available...")
    return
  }
  ...
  messageHub.clearListeners()          // ← 先注册的监听会被清掉
}
```

所以：**必须在 `iina.window-loaded` 之后调 `loadFile`**（启动阶段直接调会抛异常，面板永远空白），而且 **`onMessage` 要排在 `loadFile` 之后**（写在前面会被 `clearListeners()` 抹掉，消息静默丢失，没有任何报错）。本插件两条都占了：挂 `iina.window-loaded`，外加一段 500ms 的短轮询兜住「事件已经过去」的情况；订阅紧跟在 `loadFile` 之后。

面板和 overlay 一样是独立 WKWebView，拿不到 IINA API，只能 `postMessage` 通信；页面加载完成后发 `hello`，主文件收到就推一帧完整状态。

## 目录结构

```
Info.json             # 清单：元数据、权限、偏好默认值、ghRepo/ghVersion
main.js               # 全部逻辑（无构建步骤，纯 ES6）
overlay.html          # 录制中的悬浮指示层（不可点击）
sidebar.html          # 侧边栏录制面板（按钮 / 状态 / 常用设置）
preferences.html      # 偏好页，手写绑定（不依赖 data-pref-key 的隐式行为）
packaging/
  pack.sh             # 打包：门禁 + 暂存 + 压缩 + 校验
  zip-plugin.sh       # 生成 IINA 认的 .iinaplgz（顶层平铺，无外层目录）
  verify-package.sh   # 按 IINA 的消费方式校验产物
  dev-manifest.mjs    # 从根 Info.json 生成 dev 清单
  bump-version.mjs    # 改版本号 + ghVersion 自增
scripts/
  dev.sh              # make dev / undev 的实现
  fix-mp4.sh          # 修复已录好的、macOS 无法预览的 MP4
tests/simulate.js     # mock iina 对象跑主链路 + 文案表校验
.github/              # CI、发布、main→master 镜像、issue/PR 模板
build/                # 打包产物；build/dev 是 make dev 拼出的开发插件目录
```

**为什么运行时文件必须在仓库根**：IINA 从 GitHub 安装有两条路，先看 latest release 里有没有 `.iinaplgz`，没有（或者 `api.github.com` 被限流、请求失败）就退回下载 `archive/main.zip`，然后 `mv <解包目录>/*/* <插件目录>/` —— 也就是**把仓库根直接当成插件目录**，再按 `entry` 找 `main.js`。所以 `main.js` / `overlay.html` / `sidebar.html` / `preferences.html` 放在子目录里会让这条兜底路径永远失败，报错是「IINA 无法加载此插件，可能是格式错误」，和真正的包损坏长得一模一样。更新检查另外直接抓 `raw.githubusercontent.com/<ghRepo>/<branch>/Info.json`，所以清单也在根。

`make dev` 不直接挂仓库根，而是在 `build/dev/` 里拼一个目录：一份 identifier 带 `.dev` 的 `Info.json`，加上从仓库根同步来的四个运行时文件。其中 `main.js` 是软链（IINA 自己用 FileManager 读它），三个 HTML 页面是**实体副本**——IINA 用 `WKWebView.loadFileURL(_:allowingReadAccessTo: plugin.root)` 加载设置页、悬浮层和侧边栏，WebKit 只放行插件目录内的真实路径，软链指回仓库根会被拒绝（症状：设置页显示「无法加载此页面」、录制时没有 REC 悬浮角标、侧边栏空白）。所以改 `main.js` 重启 IINA 即生效，改了 HTML 页面要重新 `make dev` 再重启。

## 发布

### 1. 打包

```bash
make pack                # 按现有版本号打包
make pack VERSION=1.0.1  # 改版本号 + ghVersion 自增 + 自测 + 打包 + 校验
```

产物：`build/LiveRecorder-<version>.iinaplgz`，里面只有 `Info.json` / `main.js` / `overlay.html` / `sidebar.html` / `preferences.html` / `LICENSE`。

`Info.json` 里有两个字段是给分发用的：

| 字段 | 作用 |
| --- | --- |
| `ghRepo` | `owner/repo`，IINA 用它匹配安装来源、拼更新检查地址 |
| `ghVersion` | 整数，**每次发版必须 +1**。IINA 拉 `raw.githubusercontent.com/<ghRepo>/<branch>/Info.json`，比这个数变大才提示更新 |

### 2. 推到 GitHub

```bash
git remote add origin git@github.com:j45un/iina-stream-recorder.git
git push -u origin main
git tag v1.0.0 && git push origin v1.0.0
```

`master` 不用手动推——`.github/workflows/mirror-master.yml` 会在每次 `main` 更新后把它快进到同一提交。

**为什么还需要 `master`**：IINA 1.4.x 的更新检查硬编码读 `master`，1.5.0+ 改读 `main`。两个版本都有人在用，所以两个地址都得有内容。

### 3. 传 release

打 tag 后 `.github/workflows/release.yml` 会自动构建并创建 release（先校验 tag 与 `Info.json` 的版本一致，再跑测试和打包）。本地手动发也可以：

```bash
gh release create v1.0.0 build/LiveRecorder-1.0.0.iinaplgz \
  --title "1.0.0" --notes "首个公开版本"
```

**资产文件名必须保留 `.iinaplgz` 后缀**——IINA 就是靠这个后缀认出安装包的；没有它就只能退回源码安装。

### 用户端怎么收到更新

IINA 的插件页有个圆形箭头按钮（设置 › 插件），点它会对所有插件跑一遍
`JavascriptPlugin.checkNewVersion()`。这段逻辑在 1.5.2 里是：

```swift
Just.get("https://raw.githubusercontent.com/\(ghRepo)/main/Info.json") { ... }
if newGHVersion > ghVersion { /* 有更新 */ }
```

三个要点，缺一条用户就「看不到更新」：

| 条件 | 说明 |
| --- | --- |
| 读的是 `main`（1.5+）/ `master`（1.4.x） | 所以两个分支都要有 `Info.json`，`mirror-master.yml` 负责这件事 |
| 比的是 **`ghVersion` 整数**，不是 `version` 字符串 | 改代码升了 `version` 却没升 `ghVersion`，用户永远看不到更新，而且没有任何报错 |
| 必须**严格大于** | 相等不算更新。所以每版都要 +1 |

`release.yml` 现在会在发 tag 时用 `packaging/check-version.mjs` 跟上一个 tag 比对，
`ghVersion` 没递增直接失败，避免发出去一个「谁都收不到」的版本。本地可以提前自查：

```bash
make check-version    # 对比工作区 Info.json 与最近一个 tag
```

另外 `raw.githubusercontent.com` 带 `cache-control: max-age=300`——**刚发完版最多有 5 分钟窗口**，
在这期间点检查更新可能还拿到旧内容。`release.yml` 的最后一个步骤会主动请求两个分支并打印
实际读到的 `ghVersion`，用日志里的 `::warning::` 就能区分是「CDN 还没刷」还是「发布本身有问题」。

### 4. 上架官方列表（可选）

`https://iina.io/plugins/` 那份列表不是自动抓的，要 PR：

1. Fork `iina/iina`
2. 改 `develop` 分支根目录的 `plugins.json`，按 name 字母序插一条：

```json
{
  "name": "Live Recorder",
  "url": "https://github.com/j45un/iina-stream-recorder",
  "desc": "为直播流一键录制：边看边存、定时停止、断流续录、可选转封装 MP4。",
  "id": "com.j45un.iina-live-recorder"
}
```

3. 提 PR，等维护者合并

`id` 必须和 `Info.json` 里的 `identifier` 完全一致。

### 发版检查清单

- [ ] `make pack VERSION=<新版本>` 通过（脚本会先跑 `node --check` 和自测）
- [ ] `make check-version` 通过：`ghVersion` 比上一版大（**这条最容易被忘，忘了用户就收不到更新**）
- [ ] release 里挂的是 `.iinaplgz`，不是 zip
- [ ] `main` 推了，且 `master` 已被工作流快进
- [ ] 找台干净机器，用 `owner/repo` 走一遍 IINA 的安装流程

## 多语言

IINA 1.4.x **没有**给插件提供 locale API（`iina.core` 里没有 `locale`），`Info.json` 的 `localized` 也不被读取——`MenuController` 打印的是 `plugin.name` 原文，所以菜单分组标题始终是英文的 `Live Recorder`。语言只能由插件自己处理：

```js
// 系统语言：JavaScriptCore 自带 ICU
Intl.DateTimeFormat().resolvedOptions().locale   // → "zh-Hans-CN" / "en-US"

// 用户覆盖：偏好 language = auto | zh-Hans | en
```

实现要点：

- `main.js`、`preferences.html`、`sidebar.html` 各持一份 `I18N` 表——设置页和侧边栏面板都是独立的 JS 上下文，没法 `import` 主文件，而 `file://` 下的 `fetch` 又被 CORS 挡着，所以只能各存一份
- 三份表由测试守护：`node tests/simulate.js` 会解析三个文件里的字典，断言中英 key 完全对齐、`t("…")` 与 `data-i18n*` 引用的 key 都有定义
- 占位符用位置参数：`t("o.started", name)` → `开始录制：xxx` / `Recording: xxx`
- 切换语言后菜单要重建，所以 `menuSignatureNow()` 把 locale 也算进签名，并有一个 2 秒轮询——IINA 的偏好没有变更事件，只能轮询
- 悬浮层的 `REC` 不翻译：这是录像的通用标记，中英文都不别扭

## 开发

```bash
make test     # node --check + 113 条逻辑自测
make dev      # 同步运行时文件进 build/dev 并挂进 IINA（生成 dev 清单）
make pack     # 打包 + 包结构校验
make undev    # 撤掉软链
```

调试看 IINA 的「窗口 › 日志查看器」，子系统选 `player<id> - Live Recorder`；1.4.0+ 还可以用「插件 › 开发者工具」在插件上下文里跑 JS。

改动前请先读 [CONTRIBUTING.md](CONTRIBUTING.md)——里面记着三个**会直接崩掉 IINA** 的坑（菜单就地改写、入口里刷新菜单、overlay 的调用时序），自测里都有对应断言。

## 权限说明

`show-osd`、`show-alert`、`video-overlay`、`file-system`。没有 `network-request`——插件自己不联网，网络全由 mpv 负责。侧边栏面板不需要额外权限（`sidebarTab` 不是权限项）。
