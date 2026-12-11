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
node --check "$ROOT/plugin/main.js"
( cd "$ROOT" && node tests/simulate.js > /dev/null )

rm -rf "$STAGE"
mkdir -p "$STAGE"

# 包内布局 = 根 Info.json + plugin/ 下的运行时文件（不含 dev 专用的 plugin/Info.json）。
cp "$ROOT/Info.json" "$STAGE/"
for f in "$ROOT"/plugin/*; do
  [ "$(basename "$f")" = "Info.json" ] && continue
  cp "$f" "$STAGE/"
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
