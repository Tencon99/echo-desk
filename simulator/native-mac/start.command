#!/bin/zsh
# Start only the opt-in native microphone demo. Do not reuse a board fixture DB.
set -eu
cd "$(dirname "$0")"
[[ -x "$HOME/Library/Application Support/EchoDesk/Echo Desk Recorder.app/Contents/MacOS/Recorder" ]] || {
  print -u2 '请先运行 simulator/native-mac/build.command，构建 Mac 录音助手。'
  exit 1
}
if /usr/sbin/lsof -nP -iTCP:18783 -sTCP:LISTEN >/dev/null 2>&1; then
  print -u2 "18783 已被使用，若是当前真麦演示请继续使用原窗口，不要重复启动。"
  exit 1
fi
export ECHO_FLASH_BOOT=1 ECHO_NATIVE_MAC=1 ECHO_MIC=1 ECHO_MIC_AUTO="${ECHO_MIC_AUTO:-0}"
export ECHO_WOKWI_PORT=4403 ECHO_SIM_PORT=18783 ECHO_SERIAL_WAIT_SECONDS=900
unset ECHO_BOARD_AUDIO ECHO_BOARD_RESUME_DATA ECHO_DEVICE_MQTT ECHO_SUMMARY ECHO_VERIFY
resume_path="$HOME/Library/Application Support/EchoDesk-LAN/native-resume"
if [[ -z "${ECHO_NATIVE_RESUME_DATA:-}" && -r "$resume_path" ]]; then
  export ECHO_NATIVE_RESUME_DATA="$(cat "$resume_path")"
fi
if [[ -n "${ECHO_NATIVE_RESUME_DATA:-}" && ! -f "$ECHO_NATIVE_RESUME_DATA/PG_VERSION" ]]; then
  print -u2 '上次真麦库不可用，已停止启动，避免打开空白库。'
  exit 1
fi
exec ../micropython/start.command
