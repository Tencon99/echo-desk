"""Load the demo into the currently running Wokwi ESP32 via MicroPython REPL."""
from pathlib import Path
import time
import serial

source = Path(__file__).with_name("main.py").read_text(encoding="ascii")
with serial.serial_for_url("rfc2217://127.0.0.1:4401", baudrate=115200, timeout=0.4) as port:
    port.write(b"\r\x03\x03\x01")
    reply = port.read_until(b"raw REPL; CTRL-B to exit\r\n>")
    if b"raw REPL" not in reply:
        raise SystemExit("Wokwi MicroPython REPL 未就绪")
    port.write(("exec(" + repr(source) + ")").encode("ascii") + b"\x04")
    port.flush()
    reply = b""
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline and b"ECHO/1 READY" not in reply:
        reply += port.readline()
    if b"ECHO/1 READY" not in reply:
        raise SystemExit("未收到 Wokwi ESP32 READY: " + repr(reply[-300:]))
    print("Wokwi ESP32 READY", flush=True)
