from machine import Pin
from binascii import b2a_base64, hexlify
import os
import sys
from select import poll, POLLIN
from struct import pack, unpack
from time import ticks_ms, ticks_diff, ticks_add, sleep_ms

MAX_RECORD_MS = 120000
PCM_BYTES_PER_MS = 16
FLASH_RESERVE = 32768

button = Pin(27, Pin.IN, Pin.PULL_UP)
led = Pin(26, Pin.OUT, value=0)
started = heartbeat = ticks_ms()
button_raw = button_stable = button.value()
button_changed = started
recording = False


# 模拟麦克风：读取板载测试 WAV，在按键有效期间逐段采样，不读取 Mac。
class SimulatedMic:
    def __init__(self):
        self.source = self.take = None

    # 开始一次采样：定位 WAV 的 data 段，再新建暂存 PCM；失败时不进入采集。
    def start(self):
        self.count = 0
        try:
            self.source = open("/mic.wav", "rb")
            if self.source.read(12)[8:] != b"WAVE":
                raise ValueError()
            while True:
                head = self.source.read(8)
                if len(head) != 8:
                    raise ValueError()
                size = unpack("<I", head[4:])[0]
                if head[:4] == b"data":
                    self.left = size
                    break
                self.source.seek(size + (size & 1), 1)
            stat = os.statvfs("/outbox")
            self.capacity = min(MAX_RECORD_MS * PCM_BYTES_PER_MS,
                                max(0, stat[0] * stat[4] - FLASH_RESERVE)) & ~1
            if self.capacity < 3200:
                raise OSError("flash full")
            self.take = open("/outbox/partial", "wb")
            self.take.write(b"\0" * 44)
        except (OSError, ValueError):
            if self.source:
                self.source.close()
            if self.take:
                self.take.close()
            self.source = self.take = None
        return self.take is not None

    # 输入本次按住的毫秒数；每毫秒应有 16 字节 PCM，源样本耗尽后补静音。
    def sample_until(self, elapsed_ms):
        if not self.take:
            return
        target = min(elapsed_ms * PCM_BYTES_PER_MS, self.capacity)
        while self.count + 2 <= target:
            length = min((target - self.count) & ~1, 384)
            if self.left:
                fragment = self.source.read(min(length, self.left))
                self.left -= len(fragment)
            else:
                fragment = b""
            self.take.write(fragment + b"\0" * (length - len(fragment)))
            self.count += length

    # 先把完整 WAV 原子更名进入 LittleFS 队列；没有连接也能在板端完成保存。
    def save(self):
        if not self.take:
            return
        take, source = self.take, self.source
        self.take = self.source = None
        source.close()
        rid = hexlify(os.urandom(16)).decode()
        rid = rid[:8]+"-"+rid[8:12]+"-4"+rid[13:16]+"-8"+rid[17:20]+"-"+rid[20:]
        header = pack("<4sI4s4sIHHIIHH4sI", b"RIFF", self.count+36, b"WAVE", b"fmt ", 16, 1, 1,
                      8000, 16000, 2, 16, b"data", self.count)
        with take:
            take.seek(0)
            take.write(header)
        os.rename("/outbox/partial", "/outbox/" + rid + ".wav")
        return rid

    def pending(self):
        return sorted(name[:-4] for name in os.listdir("/outbox")
                      if len(name) == 40 and name.endswith(".wav"))

    def send(self, rid):
        print("ECHO/1 AUDIO BEGIN " + rid)
        with open("/outbox/" + rid + ".wav", "rb") as clip:
            while True:
                chunk = clip.read(384)
                if not chunk:
                    break
                print("ECHO/1 PCM " + b2a_base64(chunk).decode().strip())
        print("ECHO/1 AUDIO END " + rid)

    def ack(self, rid):
        if rid in self.pending():
            os.remove("/outbox/" + rid + ".wav")


mic = SimulatedMic()
try:
    os.mkdir("/outbox")
except OSError:
    pass
try:
    os.stat("/mic.wav")
    board_audio = True
except OSError:
    board_audio = False
# 上次中途断电的半文件没有进入持久队列，可安全清理以释放空间。
try:
    os.remove("/outbox/partial")
except OSError:
    pass
commands = poll()
commands.register(sys.stdin, POLLIN)
incoming = ""
last_send = ticks_add(ticks_ms(), -8000)
queue_cursor = 0


print("ECHO/1 READY")
while True:
    now = ticks_ms()
    # PING 只表明固件还活着；不是录音事件，也不携带语音。
    if ticks_diff(now, heartbeat) >= 1800:
        print("ECHO/1 PING")
        heartbeat = now
    event = None
    if recording:
        try:
            mic.sample_until(ticks_diff(now, started))
        except OSError:
            recording = False
            event = "STOP"
            print("ECHO/1 STORAGE ERROR")
    raw = button.value()
    if raw != button_raw:
        button_raw = raw
        button_changed = now
    # 低电平表示按下，连续稳定后才产生边沿，防止一次操作被抖动重复触发。
    if raw != button_stable and ticks_diff(now, button_changed) >= 25:
        button_stable = raw
        # Push-to-talk: press and hold to record; release to submit once.
        if raw == 0 and not recording:
            # 真麦模式只发按键；板载录音需至少有可保存的空间。
            if not board_audio or len(mic.pending()) < 4 and mic.start():
                recording = True
                started = now
                event = "START"
            else:
                print("ECHO/1 STORAGE ERROR")
        elif raw == 1 and recording:
            recording = False
            event = "STOP"
    if recording and (ticks_diff(now, started) >= MAX_RECORD_MS or
                      mic.take and mic.count >= mic.capacity):
        recording = False
        event = "STOP"
    if event:
        led.value(recording)
        print("ECHO/1 " + event)
        # STOP 先通知桥接切换状态，再发送这一段采样的数据。
    if event == "STOP":
        try:
            mic.save()
            last_send = ticks_add(now, -8000)
        except OSError:
            print("ECHO/1 STORAGE ERROR")
    # 消费有限长度的 ACK；严格匹配持久队列中已有的 ID 后才删除。
    for _ in range(128):
        if not commands.poll(0):
            break
        ch = sys.stdin.read(1)
        if ch in ("\n", "\r"):
            if incoming.startswith("ECHO/1 ACK "):
                mic.ack(incoming[11:])
            incoming = ""
        elif ch and len(incoming) < 64:
            incoming += ch
    if not recording and ticks_diff(now, last_send) >= 8000:
        last_send = now
        pending = mic.pending()
        if pending:
            mic.send(pending[queue_cursor % len(pending)])
            queue_cursor += 1
    sleep_ms(2)
