"""Run independently with ECHO_PILOT=1; no live accounts, providers, or port."""
import os
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

pytestmark = pytest.mark.skipif(os.getenv("ECHO_PILOT") != "1", reason="独立试点模式测试")


def test_account_and_quota_isolation_through_app(tmp_path, monkeypatch):
    monkeypatch.setattr("audio_duration.validate", lambda _: None)  # 传输 / 权限测试使用非媒体占位样本。
    import app as project
    monkeypatch.setenv("ECHO_DATA", str(tmp_path / "isolated"))
    monkeypatch.setenv("ECHO_ADMIN_TOKEN", "isolated-admin-authorization-for-test")
    origin = {"Origin": "https://testserver"}
    manager = {"Authorization": "Bearer isolated-admin-authorization-for-test", **origin}
    upload = {"X-Echo-Upload": "1", **origin}
    with TestClient(project.app, base_url="https://testserver") as admin:
        a = TestClient(project.app, base_url="https://testserver")
        b = TestClient(project.app, base_url="https://testserver")
        other_window = TestClient(project.app, base_url="https://testserver")
        assert a.get("/api/state").status_code == 401
        assert a.get("/api/admin/accounts").status_code == 401
        ua, ub = [
            client.post("/api/pilot/redeem", headers=origin, json={
                "display_name": name,
                "code": admin.post("/api/admin/pilot-invite",headers=manager,json={"label":name}).json()["code"],
            }).json()
            for client,name in [(a,"成员甲"),(b,"成员乙")]
        ]
        assert other_window.post("/api/pilot/login",headers=origin,json={"recovery_key":ua["recovery_key"]}).status_code == 200
        assert a.get("/api/agent/quota").json()["remaining"] == b.get("/api/agent/quota").json()["remaining"] == 10
        note, rec = str(uuid4()), str(uuid4())
        assert a.post("/api/run",headers=origin,json={"id":note,"text":"甲的独立便签","kind":"note"}).status_code == 200
        assert a.get("/api/agent/quota").json()["remaining"] == 10
        assert other_window.get("/api/state").json()["entries"][0]["id"] == note
        assert b.get("/api/state").json()["entries"] == []
        assert b.put(f"/api/notes/{note}",headers=origin,json={"pinned":True}).status_code == 404
        wav=b"RIFF"+(36).to_bytes(4,"little")+b"WAVEfmt "+(16).to_bytes(4,"little")+bytes(16)+b"data"+bytes(4)
        r=a.put(f"/api/recordings/{rec}?captured=2026-12-15T04:00:00Z",headers={**upload,"Content-Type":"audio/wav"},content=wav)
        assert r.status_code == 200,r.text
        assert a.get(f"/api/recordings/{rec}/audio",headers=upload).status_code == 200
        assert b.get(f"/api/recordings/{rec}/audio",headers=upload).status_code == 404
        assert b.get("/api/voice-notes",headers=upload).json()==[]
        assert a.post("/api/device/status",headers=origin,json={"state":"recording"}).status_code==403
        grant={"id":str(uuid4()),"action":"grant","amount":4,"reason":"双用户验收"}
        for _ in range(2):
            resp=admin.post("/api/admin/agent-quota",headers={**manager,"X-Echo-Account":ua["id"]},json=grant)
            assert resp.status_code==200,resp.text
        assert a.get("/api/agent/quota").json()["remaining"]==14
        assert other_window.get("/api/agent/quota").json()["remaining"]==14
        assert b.get("/api/agent/quota").json()["remaining"]==10
        assert admin.post("/api/admin/agent-quota",headers={**manager,"X-Echo-Account":ua["id"]},
                          json={"id":str(uuid4()),"action":"reset","reason":"双用户验收"}).status_code==200
        assert a.get("/api/agent/quota").json()["remaining"]==10
        assert a.post("/api/pilot/logout",headers=origin).status_code==200
        assert a.get("/api/state").status_code==401
        assert other_window.get("/api/state").status_code==200
