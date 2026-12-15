from pathlib import Path
import pytest
import contextlib
import io
import sys
import types


@pytest.mark.parametrize("long_hold", [False, True])
def test_hold_release_and_bounce(monkeypatch, tmp_path, long_hold):
    now = 0
    class TestDone(Exception):
        pass
    # Each complete press-release gesture should start and then stop once.
    edges = {10:0, 12:1, 14:0, 160:1, 162:0, 164:1,
             430:0, 432:1, 434:0, 510:1, 512:0, 514:1}
    if long_hold:
        edges={10:0, 131000:1}
    limit=131050 if long_hold else 600
    class Pin:
        IN, OUT, PULL_UP = range(3)
        def __init__(self, *args, **kwargs):
            self.states = []
        def value(self, active=None):
            if active is not None:
                self.states.append(active)
                return
            return next((v for at, v in reversed(tuple(edges.items())) if at <= now), 1)
    def sleep_ms(duration):
        nonlocal now
        now += duration
        if now > limit:
            raise TestDone
    def missing_file(_):
        raise FileNotFoundError
    fake_os = types.SimpleNamespace(
        stat=missing_file, remove=missing_file,
        mkdir=lambda name: (tmp_path / name.lstrip("/")).mkdir(),
        listdir=lambda name: [p.name for p in (tmp_path / name.lstrip("/")).iterdir()],
    )
    fake_poll = types.SimpleNamespace(register=lambda *_: None, poll=lambda *_: [])
    monkeypatch.setitem(sys.modules,"os",fake_os)
    monkeypatch.setitem(sys.modules,"select",types.SimpleNamespace(poll=lambda:fake_poll,POLLIN=1))
    monkeypatch.setitem(sys.modules,"machine",types.SimpleNamespace(Pin=Pin))
    monkeypatch.setitem(sys.modules,"time",types.SimpleNamespace(
        ticks_ms=lambda: now,ticks_diff=lambda a,b:a-b,ticks_add=lambda a,b:a+b,sleep_ms=sleep_ms))
    seen = []
    def signal(line):
        seen.append((now, line))
    output=io.StringIO()
    with contextlib.redirect_stdout(output):
        try:
            exec(Path("simulator/micropython/main.py").read_text(), {"print": signal, "open": lambda name, mode: open(tmp_path / name.lstrip("/"), mode)})
        except TestDone:
            pass
    non_heartbeat=[(t,event) for t,event in seen if event!="ECHO/1 PING"]
    if long_hold:
        assert non_heartbeat == [(0,"ECHO/1 READY"),(36,"ECHO/1 START"),(120036,"ECHO/1 STOP")]
    else:
        assert [event for _,event in non_heartbeat] == ["ECHO/1 READY","ECHO/1 START","ECHO/1 STOP","ECHO/1 START","ECHO/1 STOP"]
        assert [t for t,_ in non_heartbeat] == [0,40,190,460,540]


def test_board_samples_only_actual_recording_interval(tmp_path):
    import ast
    import base64
    import io
    import struct
    import wave
    import os
    from types import SimpleNamespace
    fixture = tmp_path / "mic.wav"
    with wave.open(str(fixture), "wb") as audio:
        audio.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        audio.writeframes(b"\x01\x02" * 8000 * 5)
    node = next(n for n in ast.parse(Path("simulator/micropython/main.py").read_text()).body
                if isinstance(n, ast.ClassDef) and n.name == "SimulatedMic")
    (tmp_path / "outbox").mkdir()
    confined = lambda name: tmp_path / name.lstrip("/")
    local_os = SimpleNamespace(urandom=os.urandom, rename=lambda a,b: os.rename(confined(a),confined(b)),
                               remove=lambda a: os.remove(confined(a)), listdir=lambda a: os.listdir(confined(a)),
                               statvfs=lambda _: (4096,0,0,0,500))
    ctx = {"MAX_RECORD_MS":120000, "PCM_BYTES_PER_MS":16, "FLASH_RESERVE":32768, "os": local_os, "hexlify": __import__("binascii").hexlify, "pack": struct.pack, "unpack": struct.unpack, "b2a_base64": __import__("binascii").b2a_base64,
           "open": lambda name, mode: open(tmp_path / name.lstrip("/"), mode)}
    exec(compile(ast.Module(body=[node], type_ignores=[]), "board", "exec"), ctx)
    for seconds in (2, 7, 120, 123):
        m = ctx["SimulatedMic"]()
        m.start()
        for t in range(0, seconds * 1000 + 1, 20):
            m.sample_until(t)
        rid = m.save()
        assert m.pending() == [rid]
        assert not (tmp_path / "outbox" / "partial").exists()
        restored = ctx["SimulatedMic"]()
        sink = io.StringIO()
        with contextlib.redirect_stdout(sink):
            restored.send(rid)
        restored.ack("unknown")
        assert restored.pending() == [rid]
        restored.ack(rid)
        assert restored.pending() == []
        lines = sink.getvalue().splitlines()
        assert lines[0] == "ECHO/1 AUDIO BEGIN " + rid and lines[-1] == "ECHO/1 AUDIO END " + rid
        assert max(map(len, lines)) <= 600
        with wave.open(io.BytesIO(b"".join(base64.b64decode(line[11:]) for line in lines[1:-1]))) as result:
            seconds = min(seconds, 120)
            assert result.getnframes() == seconds * 8000
            expected = b"\x01\x02" * (min(seconds, 5) * 8000) + b"\0" * (max(0, seconds - 5) * 16000)
            assert result.readframes(result.getnframes()) == expected


def test_wokwi_relay_preserves_full_pcm_frame(monkeypatch):
    import base64
    import runpy
    import pytest
    monkeypatch.setitem(sys.modules, "serial", types.SimpleNamespace())
    loader = runpy.run_path("simulator/micropython/load.py")
    payload = base64.b64encode(bytes(range(128)) * 3)
    uart = b"ECHO/1 PING\r\nECHO/1 START\nECHO/1 AUDIO BEGIN\nECHO/1 PCM " + payload + b"\r\nECHO/1 AUDIO END\n"
    class Port:
        def read(self, count):
            part = self.channel.read(count)
            if not part:
                raise EOFError
            return part
        channel = io.BytesIO(uart)
    log = io.StringIO()
    with contextlib.redirect_stdout(log), pytest.raises(EOFError):
        loader["follow"](Port(), autoboot=True)
    assert "ECHO/1 PCM " + payload.decode() in log.getvalue().splitlines()

def test_autoboot_releases_silent_serial_socket(monkeypatch):
    import runpy
    import pytest
    monkeypatch.setitem(sys.modules, "serial", types.SimpleNamespace())
    loader = runpy.run_path("simulator/micropython/load.py")
    now = [0.]
    clock = types.SimpleNamespace(monotonic=lambda: now[0])
    monkeypatch.setitem(loader["follow"].__globals__, "time", clock)
    class SilentPort:
        def __init__(self):
            self.channel = io.BytesIO(b"ECHO/1 PING\n")
        def read(self, count):
            data = self.channel.read(count)
            if not data:
                now[0] += .5
            return data
    with pytest.raises(SystemExit,match="仿真心跳中断"):
        loader["follow"](SilentPort(), autoboot=True)
    assert now[0] == 10.
