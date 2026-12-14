"""Read Wokwi VS Code RFC2217 events from this Mac only."""
import sys
import serial

try:
    with serial.serial_for_url("rfc2217://127.0.0.1:4401", baudrate=115200, timeout=0.5) as port:
        data = bytearray()
        while True:
            char = port.read(1)
            if char == b"\n":
                line = bytes(data).strip()
                if line in (b"ECHO/1 READY", b"ECHO/1 START", b"ECHO/1 STOP"):
                    print(line.decode("ascii"), flush=True)
                data.clear()
            elif char:
                if len(data) >= 128:
                    data.clear()
                data.extend(char)
except (OSError, serial.SerialException) as exc:
    sys.exit(f"Wokwi 串口不可用: {exc}")
