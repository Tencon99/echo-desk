"""验证实际音频长度与用户提供的时间字段无关。"""
import io
import os
import shutil
from uuid import uuid4
import wave

import pytest
from fastapi.testclient import TestClient

pytestmark = pytest.mark.skipif(
    not shutil.which("ffmpeg") or os.getenv("ECHO_PILOT")=="1",
    reason="需 FFmpeg 与隔离单用户后端")


def wav(samples):
    stream=io.BytesIO()
    with wave.open(stream,"wb") as f:
        f.setparams((1,2,16000,0,"NONE","not compressed"))
        f.writeframes(b"\x05\x00"*samples)
    return stream.getvalue()


def test_upload_and_direct_asr_enforce_decoded_duration_without_pruning_old(tmp_path,monkeypatch):
    import app as project
    import audio_duration
    from datetime import datetime, timezone
    monkeypatch.setenv("ECHO_DATA",str(tmp_path))
    monkeypatch.setenv("ECHO_ASR","local")
    seen = []
    def asr(content):
        seen.append(len(content))
        return {"transcript":"测试已通过"}
    monkeypatch.setattr("cloud.transcribe",asr)
    headers={"X-Echo-Upload":"1","Content-Type":"audio/wav","X-Echo-Duration":"1"}
    limit = 120 * 16000
    max_audio=wav(limit)
    oversized=wav(limit+3201)
    with TestClient(project.app) as cli:
        path=f"/api/recordings/{uuid4()}"
        kwargs={"headers":headers,"params":{"captured":"2026-12-15T04:00:00Z","duration":"0.01"}}
        assert cli.put(path,content=max_audio,**kwargs).is_success
        assert cli.get(path+"/audio",headers=headers).content==max_audio
        denied=cli.put(f"/api/recordings/{uuid4()}",content=oversized,**kwargs)
        assert denied.status_code==413 and denied.json()["detail"]==audio_duration.LIMIT_DETAIL
        assert cli.post("/api/audio",headers=headers,content=oversized).status_code==413
        assert cli.post("/api/audio",headers=headers,content=b"not audio").status_code==422
        assert seen==[]
        assert cli.post("/api/audio",headers=headers,content=max_audio).json()=={"transcript":"测试已通过"}
        assert len(seen)==1
        # 已存在的超长历史录音仍可读取，上传检查不追溯历史。
        historic=uuid4()
        with project.connect_public() as db:
            db.execute("INSERT INTO recordings(id,mime,audio,captured) VALUES (%s,%s,%s,%s)",
                (historic,"audio/wav",oversized,datetime.now(timezone.utc)))
        assert cli.get(f"/api/recordings/{historic}/audio",headers=headers).content==oversized
