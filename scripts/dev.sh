#!/usr/bin/env bash
#
# dev.sh link | unlink
#
# 开发模式：把 plugin/ 目录挂进 IINA 的插件目录，改代码重启 IINA 即生效。
#
# 为什么挂 plugin/ 而不是仓库根：根目录放的是「包内布局」的 Info.json（IINA 的更新检查
# 读的就是它），entry 写的是 main.js；而源码在 plugin/ 下，路径对不上。所以 dev 用
# packaging/dev-manifest.mjs 生成一份 plugin/Info.json，identifier 带 .dev 后缀，
# 这样开发版能和正式安装的版本共存，不会互相顶掉。
#
# 不用 `iina-plugin link`：它会把目录名后缀再叠一次（foo.iinaplugin-dev.iinaplugin-dev），
# 而它做的事就是建一个软链，这里直接建，名字可控。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGINS_DIR="$HOME/Library/Application Support/com.colliderli.iina/plugins"
LINK_NAME="live-recorder.iinaplugin-dev"
LINK="$PLUGINS_DIR/$LINK_NAME"

action="${1:-link}"

remove_stale() {
  # 早期版本把仓库根直接挂进去过（iina-stream-recorder.iinaplugin-dev），
  # 那份用的是正式 identifier，留着会和 dev 版同时出现在菜单里。
  for old in "$PLUGINS_DIR/iina-stream-recorder.iinaplugin-dev" "$PLUGINS_DIR/plugin.iinaplugin-dev"; do
    if [ -L "$old" ]; then
      rm -f "$old"
      echo "dev: 移除旧软链 $(basename "$old")"
    fi
  done
}

case "$action" in
  link)
    node "$ROOT/packaging/dev-manifest.mjs" "$ROOT/Info.json" "$ROOT/plugin/Info.json"
    mkdir -p "$PLUGINS_DIR"
    remove_stale
    if [ -L "$LINK" ]; then rm -f "$LINK"; fi
    ln -s "$ROOT/plugin" "$LINK"
    echo "dev: $LINK -> $ROOT/plugin"
    echo "dev: 重启 IINA 生效；首次使用需在「设置 › 插件」里启用 “Live Recorder (dev)”"
    ;;
  unlink)
    if [ -L "$LINK" ]; then
      rm -f "$LINK"
      echo "dev: 已移除 $LINK，重启 IINA 生效"
    else
      echo "dev: 没有找到 $LINK"
    fi
    remove_stale
    ;;
  *)
    echo "usage: dev.sh link|unlink" >&2
    exit 2
    ;;
esac
