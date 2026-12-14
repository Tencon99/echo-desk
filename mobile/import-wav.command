#!/bin/zsh
# 在模拟器中复用录音列表，不访问服务器，也不触发云端整理。
set -eu
[[ $# -gt 0 ]] || { echo '用法：./import-wav.command 音频.wav [模拟器 UDID]'; exit 2; }
target=$(xcrun simctl get_app_container "${2:-booted}" dev.tencon.echoDesk data)/Documents
mkdir -p "$target"
tmp=$(mktemp "$target/.incoming.XXXXXX")
trap 'rm -f "$tmp"' EXIT
ffmpeg -nostdin -v error -y -protocol_whitelist file -i "$1" -vn -ac 1 -ar 16000 -c:a pcm_s16le -f wav "$tmp"
dest="$target/$(date +%s)000-$(uuidgen).wav"
mv "$tmp" "$dest"
echo "已导入，请在录音页下拉刷新。文件名：${dest:t}"
