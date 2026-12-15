#!/bin/zsh
set -eu
cd "$(dirname "$0")"
PY="$HOME/Library/Caches/EchoDesk/simulator-python/bin/python"
[[ -x "$PY" ]] || { print -u2 '请先安装 pyserial，见 docs/HARDWARE.md'; exit 1; }
export ECHO_MICROPYTHON=1
exec ../run.command --serial "$@"
