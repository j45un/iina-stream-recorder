#!/usr/bin/env bash
#
# pack.sh [new version]
#
#   ./packaging/pack.sh            # 用 Info.json 里现有的版本号打包
#   ./packaging/pack.sh 1.0.1      # 改版本号 + ghVersion 自增，然后打包
#
# 产物：build/LiveRecorder-<version>.iinaplgz
#
# 打包前先跑自测：这个插件已经因为「改完直接发」崩过两次（多开 abort、启动 SIGTRAP），
# 门禁比速度重要。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGE="$ROOT/build/stage"
OUT_DIR="$ROOT/build"

NEW_VERSION="${1:-}"
if [ -n "$NEW_VERSION" ]; then
  node "$ROOT/packaging/bump-version.mjs" "$NEW_VERSION" "$ROOT/Info.json"
fi

VERSION="$(node -p 'require(process.argv[1]).version' "$ROOT/Info.json")"
GHVER="$(node -p 'require(process.argv[1]).ghVersion' "$ROOT/Info.json")"
GHREPO="$(node -p 'require(process.argv[1]).ghRepo || "?"' "$ROOT/Info.json")"
NAME="LiveRecorder-${VERSION}.iinaplgz"

echo "打包 Live Recorder ${VERSION}（ghVersion ${GHVER}）"

# 门禁：语法 + 自测。任何一步失败都不产出包，免得留下一个看着像成品的旧文件。
node --check "$ROOT/main.js"
( cd "$ROOT" && node tests/simulate.js > /dev/null )

rm -rf "$STAGE"
mkdir -p "$STAGE"

# 包内布局 = 根 Info.json + 根上的运行时文件。
#
# 运行时文件必须待在仓库根，不能挪进子目录：IINA 从 GitHub 安装时，如果拿不到 latest
# release 里的 .iinaplgz（比如 api.github.com 被限流），会退回去下 archive/main.zip，
# 再 `mv <解包目录>/*/* <插件目录>/` —— 也就是把仓库根直接当成插件目录，然后按 entry
# 找 main.js。放进 plugin/ 的话那条路径必然找不到 entry，用户看到的是「IINA 无法加载
# 此插件，可能是格式错误」，而且和真正的包损坏长得一模一样。
cp "$ROOT/Info.json" "$STAGE/"
for f in main.js overlay.html preferences.html sidebar.html; do
  [ -f "$ROOT/$f" ] || { echo "pack: 缺少运行时文件 $f" >&2; exit 1; }
  cp "$ROOT/$f" "$STAGE/"
done
[ -f "$ROOT/LICENSE" ] && cp "$ROOT/LICENSE" "$STAGE/"

"$ROOT/packaging/zip-plugin.sh" "$STAGE" "$OUT_DIR/$NAME"
"$ROOT/packaging/verify-package.sh" "$OUT_DIR/$NAME"

echo
echo "已生成：build/${NAME}"
echo "  version   = ${VERSION}"
echo "  ghVersion = ${GHVER}   ← IINA 靠这个数字判断有没有新版本，必须递增"
echo "  ghRepo    = ${GHREPO}"
echo
echo "发布（GitHub 用户名按实际填）："
echo "  git add -A && git commit -m \"Release ${VERSION}\""
echo "  git push origin main"
echo "  git tag v${VERSION} && git push origin v${VERSION}"
echo "  gh release create v${VERSION} build/${NAME} --title \"${VERSION}\" --notes \"...\""
