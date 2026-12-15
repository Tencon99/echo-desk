#!/bin/zsh
# 同一个 Wokwi 工程反复构建；只更新本地产物，不覆盖接线和端口配置。
set -eu
script_dir="${0:A:h}"
(( $# <= 1 )) || { print -u2 '用法: prepare-wokwi.command [官方 ESP32_GENERIC MicroPython .bin]'; exit 2; }
stock="${1:-$script_dir/../micropython/micropython.bin}"
stock="${stock:A}"
cd "$script_dir"
[[ -f "$stock" ]] || { print -u2 '未找到官方 MicroPython .bin，请传入其绝对路径。'; exit 2; }
folder="$PWD/wokwi"
[[ -f "$folder/diagram.json" && -f "$folder/wokwi.toml" && ! -L "$folder" ]] || {
  print -u2 '固定 Wokwi 工程配置不存在。'; exit 2;
}
[[ ! -L "$folder/echo-native.bin" ]] || { print -u2 '拒绝覆盖固件符号链接。'; exit 2; }
# 构建失败保留上一次可用固件；同目录原子替换，不让 Wokwi 读到半个文件。
partial="$(mktemp "$folder/.echo-native.bin.XXXXXX")"
trap 'rm -f -- "$partial"' EXIT
uv run --with littlefs-python==0.16.0 --python 3.12 python \
  ../micropython/build_autoboot.py "$stock" ../micropython/main.py "$partial"
if ! cmp -s "$partial" "$folder/echo-native.bin"; then
  mv -f -- "$partial" "$folder/echo-native.bin"
fi
print -r -- "$folder"
