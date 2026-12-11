#!/usr/bin/env bash
#
# release.sh — 打包成 IINA 可分发的 .iinaplgz
#
#   ./release.sh            按 Info.json 里现有的 version 打包
#   ./release.sh 1.0.1      改版本号 + ghVersion 自动 +1，然后打包
#
# 产物：build/LiveRecorder-<version>.iinaplgz
# 打包只会带上 Info.json / main.js / overlay.html / preferences.html / LICENSE，
# 不会把 tests、.workbuddy-ai、build 之类的东西塞进用户机器。
#
set -euo pipefail
cd "$(dirname "$0")"

CLI="/Applications/IINA.app/Contents/MacOS/iina-plugin"
[ -x "$CLI" ] || { echo "找不到 iina-plugin CLI：$CLI" >&2; exit 1; }

NEW_VERSION="${1:-}"
if [ -n "$NEW_VERSION" ]; then
  node -e '
    const fs = require("fs");
    const j = JSON.parse(fs.readFileSync("Info.json", "utf8"));
    j.version = process.argv[1];
    j.ghVersion = (j.ghVersion || 0) + 1;
    fs.writeFileSync("Info.json", JSON.stringify(j, null, 2) + "\n");
  ' "$NEW_VERSION"
  echo "版本号 -> $NEW_VERSION（ghVersion 已 +1）"
fi

VERSION="$(node -p 'require("./Info.json").version')"
GHVER="$(node -p 'require("./Info.json").ghVersion')"
GHREPO="$(node -p 'require("./Info.json").ghRepo')"
NAME="LiveRecorder-${VERSION}.iinaplgz"

# 先跑一遍自测，避免把崩掉的版本发出去
if command -v node >/dev/null 2>&1 && [ -f tests/simulate.js ]; then
  echo "跑自测…"
  node --check main.js
  node tests/simulate.js >/dev/null || { echo "自测未通过，已中止" >&2; exit 1; }
fi

rm -rf build
mkdir -p build/LiveRecorder.iinaplugin
cp Info.json main.js overlay.html preferences.html build/LiveRecorder.iinaplugin/
[ -f LICENSE ] && cp LICENSE build/LiveRecorder.iinaplugin/

( cd build && "$CLI" pack LiveRecorder.iinaplugin >/dev/null )
mv "build/LiveRecorder.iinaplugin-${VERSION}.iinaplgz" "build/${NAME}"

echo
echo "已生成：build/${NAME}"
echo "  version   = ${VERSION}"
echo "  ghVersion = ${GHVER}   ← IINA 靠这个数字判断有没有新版本，必须递增"
echo "  ghRepo    = ${GHREPO}"
echo
echo "接下来发布（需要你自己的 GitHub 账号）："
echo
echo "  git add -A && git commit -m \"Release ${VERSION}\""
echo "  git push origin main && git push origin main:master   # main 供安装，master 供更新检查"
echo "  git tag v${VERSION} && git push origin v${VERSION}"
echo "  gh release create v${VERSION} build/${NAME} --title \"${VERSION}\" --notes \"…\""
echo
echo "没有 gh 的话，去 https://github.com/${GHREPO}/releases/new 手动上传 build/${NAME}，"
echo "tag 填 v${VERSION}，资产文件名不要改（IINA 靠 .iinaplgz 后缀识别）。"
