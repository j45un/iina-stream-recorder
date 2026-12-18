# 更新记录

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [1.1.0] — 2026-12-18

### 新增

- **含缓存起录（dump-cache 路线）**。开始录制时先用 mpv 的 `dump-cache` 把 demuxer 缓存里「进度条位置 → 缓存末尾」这一段导出，同时 `stream-record` 续录实时新到的包，停止转封装时用 ffmpeg concat demuxer 拼成一个文件（按「缓存段时长 − 续录首帧 pts」校正接缝偏移，实测帧级连续、音画同步）。
  - 新偏好 `includeCache`（默认开，设置页与侧边栏均有开关）；只在开启「结束后转封装为 MP4」且找到 ffmpeg 时生效
  - 缓存里没有领先数据、`dump-cache` 失败（0 字节）或开关关闭时自动退回原来的「从新包开始录」，不留临时文件
  - 主文件没数据但缓存段有数据时（例如暂停时点录制）缓存段顶上来当正式文件

### 修复

- **dev 模式下插件设置页显示「无法加载此页面」，录制悬浮层和侧边栏也不加载**。`make dev` 原先在 `build/dev/` 里把 `overlay.html` / `preferences.html` / `sidebar.html` 做成指向仓库根的软链，但 IINA 加载这三个页面走 `WKWebView.loadFileURL(_:allowingReadAccessTo: plugin.root)`，WebKit 按真实路径校验读权限，指向插件目录之外的软链会被直接拒绝。现在这三个页面复制成 `build/dev/` 内的实体文件（`main.js` 仍用软链，不受影响）；改了 HTML 后需重新 `make dev` 再重启 IINA
- **录制成品画面的旋转角度与播放时不一致**。`displayRotation()` 把 `video-params/rotate` 和 `video-rotate` 相加，但 mpv 的 `video-params/rotate`（滤镜链输入帧参数）已经包含 `video-rotate`（`f_decoder_wrapper.c` 里 `m.rotate = (m.rotate + video_rotate) % 360`），用户旋转被算了两次：
  - IINA 里转 90° → 存成 180°
  - IINA 里转 180° → 存成 0°（完全不转）
  - IINA 里转 270° → 存成 180°
  
  现在直接以 `video-params/rotate` 为准（`video-rotate = -1` 时 mpv 已把角度清零，同样自然为 0）

### 文档

- 更正录制起点的说明：`stream-record` 从点击后的下一个新包开始写，不回放已缓存数据，起点是实时读取位置而不是进度条的播放位置

## [1.0.8] — 2026-12-15

### 修复

- **推流结束或手动暂停后录制不自动停止**。表现是弹出提示（「播放已暂停，录制不会自动停止」），但录制一直挂着，直到手动点停止。两个根因：
  - `looksLive()` 用「网络资源且 `duration` 未知」判断直播，但 mpv 对直播流照样给出 `duration`：HTTP-FLV 直播会随时间递增（实测 4.2 → 5.2 → 6.2 …），HLS 直播是当前播放列表窗口长度。于是暂停时 `looksLive()` 恒为 false，3 秒收尾分支永远进不去。现在改为按「是否网络资源」判断：网络流暂停 3 秒后收尾，本地文件不受影响
  - IINA 默认 `keep-open=yes`：推流结束时 mpv 停在最后一帧并自己置 `pause=true`，文件不卸载，IINA 1.5.2 不会给插件发 `mpv.end-file`，原来的 `end-file` 监听收不到。现在在 `pause.changed` 和 watchdog 里检查 `mpv.getFlag("eof-reached")`，推流结束立即停止并保存（不等 3 秒宽限）
  - 连带修复「打开网络流自动录制」（`autoStart`）：同样被 `looksLive()` 挡住，带 `duration` 的直播流不会自动开录
- OSD 文案同步：暂停但不会自动停录时提示「播放已暂停，录制不会自动停止」

## [1.0.7] — 2026-12-13

### 新增

- **侧边栏录制面板**。IINA 1.5 起插件可以往侧边栏挂自己的标签页（`Info.json` 的 `sidebarTab`），现在面板里有：
  - 状态卡：录制中/未录制、已录时长、当前文件与体积
  - 一键开始 / 停止（和 `⌃⇧R` 同一个动作）
  - 定时停止：不限 / 30 分 / 1 时 / 2 时
  - 保存目录（系统面板选择）+ 打开所在文件夹
  - 常用开关：结束后转封装 MP4、暂停时停止、录制角标、Finder 定位、画面旋转
  - ffmpeg 状态 + 重新检测
- 菜单新增一级项「录制面板」，点击打开侧边栏；「录制状态」移入「录制选项」子菜单，一级项仍是 4 个（缺 ffmpeg 时 5 个）

### 修复

- 侧边栏面板的加载时序：`sidebar.loadFile()` 要求窗口已加载（否则抛异常），且内部会 `clearListeners()`，所以改成挂 `iina.window-loaded` + 500ms 短轮询兜底，`onMessage` 紧跟 `loadFile` 之后注册。写反的表现是面板空白、消息静默丢失

### 兼容性

- IINA 1.4.x 没有 `iina.sidebar`：菜单和快捷键照常，点「录制面板」会 OSD 提示版本不支持

## [1.0.6] — 2026-12-12

### 新增

- **没装 ffmpeg 时的提示**。录制本身不依赖 ffmpeg（走 mpv 的 `stream-record`），但「结束后转封装为 MP4」需要它。之前只有录完那一刻才弹一句「未找到 ffmpeg」，用户没有补救的入口。现在三处都能看到：
  - 设置页 ffmpeg 路径下面显示状态行（`✓ 已找到：<路径>` / 橙色 `⚠ 未找到 ffmpeg`），附安装命令和「重新检测」按钮
  - 开了转封装又找不到 ffmpeg 时，插件菜单多出第 5 个一级项 `⚠ 未找到 ffmpeg · 安装方法`，点一下 OSD 给命令；装好后自动消失
  - 装完插件第一次启动时提示一次，之后不再重复
- 设置页的「重新检测」按钮：偏好页的 `window.iina` 只有 `preferences`（没有 `utils`），碰不到文件系统，所以由主文件探测后写 `ffmpegDetected` 供页面显示；按钮只写一个时间戳，主文件 2 秒轮询到就重探一次

## [1.0.5] — 2026-12-12

本版没有功能改动，插件行为与 1.0.4 完全一致。发出来是为了让「插件页 › 检查更新」这条链路能被实测一遍，同时补上发布流程里会让更新悄悄失效的漏洞。

### 修复

- **发版时 `ghVersion` 没递增，用户永远收不到更新且没有任何报错**。IINA 的 `checkNewVersion()` 只比 `ghVersion` 这个整数（`version` 字符串它不看），相等就不算更新。现在 `release.yml` 发 tag 时用 `packaging/check-version.mjs` 跟上一个 tag 比对，`ghVersion` 没变大直接失败；本地可以 `make check-version` 提前自查
- release 结束后会主动请求 `main` / `master` 的 `Info.json` 并打印实际读到的 `ghVersion`。`raw.githubusercontent.com` 带 `cache-control: max-age=300`，刚发版最多有 5 分钟窗口读不到新内容，日志里能区分是「CDN 还没刷」还是「发布本身有问题」

### 文档

- README 新增「用户端怎么收到更新」：更新检查读哪个分支、比哪个字段、为什么必须严格递增

## [1.0.4] — 2026-12-12

### 修复

- **录制结束后「在 Finder 中显示」只激活窗口、不选中文件**。开启转封装时，成功路径会删掉原文件并留下同名 MP4，但 reveal 用的还是原路径——`NSWorkspace.activateFileViewerSelecting` 对不存在的路径只会打开父目录，于是看起来就是「Finder 被提到前面，但什么都没选中」。现在 `remux()` 返回实际落盘的路径（成功是 MP4，失败或跳过是原文件），reveal 用它
- 「录制选项 › 打开录制文件夹」在没有录制记录时打开目录，有记录时定位到最近一次录制的文件（打开所在文件夹并选中它）
- reveal 前先确认路径存在，不存在就退回父目录并给 OSD 提示，不再静默失败

## [1.0.3] — 2026-12-11

### 新增

- **成品画面旋转**：转封装时把「容器自带旋转 + IINA 里的旋转」补进成品。`stream-record` 写的是原始包，画面朝向跟播放时看到的无关，所以这一步只能放在转封装里。
  - 默认写 MP4 的 display matrix（`tkhd` 矩阵），零重编码、分辨率与画质都不变
  - 设置页可切成「重编码画面」：`-vf transpose` + libx264 crf 18，像素真的转过来，适合上传到会丢弃元数据的平台
  - 角度来源：`video-params/rotate`（容器声明）+ `video-rotate`（IINA 旋转菜单），都是顺时针，相加后取 `(360 - x) % 360` 喂给 ffmpeg 的 `-display_rotation`（该参数按逆时针计）；`video-rotate = -1`（mpv 的「不旋转」）按 0 处理
  - 只在开启「结束后转封装为 MP4」时生效——FLV/TS 没有 display matrix 这种机制

## [1.0.2] — 2026-12-11

### 修复

- 「录制选项 › 选择保存目录…」现在能真正存下路径。IINA 的 `utils.chooseFile` 返回的是 **Promise**，之前没 `await` 就写进偏好，落到 plist 里是字符串 `"[object Object]"`，之后每次录制都往一个叫 `[object Object]` 的目录写
- `make undev` 在 C locale 下报 `LINK: unbound variable`：`$LINK` 后面紧跟中文全角逗号，某些 locale 会把那个字节当成变量名的一部分。变量统一改成 `${LINK}` 形式

## [1.0.1] — 2026-12-11

### 修复

- 转封装失败时不再留下 0 字节的 `.mp4`。之前只清了中间 TS，ffmpeg 建出来的输出文件留在原地——用户看到「已保留原始文件」的提示，目录里却多一个和源文件同名、双击打不开的空壳
- 通过 GitHub 安装不再报「IINA 无法加载此插件，可能是格式错误」。运行时文件移回仓库根，IINA 在拿不到 release 资产时走的 `archive/main.zip` 兜底路径（`api.github.com` 限流就会走到）才找得到 `entry`

### 变更

- 仓库结构：`main.js` / `overlay.html` / `preferences.html` 从 `plugin/` 移回根目录；`make dev` 改为在 `build/dev/` 拼一份开发插件目录（`.dev` 清单 + 三个软链），改代码仍即时生效

## [1.0.0] — 2026-12-11

首个可用版本。

### 录制

- 走 mpv 的 `stream-record`：直接写 demuxer 收到的数据包，不重新编码、不二次拉流，起点就是当前播放位置
- 容器跟随源流（FLV 源写 `.flv`，TS 源写 `.ts`），不提供覆盖选项——选错容器会写不出数据
- 断流 / 换轨道后自动开新分段接上
- 直播暂停 3 秒后自动收尾保存（可关），继续播放则取消
- 定时停止：菜单里 30 / 60 / 120 分钟，或偏好里设默认时长
- 看门狗：12 秒无首包、45 秒无增长都按失败处理，不会留下一个 0 字节文件

### 转封装

- 结束后可选转 MP4，全程 `-c copy` 无损
- 经 MPEG-TS 中转重建 H.264 参数集：mpv 写进容器的 `avcC` 是占位数据（声称 Level 1.0 / 极小分辨率），ffmpeg 和 mpv 会忽略它，但 AVFoundation 严格照它建解码器，于是 Finder 没缩略图、空格预览报 `Cannot Decode`
- 从首个关键帧起封装，丢掉 GOP 中间的坏帧（最多裁 12 秒）
- 成功后**直接删除**原文件，不进废纸篓；输出小于源文件 5% 视为截断，保留原件

### 界面

- 悬浮指示层：右上角 `● REC 00:12:34 · 128 MB` 胶囊，渲染层叠加，不会进录制文件
- 菜单收敛为单一区块的 4 个一级项（IINA 只渲染前 5 个，超出会塞进 `More…`）
- 多语言：简体中文 / English，默认跟随系统，可在设置页切换

### 已知限制

- 输出容器必须与源一致（`stream-record` 不做 remux）
- App Store 版 IINA 受沙盒限制，可能写不进 `~/Movies`，会自动回退到插件数据目录
- 录制期间切换播放文件会中断当前录制并保存
