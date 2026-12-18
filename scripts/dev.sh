#!/usr/bin/env bash
#
# dev.sh link | unlink
#
# 开发模式：在 build/dev/ 里拼出一个插件目录挂进 IINA，改 main.js 重启 IINA 即生效。
#
# 为什么不直接把仓库根挂进去：根上的 Info.json 是「正式发布」那份，identifier 不带
# .dev 后缀。IINA 只允许一个同 identifier 的插件，dev 版会和已安装的正式版撞车
# （loadPlugins() 会给第二个的 identifier 追加 UUID，连带 enabled 标记、偏好、数据目录
# 全部错位）。所以 dev 目录里放一份改过 identifier 的 Info.json，运行时文件从仓库根
# 同步过来——main.js 用软链，三个 HTML 页面必须复制实体文件（原因见下）。
#
# 为什么 HTML 不能用软链：IINA 加载设置页、悬浮层、侧边栏都用
# `WKWebView.loadFileURL(url, allowingReadAccessTo: plugin.root)`，WebKit 会把路径
# realpath 之后再校验是否落在 plugin.root 之内。软链指向 build/dev 之外的仓库根，读取
# 直接被拒——表现就是设置页显示「无法加载此页面」，悬浮层永远等不到加载完成事件（录制
# 时看不到 REC 角标），侧边栏标签页一片空白。main.js 不经过 WKWebView（IINA 自己用
# FileManager 读），所以软链没问题，改 JS 仍然重启 IINA 即生效。
#
# 运行时文件为什么必须在仓库根：IINA 从 GitHub 安装时，release 里没有 .iinaplgz 就退回
# `archive/main.zip` + `mv */*`，把仓库根当插件目录按 entry 找 main.js。放到子目录里会
# 让那条兜底路径永远失败。
#
# 不用 `iina-plugin link`：它会把目录名后缀再叠一次（foo.iinaplugin-dev.iinaplugin-dev），
# 而它做的事就是建一个软链，这里直接建，名字可控。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGINS_DIR="$HOME/Library/Application Support/com.colliderli.iina/plugins"
LINK_NAME="live-recorder.iinaplugin-dev"
LINK="$PLUGINS_DIR/$LINK_NAME"
DEV_DIR="$ROOT/build/dev"

action="${1:-link}"

remove_stale() {
  # 早期版本把仓库根直接挂进去过（iina-stream-recorder.iinaplugin-dev），
  # 那份用的是正式 identifier，留着会和 dev 版同时出现在菜单里。
  # plugin.iinaplugin-dev 是运行时文件还放在 plugin/ 时留下的。
  for old in "$PLUGINS_DIR/iina-stream-recorder.iinaplugin-dev" "$PLUGINS_DIR/plugin.iinaplugin-dev"; do
    if [ -L "$old" ]; then
      rm -f "$old"
      echo "dev: 移除旧软链 $(basename "$old")"
    fi
  done
}

case "$action" in
  link)
    rm -rf "$DEV_DIR"
    mkdir -p "$DEV_DIR"
    node "$ROOT/packaging/dev-manifest.mjs" "$ROOT/Info.json" "$DEV_DIR/Info.json"
    for f in main.js overlay.html preferences.html sidebar.html; do
      [ -f "$ROOT/$f" ] || { echo "dev: 缺少运行时文件 $f" >&2; exit 1; }
      if [ "$f" = "main.js" ]; then
        ln -s "$ROOT/$f" "$DEV_DIR/$f"
      else
        # 必须是实体文件，不能是软链：WKWebView 的 allowingReadAccessTo 只放行
        # plugin.root（build/dev）内的真实路径，详见文件头注释。
        cp "$ROOT/$f" "$DEV_DIR/$f"
      fi
    done
    mkdir -p "$PLUGINS_DIR"
    remove_stale
    if [ -L "$LINK" ]; then rm -f "$LINK"; fi
    ln -s "$DEV_DIR" "$LINK"
    echo "dev: $LINK -> $DEV_DIR"
    echo "dev: 重启 IINA 生效；首次使用需在「设置 › 插件」里启用 “Live Recorder (dev)”"
    echo "dev: 改 main.js 直接重启 IINA；改了 HTML 页面需重新 make dev 再重启"
    ;;
  unlink)
    if [ -L "$LINK" ]; then
      rm -f "$LINK"
      echo "dev: 已移除 ${LINK}，重启 IINA 生效"
    else
      echo "dev: 没有找到 ${LINK}"
    fi
    remove_stale
    ;;
  *)
    echo "usage: dev.sh link|unlink" >&2
    exit 2
    ;;
esac
