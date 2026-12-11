#!/usr/bin/env bash
#
# verify-package.sh <path to .iinaplgz>
#
# Checks the artifact the way IINA will consume it, not the way we built it:
#   - the archive holds Info.json at its top level (IINA does `mv <tmp>/* <dir>/`)
#   - the packaged manifest is byte-identical to the repository root one (that is the
#     file IINA's update check downloads, so a divergence means users see one version
#     and install another)
#   - entry / preferencesPage / every file they reference are actually inside the archive
#   - nothing from tests/, packaging/ or the repo tooling leaked in
set -euo pipefail

PKG="${1:-}"
if [ -z "$PKG" ] || [ ! -f "$PKG" ]; then
  echo "usage: verify-package.sh <.iinaplgz>" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LISTING="$(unzip -Z1 "$PKG")"

fail() { echo "verify-package: $*" >&2; exit 1; }

printf '%s\n' "$LISTING" | grep -qx 'Info.json' || fail "Info.json is not at the archive root"
[ "$(printf '%s\n' "$LISTING" | grep -c .)" -ge 3 ] || fail "archive holds fewer than 3 entries — build is incomplete"

# The manifest IINA downloads for its update check must be the one users install.
TMP_INFO="$(mktemp -t info)"
unzip -p "$PKG" Info.json > "$TMP_INFO"
cmp -s "$TMP_INFO" "$ROOT/Info.json" || fail "packaged Info.json differs from the repository root copy"

# 用 JSON.parse 而不是 require：临时文件没有 .json 后缀，require 会当成 JS 去编译
read_manifest() {
  node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j[process.argv[2]] ?? ""))' "$TMP_INFO" "$1"
}

ENTRY="$(read_manifest entry)"
PREFS="$(read_manifest preferencesPage)"
[ -n "$ENTRY" ] || fail "Info.json has no entry"
printf '%s\n' "$LISTING" | grep -qx "$ENTRY" || fail "entry '$ENTRY' is missing from the archive"
if [ -n "$PREFS" ]; then
  printf '%s\n' "$LISTING" | grep -qx "$PREFS" || fail "preferencesPage '$PREFS' is missing from the archive"
fi

# The overlay is loaded by name at runtime, so a missing file would only show up as an
# invisible indicator on a user's machine.
if grep -q 'overlay.loadFile' "$ROOT/plugin/main.js"; then
  printf '%s\n' "$LISTING" | grep -qx 'overlay.html' || fail "overlay.html is missing from the archive"
fi

LEAKED="$(printf '%s\n' "$LISTING" | grep -E '^(tests|packaging|scripts|\.github|build)/' || true)"
[ -z "$LEAKED" ] || fail "repo tooling leaked into the package: $LEAKED"

rm -f "$TMP_INFO"

SIZE="$(wc -c < "$PKG" | tr -d ' ')"
echo "verify-package: OK — $PKG ($SIZE bytes, $(printf '%s\n' "$LISTING" | grep -c . ) entries)"
