import base64
import io
import wave

import httpx
from fastapi.testclient import TestClient
from fastapi import FastAPI
import cloud


def audio_sample():
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        w.writeframes(b"\x05\x00" * 8000)
    return buf.getvalue()


def make_client():
    app = FastAPI()
    app.include_router(cloud.router)
    return TestClient(app)


def test_cloud_asr_transcribes_valid_wav_via_provider(monkeypatch):
    monkeypatch.setenv("ECHO_ASR", "cloud")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "synthetic")
    seen = []
    def provider(url, **kwargs):
        seen.append(url)
        data_url = kwargs["json"]["messages"][0]["content"][0]["input_audio"]["data"]
        assert data_url.startswith("data:audio/wav;base64,")
        with wave.open(io.BytesIO(base64.b64decode(data_url.split(",", 1)[1])), "rb") as src:
            assert src.getframerate() == 16000
            assert src.getnframes() == 16000
        assert kwargs["follow_redirects"] is False
        return httpx.Response(200, json={"choices":[{"message":{"content":"星期五确认足贴库存。"}}]},
                              request=httpx.Request("POST", url))
    monkeypatch.setattr(cloud.httpx, "post", provider)
    client = make_client()
    result = client.post("/api/audio", content=audio_sample(), headers={"X-Echo-Upload":"1"})
    assert result.json() == {"transcript":"星期五确认足贴库存。"}
    assert seen == [cloud.CLOUD_ASR_URL]


def test_cloud_failure_preserves_retriable_result_and_local_mode_is_opt_out(monkeypatch):
    monkeypatch.setenv("ECHO_ASR", "cloud")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "synthetic")
    def provider(*args, **kwargs):
        raise httpx.ReadTimeout("private provider error")
    monkeypatch.setattr(cloud.httpx, "post", provider)
    monkeypatch.setattr(cloud, "transcribe", lambda _: {"transcript":"本机转写"})
    client = make_client()
    headers={"X-Echo-Upload":"1"}
    result = client.post("/api/audio", content=audio_sample(), headers=headers)
    assert result.status_code == 503
    assert "private" not in result.text
    assert client.post("/api/audio", content=audio_sample()).status_code == 403
    monkeypatch.delenv("ECHO_ASR")
    assert client.post("/api/audio", content=audio_sample(), headers=headers).json() == {"transcript":"本机转写"}


def test_cloud_asr_burst_is_scoped_not_daily(monkeypatch):
    monkeypatch.setattr(cloud, "cloud_asr_window", {})
    monkeypatch.setattr(cloud, "transcribe_cloud", lambda _: {"transcript":"fixture"})
    clock = iter([100,100,100,100,100,100,100,101,161])
    monkeypatch.setattr(cloud, "monotonic", lambda: next(clock))
    for _ in range(6):
        assert cloud.run_cloud_asr(b"sample", "scope-a")["transcript"] == "fixture"
    import pytest
    with pytest.raises(cloud.HTTPException) as failure:
        cloud.run_cloud_asr(b"sample", "scope-a")
    assert failure.value.status_code == 429
    assert cloud.run_cloud_asr(b"sample", "scope-b")["transcript"] == "fixture"
    assert cloud.run_cloud_asr(b"sample", "scope-a")["transcript"] == "fixture"
