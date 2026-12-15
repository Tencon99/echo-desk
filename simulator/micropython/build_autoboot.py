"""Build a reproducible Wokwi-only MicroPython full flash with main.py in LittleFS."""
import argparse
from pathlib import Path
from struct import unpack_from

from littlefs import LittleFS


def build(stock: bytes, main: bytes, audio: bytes | None = None) -> bytes:
    # 镜像由 MicroPython 固件和 LittleFS 组成：Python 源码不是被编译成 ESP32 机器码。
    # ESP32_GENERIC v1.23.0 stock file starts at address 0x1000, with
    # partition data at 0x8000 and the factory application at 0x10000.
    boot_offset = 0x1000
    base = b"\xff" * boot_offset + stock
    if stock[:1] != b"\xe9" or base[0x10000:0x10001] != b"\xe9":
        raise ValueError("此文件不是 ESP32_GENERIC 完整固件")
    entries = []
    for pos in range(0x8000, 0x9000, 32):
        magic, sig, subtype, offset, size, name, flags = unpack_from("<HBBII16sI", base, pos)
        if magic != 0x50AA:
            break
        entries.append((sig, subtype, offset, size, name.strip(b"\0"), flags))
    parts = [(offset, size) for sig, _, offset, size, name, flags in entries
             if sig == 1 and name == b"vfs" and flags == 0]
    if len(parts) != 1:
        raise ValueError("找不到唯一可用的 LittleFS 分区")
    offset, size = parts[0]
    if offset < len(base) or offset + size != 4 * 1024 ** 2 or size % 4096:
        raise ValueError("分区与 4 MiB 仿真镜像布局不匹配")
    fs = LittleFS(block_size=4096, block_count=size // 4096, read_size=32, prog_size=32, lookahead_size=32)
    # 固件启动后会自动执行 LittleFS 中的 main.py；mic.wav 只为板端合成音源演示所用。
    with fs.open("main.py", "wb") as file:
        file.write(main)
    if audio:
        with fs.open("mic.wav", "wb") as file:
            file.write(audio)
    # 重新挂载并回读，确认固件将看到与输入完全相同的源码。
    fs.unmount()
    fs.mount()
    with fs.open("main.py", "rb") as file:
        if file.read() != main:
            raise ValueError("镜像回读不一致")
    return base.ljust(offset, b"\xff") + bytes(fs.context.buffer)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stock", type=Path)
    parser.add_argument("main", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--audio", type=Path)
    args = parser.parse_args()
    if args.output.resolve() in (args.stock.resolve(), args.main.resolve()):
        raise ValueError("拒绝覆盖源固件或源码")
    args.output.write_bytes(build(args.stock.read_bytes(), args.main.read_bytes(), args.audio.read_bytes() if args.audio else None))
