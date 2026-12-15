"""Load and follow this project's MicroPython firmware on a local Wokwi port."""
from collections import deque
from pathlib import Path
import os
import re
import select
import sys
import time
import serial


EVENTS = {b"ECHO/1 READY", b"ECHO/1 START", b"ECHO/1 STOP", b"ECHO/1 PING", b"ECHO/1 STORAGE ERROR"}


# 非自启模式：进入 MicroPython 原始 REPL，通过模拟串口执行主脚本。
def load(port, source):
    for _ in range(3):
        port.write(b"\r\x03\x03\x02")
        time.sleep(.15)
        port.write(b"\x01")
        deadline = time.monotonic() + 3
        reply = bytearray()
        while time.monotonic() < deadline:
            reply.extend(port.read(port.in_waiting or 1))
            if b"raw REPL" in reply and reply.rstrip().endswith(b">"):
                # 外层命令保持 ASCII，字节字面量在板端恢复 UTF-8 后执行；中文注释不会改变串口协议。
                port.write(("exec(" + repr(source.encode("utf-8")) + ".decode())").encode("ascii") + b"\x04")
                port.flush()
                return
            if len(reply) > 4096:
                del reply[:-512]
    raise SystemExit("Wokwi REPL 未就绪：请切回仿真标签并重启模拟，再启动桥接。")


# 等待 READY（自启时也可用 PING 确认），再转发 ASCII 协议行；不是读取麦克风。
def follow(port, once=False, connected=lambda: None, autoboot=False):
    ack_channel = os.getenv("ECHO_BOARD_ACK_STDIN") == "1"
    uuid = rb"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
    ack = re.compile(rb"ECHO/1 ACK " + uuid)
    frame = re.compile(rb"ECHO/1 AUDIO (?:BEGIN|END) " + uuid)
    ack_buffer = b""
    recent = deque(maxlen=600)
    ready = False
    end = time.monotonic() + 8
    last_valid = None
    while ready or time.monotonic() < end:
        if autoboot and last_valid is not None and time.monotonic() - last_valid >= 10:
            # VS Code 偶尔仍保留 TCP 连接，但仿真已暂停；关闭旧会话后由桥重新连接。
            raise SystemExit("仿真心跳中断")
        if ack_channel and select.select([sys.stdin], [], [], 0)[0]:
            chunk = os.read(sys.stdin.fileno(), 4096)
            if not chunk:
                ack_channel = False
            for line in chunk.splitlines(keepends=True):
                ack_buffer = (ack_buffer + line)[-128:]
                if ack_buffer.endswith(b"\n"):
                    if ack.fullmatch(ack_buffer.rstrip(b"\r\n")):
                        port.write(ack_buffer)
                    ack_buffer = b""
        char = port.read(1)
        if char == b"\n":
            line = bytes(recent).strip()
            recent.clear()
            if line.startswith(b"OK"):
                line = line[2:]
            if line in EVENTS or line in (b"ECHO/1 AUDIO BEGIN", b"ECHO/1 AUDIO END") or frame.fullmatch(line) or line.startswith(b"ECHO/1 PCM "):
                if not ready and (line == b"ECHO/1 READY" or autoboot and line == b"ECHO/1 PING"):
                    connected()
                    ready = True
                    if line == b"ECHO/1 PING":
                        print("ECHO/1 READY", flush=True)
                if ready:
                    last_valid = time.monotonic()
                    print(line.decode("ascii"), flush=True)
                if ready and once:
                    return
        elif char:
            recent.extend(char)
    raise SystemExit("未收到 Wokwi ESP32 READY，请检查仿真是否正在运行。")


def main():
    source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
    number = int(os.environ.get("ECHO_WOKWI_PORT", "4401"))
    if not 1024 <= number <= 65535:
        raise SystemExit("无效的 Wokwi 本机端口")
    autoboot = os.getenv("ECHO_FLASH_BOOT") == "1"
    default_wait = 600 if os.getenv("ECHO_BOARD_AUDIO") == "1" else 150
    try:
        wait = min(1200, max(15, int(os.getenv("ECHO_SERIAL_WAIT_SECONDS", str(default_wait)))))
    except ValueError:
        wait = default_wait
    deadline = time.monotonic() + wait
    warned = False
    has_connected = False

    def connected():
        nonlocal has_connected
        has_connected = True
    while time.monotonic() < deadline:
        try:
            with serial.serial_for_url(f"rfc2217://127.0.0.1:{number}", baudrate=115200, timeout=.4) as port:
                if not autoboot:
                    load(port, source)
                follow(port, once="--follow" not in sys.argv, connected=connected, autoboot=autoboot)
                return
        except (OSError, serial.SerialException, SystemExit) as error:
            # Keep the browser closed until the simulator starts responding.
            # A known disconnection after a successful handshake must not silently re-arm recording.
            if has_connected:
                raise SystemExit("Wokwi 串口已断开") from None
            if isinstance(error, SystemExit) and str(error).startswith("未收到"):
                reason = "ESP32 未回传 READY"
            else:
                reason = "串口等待仿真响应"
            if not warned:
                print(f"{reason}：先保持 Wokwi 电路在前台，桥接会自动重试。", file=sys.stderr, flush=True)
                warned = True
            time.sleep(1)
    raise SystemExit(f"{wait} 秒内 Wokwi 没有回传 READY，请恢复仿真后重新启动桥接。")



if __name__ == "__main__":
    main()
