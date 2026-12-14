from machine import Pin
from time import ticks_ms, ticks_diff, sleep_ms

button = Pin(27, Pin.IN, Pin.PULL_UP)
led = Pin(26, Pin.OUT, value=0)
raw = stable = 1
changed = started = ticks_ms()
recording = False
print("ECHO/1 READY")
while True:
    now = ticks_ms()
    level = button.value()
    if level != raw:
        raw, changed = level, now
    event = None
    if raw != stable and ticks_diff(now, changed) >= 40:
        stable = raw
        if not stable:
            recording = not recording
            started = now
            event = "START" if recording else "STOP"
    if recording and ticks_diff(now, started) >= 25000:
        recording = False
        event = "STOP"
    if event:
        led.value(recording)
        print("ECHO/1 " + event)
    sleep_ms(2)
