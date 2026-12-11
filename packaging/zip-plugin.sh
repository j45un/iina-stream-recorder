#!/usr/bin/env bash
#
# zip-plugin.sh <staged plugin dir> <output .iinaplgz>
#
# IINA installs a .iinaplgz by unzipping it into a temp folder and then running
# `mv <tmp>/* <plugin dir>/` (JavascriptPlugin.create(fromPackageURL:)), so the archive
# must hold the plugin files at its TOP LEVEL — no wrapper folder.
#
# This replaces `iina-plugin pack` from IINA.app on purpose: that CLI lives inside the
# app, so it only exists on a Mac with IINA installed, and it names its output
# <dir>-<version>.iinaplgz in the current directory, which then has to be moved. Doing the
# zip here keeps `make pack` runnable on any machine and in CI.
set -euo pipefail

STAGE="${1:-}"
OUT="${2:-}"

if [ -z "$STAGE" ] || [ -z "$OUT" ]; then
  echo "usage: zip-plugin.sh <staged plugin dir> <output .iinaplgz>" >&2
  exit 2
fi

[ -f "$STAGE/Info.json" ] || {
  echo "zip-plugin: $STAGE has no Info.json — IINA would reject the package" >&2
  exit 1
}

mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"

# -X drops the extra file attributes that make a package differ between machines for no
# reason; the dot-prefixed entries are excluded because IINA's `mv *` never moves them
# anyway, so shipping them would only be dead weight.
( cd "$STAGE" && zip -r -X -q "$OUT" . -x '.*' -x '*/.*' )

[ -s "$OUT" ] || {
  echo "zip-plugin: $OUT is empty" >&2
  exit 1
}

echo "zip-plugin: wrote $OUT"
