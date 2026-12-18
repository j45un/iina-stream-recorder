# 参与开发

插件很小：四个文件、没有构建步骤、没有依赖。主要成本不在写代码，而在**不踩 IINA 的那几个坑**——下面几条都是真崩过的。

## 环境

- macOS + IINA 1.4 或更新（`/Applications/IINA.app`）
- Node 18+（只用于跑测试和打包脚本，插件本身不依赖 Node）

## 目录

```
Info.json          包内布局的清单，也是 IINA 更新检查读的那份（repo 根）
main.js            全部逻辑；overlay.html / preferences.html 是它的两个页面
tests/             用 mock 的 iina 对象跑主链路的自测
packaging/         打包与校验脚本
scripts/           dev 挂载、修复历史 MP4 的运维脚本
```

运行时文件（`main.js` / `overlay.html` / `preferences.html`）必须待在仓库根：IINA 的源码安装兜底路径会把仓库根直接当插件目录按 `entry` 找文件。`make dev` 另外在 `build/dev/` 里拼一份带 `.dev` 后缀 identifier 的清单 + 从仓库根同步的运行时文件，让开发版能和正式安装的版本共存。注意三个 HTML 页面在 `build/dev/` 里必须是实体副本而不是软链：WKWebView 的 `allowingReadAccessTo: plugin.root` 不放行指向插件目录之外的软链，软链会让设置页报「无法加载此页面」、悬浮层和侧边栏加载不出来。

## 开发循环

```bash
make dev      # 生成 dev 清单 + 同步运行时文件到 build/dev，并挂进 IINA 插件目录
make test     # 语法检查 + 自测
make undev    # 撤掉软链
```

改完 JS 要**重启 IINA** 才生效（插件在启动时加载）。日志看「窗口 › 日志查看器」，子系统选 `player1 - Live Recorder`。

## 四条不能破的约定

**1. 菜单项创建后不许改写。** IINA 整个 App 只有一个 Plugins 菜单，每次切窗口都会 `removeAllItems()` 后只重建活动窗口的项；被切走的窗口那个 `NSMenuItem` 就此释放，而 `JavascriptPluginMenuItem` 用 `unowned var nsMenuItem` 持有它。之后再写 `.title` / `.selected` 就是 use-after-free，Swift 直接 `abort()`。要变就整表重建（`rebuildMenu()`）。

**2. 插件入口里不许调 `menu.forceUpdate()`。** 入口是在 `PlayerCore.createPlayerCore()` 的 `dispatch_once` 里求值的，`forceUpdate()` 会同步回到主线程再进同一个 `dispatch_once` → `BUG IN CLIENT OF LIBDISPATCH: trying to lock recursively` → 一启动就 SIGTRAP。`applyMenu()` 里的 `menuBooted` 门禁就是干这个的。

**3. `overlay` 的调用要等加载完成。** `loadFile()` 把 `overlayViewLoaded = true` 放在 `DispatchQueue.main.async` 里，`show()` / `postMessage()` / `onMessage()` 在标志为 false 时**静默返回**。而 `setClickable()` 是唯一没有守卫的，它会在插件后台队列上触发 `pluginInstance.overlayView` 的 `lazy` 初始化，和主队列抢——结果可能造出两个视图，`show()` 解的是没挂上去的那个。所以只在 `iina.plugin-overlay-loaded` 之后才碰它。

自测里对前三条都有断言，改坏了 `make test` 会红。

**4. shell 脚本要同时能在 BSD 和 GNU 工具链上跑。** 本地是 macOS，CI 是 `ubuntu-latest`，同一个脚本两边都要过。已经踩过的坑：`mktemp -t info` 在 BSD 上会自动补 `XXXXXX`，GNU 上直接报 `too few X's in template` 退出；`sed -i ''`、`stat -f`、`date -r`、`readlink -f` 同理各偏一边。写脚本时用两边都认的写法（模板自带 `XXXXXX`、`sed -i.bak` 之类），别指望 `bash -n` 能发现——它只查语法，这类问题只有真跑才炸。

## 提交

- 一个提交做一件事，提交信息写**为什么**，不是复述 diff
- 改动用户可见行为时，同步更新 `README.md` 与 `CHANGELOG.md`
- 动过菜单 / 悬浮层 / 转封装，PR 模板里说明为什么不会重现上面三个坑

## 发布

```bash
make pack VERSION=1.0.1   # 版本号 + ghVersion 自增 + 自测 + 打包 + 校验
git commit -am "Release 1.0.1"
git push origin main
git tag v1.0.1 && git push origin v1.0.1
```

`ghVersion` 忘了加，IINA 永远不会提示更新——这是最容易漏的一步，所以 `make pack VERSION=…` 直接把它自增。

打 tag 后 `release.yml` 会自动构建并把 `.iinaplgz` 挂到 release 上；`mirror-master.yml` 负责把 `main` 快进到 `master`（IINA 1.4.x 的更新检查硬编码读 `master`，1.5+ 读 `main`）。
