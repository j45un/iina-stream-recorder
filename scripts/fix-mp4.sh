#!/usr/bin/env bash
#
# fix-mp4.sh — 修复「能播放但 macOS 没缩略图、空格预览报错」的 MP4
#
# 病因：mpv 的 stream-record 会往容器里写一份占位用的 avcC（H.264 参数集），
# 里面 SPS 声称 Level 1.0 / 极小分辨率，而真实码流是 Level 3.1 / 720x1280。
# ffmpeg 和 mpv 会忽略这份错误信息、改用码流里的 SPS 解码，所以播放正常；
# AVFoundation 严格按 avcC 建解码器，直接判定「无法解码」，于是 Finder 出不了
# 缩略图，Quick Look 也打不开。
#
# 修法：经 MPEG-TS 中转一次，逼 ffmpeg 从真实码流重建参数集，再封装回 MP4。
# 全程 -c copy，不重新编码，画质无损。
#
# 用法：
#   ./fix-mp4.sh 录像.mp4                # 生成 录像.fixed.mp4，原文件不动
#   ./fix-mp4.sh 录像.mp4 --replace      # 修好后替换原文件（原文件直接删除，不进废纸篓）
#   ./fix-mp4.sh ~/Movies/IINA\ Recordings   # 目录：处理里面所有 mp4
#   ./fix-mp4.sh 录像.mp4 --check        # 只检查能不能被 macOS 解码
#
set -uo pipefail

FFMPEG="${FFMPEG:-$(command -v ffmpeg || true)}"
FFPROBE="${FFPROBE:-$(command -v ffprobe || true)}"
AVCONVERT="/usr/bin/avconvert"
MAX_TRIM=12

if [ -z "$FFMPEG" ] || [ -z "$FFPROBE" ]; then
  echo "找不到 ffmpeg / ffprobe。装一个：brew install ffmpeg" >&2
  exit 1
fi

red()   { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
dim()   { printf '\033[2m%s\033[0m\n' "$*"; }

# 用系统自己的解码链路验证：AVFoundation 能解码 == Finder/Quick Look 能预览。
# 只解码前 3 秒：实测坏文件在 3 秒处就会报 Cannot Decode，而 1 秒还会漏判；
# 3 秒足够暴露问题，长片也不用等整部转码。
av_can_decode() {
  local f="$1" probe_out
  [ -x "$AVCONVERT" ] || return 2
  probe_out="$(mktemp -t avchk).mov"
  if "$AVCONVERT" --preset Preset640x480 --source "$f" --output "$probe_out" \
       --start 0 --duration 3 >/dev/null 2>&1 \
     && [ -s "$probe_out" ]; then
    rm -f "$probe_out"
    return 0
  fi
  rm -f "$probe_out"
  return 1
}

check_only() {
  local f="$1"
  printf '%-60s ' "$(basename "$f")"
  av_can_decode "$f"
  case $? in
    0) green "可解码（macOS 能预览）" ;;
    1) red   "无法解码（没有缩略图 / 空格预览失败）" ;;
    *) dim   "跳过（系统没有 avconvert）" ;;
  esac
}

fix_one() {
  local src="$1" replace="$2"
  local base dir stem out tmp codec kf bsf trim_args=()

  base="$(basename "$src")"
  dir="$(dirname "$src")"
  stem="${base%.*}"
  out="$dir/$stem.fixed.mp4"
  tmp="$dir/.fixmp4.$$.ts"

  echo
  dim "→ $base"

  codec="$("$FFPROBE" -hide_banner -v error -select_streams v:0 \
            -show_entries stream=codec_name -of default=nw=1:nk=1 "$src" 2>/dev/null | head -1)"
  case "$codec" in
    h264) bsf="h264_mp4toannexb" ;;
    hevc) bsf="hevc_mp4toannexb" ;;
    "")   red "  读不出视频流，跳过"; return 1 ;;
    *)    red "  不支持的编码 ${codec}，跳过"; return 1 ;;
  esac
  echo "  编码：$codec"

  # 首个关键帧：录制常常从 GOP 中间开始，前面那些 P 帧解出来是花屏
  kf="$("$FFPROBE" -hide_banner -v error -select_streams v:0 \
          -show_entries packet=pts_time,flags -of csv=p=0 \
          -read_intervals "%+#600" "$src" 2>/dev/null \
        | awk -F, '$2 ~ /K/ {print $1; exit}')"
  if [ -n "$kf" ] && awk -v a="$kf" -v b="$MAX_TRIM" 'BEGIN{exit !(a>0.05 && a<=b)}'; then
    trim_args=(-ss "$kf")
    echo "  首个关键帧在 ${kf}s，从那里开始封装（丢掉前面的坏帧）"
  fi

  echo "  第一趟：重建参数集 → MPEG-TS"
  if ! "$FFMPEG" -hide_banner -loglevel error -y ${trim_args[@]+"${trim_args[@]}"} -i "$src" \
        -map 0:v:0 -map 0:a:0? -dn -sn -c copy -bsf:v "$bsf" -f mpegts "$tmp"; then
    red "  第一趟失败"; rm -f "$tmp"; return 1
  fi

  echo "  第二趟：MPEG-TS → MP4（faststart）"
  local tag_args=()
  [ "$codec" = "hevc" ] && tag_args=(-tag:v hvc1)
  if ! "$FFMPEG" -hide_banner -loglevel error -y -i "$tmp" \
        -map 0:v:0 -map 0:a:0? -dn -sn -c copy ${tag_args[@]+"${tag_args[@]}"} \
        -map_metadata -1 -movflags +faststart -avoid_negative_ts make_zero "$out"; then
    red "  第二趟失败"; rm -f "$tmp"; return 1
  fi
  rm -f "$tmp"

  printf '  结果：'
  av_can_decode "$out"
  case $? in
    0) green "AVFoundation 可解码 ✓" ;;
    1) red   "仍然无法解码 —— 可能是码流本身损坏" ;;
    *) dim   "已生成，未能验证（系统没有 avconvert）" ;;
  esac

  if [ "$replace" = "1" ]; then
    local backup="$dir/.trash-$stem.$$"
    mv -f "$src" "$backup" && mv -f "$out" "$src" && rm -f "$backup"
    green "  已替换原文件：$base"
  else
    green "  已生成：$(basename "$out")"
  fi
}

if [ $# -eq 0 ]; then
  sed -n '3,22p' "$0" | sed 's/^# \{0,1\}//'
  exit 1
fi

MODE="copy"
TARGETS=()
for arg in "$@"; do
  case "$arg" in
    --replace) MODE="replace" ;;
    --check)   MODE="check" ;;
    -h|--help) sed -n '3,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) TARGETS+=("$arg") ;;
  esac
done

FAILED=0
for t in "${TARGETS[@]}"; do
  if [ -d "$t" ]; then
    while IFS= read -r -d '' f; do
      case "$f" in *.fixed.mp4) continue ;; esac
      if [ "$MODE" = "check" ]; then check_only "$f"; else fix_one "$f" "$([ "$MODE" = replace ] && echo 1 || echo 0)" || FAILED=$((FAILED+1)); fi
    done < <(find "$t" -maxdepth 1 -type f -iname '*.mp4' -print0 | sort -z)
  elif [ -f "$t" ]; then
    if [ "$MODE" = "check" ]; then check_only "$t"; else fix_one "$t" "$([ "$MODE" = replace ] && echo 1 || echo 0)" || FAILED=$((FAILED+1)); fi
  else
    red "找不到：$t"
    FAILED=$((FAILED+1))
  fi
done

echo
if [ "$FAILED" -gt 0 ]; then
  red "有 $FAILED 个文件处理失败"
  exit 1
fi
green "全部完成"
