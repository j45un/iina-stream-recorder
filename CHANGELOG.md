# 更新记录

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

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
