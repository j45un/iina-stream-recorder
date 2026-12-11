#!/bin/bash
# Live Recorder for IINA — 本机安装 / 卸载
#
#   ./install.sh            开发模式：把仓库根目录软链进 IINA 插件目录（改代码重启 IINA 生效）
#   ./install.sh --copy     正式安装：只复制插件文件到 .iinaplugin 目录
#   ./install.sh --uninstall 移除软链/副本
#
# 发布给别人用不要走这里，走 ./release.sh 生成 .iinaplgz。
#
set -euo pipefail

PLUGIN_DIR="$(cd "$(dirname "$0")" && pwd)"
IINA_PLUGINS="$HOME/Library/Application Support/com.colliderli.iina/plugins"
CLI="/Applications/IINA.app/Contents/MacOS/iina-plugin"
STABLE="$IINA_PLUGINS/LiveRecorder.iinaplugin"
PLUGIN_FILES=(Info.json main.js overlay.html preferences.html)

if [ ! -f "$PLUGIN_DIR/Info.json" ]; then
  echo "找不到 Info.json：$PLUGIN_DIR" >&2
  exit 1
fi

mkdir -p "$IINA_PLUGINS"

case "${1:-}" in
  --uninstall)
    if [ -x "$CLI" ]; then "$CLI" unlink "$PLUGIN_DIR" >/dev/null 2>&1 || true; fi
    rm -f "$IINA_PLUGINS"/*.iinaplugin-dev
    rm -rf "$STABLE"
    echo "已移除 Live Recorder。重启 IINA 生效。"
    ;;
  --copy)
    rm -rf "$STABLE"
    mkdir -p "$STABLE"
    for f in "${PLUGIN_FILES[@]}"; do cp "$PLUGIN_DIR/$f" "$STABLE/"; done
    echo "已安装到：$STABLE"
    echo "重启 IINA 后，在「设置 › 插件」中启用「Live Recorder」。"
    ;;
  *)
    if [ -x "$CLI" ]; then
      "$CLI" link "$PLUGIN_DIR"
    else
      rm -f "$IINA_PLUGINS"/*.iinaplugin-dev
      ln -s "$PLUGIN_DIR" "$IINA_PLUGINS/LiveRecorder.iinaplugin.iinaplugin-dev"
      echo "已建立开发软链 -> $PLUGIN_DIR"
    fi
    echo "重启 IINA 后，在「设置 › 插件」中启用「Live Recorder」。"
    ;;
esac
