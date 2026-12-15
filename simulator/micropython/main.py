from machine import Pin
from binascii import b2a_base64
from struct import pack, unpack
from time import ticks_ms, ticks_diff, ticks_add, sleep_ms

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
            self.take = open("/take.pcm", "wb")
        except (OSError, ValueError):
            if self.source:
                self.source.close()
            self.source = self.take = None

    # 输入本次按住的毫秒数；每毫秒应有 16 字节 PCM，源样本耗尽后补静音。
    def sample_until(self, elapsed_ms):
        if not self.take:
            return
        target = min(elapsed_ms * 16, 26 * 16000)
        while self.count + 2 <= target:
            length = min((target - self.count) & ~1, 384)
            if self.left:
                fragment = self.source.read(min(length, self.left))
                self.left -= len(fragment)
            else:
                fragment = b""
            self.take.write(fragment + b"\0" * (length - len(fragment)))
            self.count += length

    # 松手后封装 WAV，分片通过串口输出；BEGIN/END 标定一条录音的边界。
    def send(self):
        if not self.take:
            return
        self.take.close()
        self.source.close()
        self.take = self.source = None
        header = pack("<4sI4s4sIHHIIHH4sI", b"RIFF", self.count+36, b"WAVE", b"fmt ", 16, 1, 1,
                      8000, 16000, 2, 16, b"data", self.count)
        print("ECHO/1 AUDIO BEGIN")
        print("ECHO/1 PCM " + b2a_base64(header).decode().strip())
        with open("/take.pcm", "rb") as clip:
            while True:
                chunk = clip.read(384)
                if not chunk:
                    break
                print("ECHO/1 PCM " + b2a_base64(chunk).decode().strip())
        print("ECHO/1 AUDIO END")


mic = SimulatedMic()


print("ECHO/1 READY")
while True:
    now = ticks_ms()
    # PING 只表明固件还活着；不是录音事件，也不携带语音。
    if ticks_diff(now, heartbeat) >= 1800:
        print("ECHO/1 PING")
        heartbeat = now
    event = None
    if recording:
        mic.sample_until(ticks_diff(now, started))
    raw = button.value()
    if raw != button_raw:
        button_raw = raw
        button_changed = now
    # 低电平表示按下，连续稳定后才产生边沿，防止一次操作被抖动重复触发。
    if raw != button_stable and ticks_diff(now, button_changed) >= 25:
        button_stable = raw
        # Push-to-talk: press and hold to record; release to submit once.
        if raw == 0 and not recording:
            recording = True
            started = now
            mic.start()
            event = "START"
        elif raw == 1 and recording:
            recording = False
            event = "STOP"
    if recording and ticks_diff(now, started) >= 25000:
        recording = False
        event = "STOP"
    if event:
        led.value(recording)
        print("ECHO/1 " + event)
        # STOP 先通知桥接切换状态，再发送这一段采样的数据。
    if event == "STOP":
            mic.send()
    sleep_ms(2)
