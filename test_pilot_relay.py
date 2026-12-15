import os
from uuid import uuid4
import pytest
from fastapi.testclient import TestClient

pytestmark = pytest.mark.skipif(os.getenv("ECHO_PILOT") != "1", reason="试点回归")

def test_relay_upload_is_account_scoped_and_deleted_audio_cannot_reappear(tmp_path, monkeypatch):
    monkeypatch.setattr("audio_duration.validate", lambda _: None)  # 传输 / 权限测试使用非媒体占位样本。
    import app as project
    monkeypatch.setenv("ECHO_DATA", str(tmp_path/"relay"))
    admin_key = "synthetic-admin-relay-test-passphrase"
    monkeypatch.setenv("ECHO_ADMIN_TOKEN", admin_key)
    origin={"Origin":"https://testserver"}
    upload={**origin,"X-Echo-Upload":"1","Content-Type":"audio/wav"}
    with TestClient(project.app,base_url="https://testserver") as admin:
        a,b,anon=(TestClient(project.app,base_url="https://testserver") for _ in range(3))
        for c in (a,b):
            iv=admin.post("/api/admin/pilot-invite",headers={**origin,"Authorization":"Bearer "+admin_key},json={"label":"Synthetic"})
            assert c.post("/api/pilot/redeem",headers=origin,json={"code":iv.json()["code"],"display_name":"Test"}).is_success
        rec="/api/recordings/"+str(uuid4())
        url=rec+"?captured=2026-12-15T04:00:00Z&source=simulator_relay"
        assert anon.put(url,headers=upload,content=b"audio").status_code==401
        assert a.put(url,headers=upload,content=b"audio").is_success
        assert a.put(url,headers=upload,content=b"audio").is_success
        rows=a.get("/api/voice-notes",headers=upload).json()
        assert len(rows)==1 and not rows[0]["from_device"] and rows[0]["source"]=="simulator_relay"
        assert b.get(rec+"/audio",headers=upload).status_code==404
        assert b.delete(rec+"?source=simulator_relay",headers=upload).status_code==404
        assert a.delete(rec+"?source=simulator_relay",headers=upload).status_code==204
        assert a.delete(rec+"?source=simulator_relay",headers=upload).status_code==204
        assert a.put(url,headers=upload,content=b"audio").status_code==410
