from uuid import uuid4

from fastapi.testclient import TestClient

from app import app

HEAD = {"X-Echo-Upload": "1"}
AUDIO = {**HEAD, "Content-Type": "audio/webm"}


def test_recording_sync_retry_and_fresh_browser(tmp_path, monkeypatch):
    monkeypatch.setattr("audio_duration.validate", lambda _: None)  # 传输 / 权限测试使用非媒体占位样本。
    monkeypatch.setenv("ECHO_DATA", str(tmp_path))
    path = f"/api/recordings/{uuid4()}"
    upload = path + "?captured=2026-12-14T14%3A58%3A00Z"
    with TestClient(app) as source:
        assert source.put(upload, content=b"sound").status_code == 403
        assert source.put(upload, headers={**AUDIO,"Sec-Fetch-Site":"cross-site"}, content=b"sound").status_code == 403
        assert source.put(upload, headers={**HEAD,"Content-Type":"text/html"}, content=b"x").status_code == 415
        assert source.put(upload, headers=AUDIO, content=b"").status_code == 422
        assert source.put(upload, headers=AUDIO, content=b"sound").status_code == 200
        assert source.put(upload, headers=AUDIO, content=b"sound").status_code == 200
        assert source.put(upload, headers=AUDIO, content=b"other").status_code == 409
        assert source.put(path+"/transcript", headers=HEAD, json={"text":"核对样机"}).is_success
        assert source.put(path+"/transcript", headers=HEAD, json={"text":"冲突文本"}).status_code == 409
        fresh = TestClient(app)
        items = fresh.get("/api/recordings", headers=HEAD).json()
        assert len(items) == 1 and items[0]["transcript"] == "核对样机"
        assert fresh.get(path+"/audio", headers=HEAD).content == b"sound"
        assert fresh.get(path+"/audio").status_code == 403
        assert fresh.get("/api/agent/quota").json()["remaining"] == 10
        assert fresh.delete(path, headers=HEAD).status_code == 204
        assert fresh.get(path+"/audio", headers=HEAD).status_code == 404


def test_bridge_token_and_stale_status(monkeypatch):
    monkeypatch.setattr("audio_duration.validate", lambda _: None)  # 传输 / 权限测试使用非媒体占位样本。
    import recordings
    from fastapi import FastAPI
    monkeypatch.setenv("ECHO_BRIDGE_TOKEN", "only-local-test")
    now = [20.0]
    monkeypatch.setattr(recordings, "monotonic", lambda: now[0])
    app = FastAPI()
    app.include_router(recordings.routes(None))
    client = TestClient(app)
    path = "/api/device/status"
    assert client.get(path).json() == {"enabled": True, "state": "disconnected", "connection":"disconnected", "revision":0}
    assert client.post(path, json={"state":"recording"}).status_code == 403
    headers = {"X-Echo-Bridge":"only-local-test"}
    for state in ("ready","waiting","recording","saving","transcribing","summarizing","saved"):
        assert client.post(path, json={"state":state}, headers=headers).is_success
        assert client.get(path).json()["state"] == state
    now[0] += 9
    assert client.get(path).json()["state"] == "disconnected"
    assert client.get(path).json()["connection"] == "stale"
    assert client.post(path,json={"state":"transcribing","link":"stale"},headers=headers).is_success
    assert client.get(path).json()["state"] == "transcribing"
    assert client.get(path).json()["connection"] == "stale"
    now[0] += 481
    assert client.get(path).json()["state"] == "disconnected"
    assert client.get("/api/device/events",headers={"Sec-Fetch-Site":"cross-site"}).status_code == 403


def test_voice_note_links_original_transcript_and_summary_once(monkeypatch, tmp_path):
    from app import connect
    from psycopg.types.json import Jsonb
    monkeypatch.setenv("ECHO_DATA", str(tmp_path))
    recording, todo, note, another = (uuid4() for _ in range(4))
    with TestClient(app) as client:
        with connect() as db:
            db.execute("INSERT INTO recordings(id,mime,audio,captured,transcript) VALUES(%s,'audio/wav',%s,now(),%s)",
                       (recording, b'example', '今天产品评审通过'))
            for uid, tool, body in [(todo, 'create_todo', '核对样机'), (note, 'note', '产品评审摘要'), (another, 'note', '另附便签')]:
                db.execute("INSERT INTO entries(id,tool,body,original) VALUES(%s,%s,%s,%s)", (uid,tool,body,body))
            result = {"ids":[str(todo),str(note),str(another)], "summary":"评审通过，核对样机"}
            db.execute("INSERT INTO agent_runs(id,digest,run_day,state,token,lease,result) VALUES(%s,'test',current_date,'done',%s,now(),%s)",
                       (recording, uuid4(), Jsonb(result)))
        entries = {i["id"]: i for i in client.get("/api/state").json()["entries"]}
        assert entries[str(note)]["voice"] == {"id":str(recording), "transcript":"今天产品评审通过", "summary":"评审通过，核对样机"}
        assert all("voice" not in entries[str(i)] for i in (todo,another))
        assert client.get(f"/api/recordings/{recording}/audio",headers=HEAD).content == b"example"
        assert client.delete(f"/api/recordings/{recording}",headers=HEAD).status_code == 204
        assert all("voice" not in i for i in client.get("/api/state").json()["entries"])


def test_release_creates_single_voice_note_before_audio(monkeypatch, tmp_path):
    monkeypatch.setattr("audio_duration.validate", lambda _: None)  # 传输 / 权限测试使用非媒体占位样本。
    from app import connect, lifespan
    import recordings
    from contextlib import asynccontextmanager
    from fastapi import FastAPI
    from psycopg.types.json import Jsonb
    monkeypatch.setenv("ECHO_DATA", str(tmp_path))
    monkeypatch.setenv("ECHO_BRIDGE_TOKEN", "isolated-test")
    rec, other = uuid4(), uuid4()
    captured = "2026-12-14T16:28:00Z"
    auth = {"X-Echo-Bridge": "isolated-test"}
    event = {"recording_id": str(rec), "captured": captured}
    @asynccontextmanager
    async def test_lifespan(_):
        async with lifespan(app):
            yield
    lab = FastAPI(lifespan=test_lifespan)
    lab.include_router(recordings.routes(connect))
    with TestClient(lab) as client:
        endpoint = "/api/device/status"
        assert client.get("/api/voice-notes").status_code == 403
        assert client.post(endpoint, headers=auth, json={"state": "recording"}).is_success
        assert client.get("/api/voice-notes", headers=HEAD).json() == []
        for _ in range(2):
            assert client.post(endpoint, headers=auth, json={"state": "saving", **event}).is_success
        assert client.get(endpoint).json()["recording_id"] == str(rec)
        pending = client.get("/api/voice-notes", headers=HEAD).json()
        assert len(pending) == 1 and pending[0]["id"] == str(rec)
        assert pending[0]["stage"] == "saving" and not pending[0]["audio_available"]
        path = f"/api/recordings/{rec}"
        assert client.put(path, params={"captured":captured}, headers=AUDIO, content=b"sound").is_success
        assert client.post(endpoint, headers=auth, json={"state": "transcribing", **event}).is_success
        assert client.put(path+"/transcript", headers=HEAD, json={"text":"评审通过"}).is_success
        assert client.post(endpoint, headers=auth, json={"state": "summarizing", **event}).is_success
        with connect() as db:
            result = {"ids":[str(other)], "summary":"会议评审通过", "todos":["核对样机"]}
            db.execute("INSERT INTO entries(id,tool,body,original) VALUES(%s,'note','会议评审通过','评审通过')",(other,))
            db.execute("INSERT INTO agent_runs(id,digest,run_day,state,token,lease,result) VALUES(%s,'test',current_date,'done',%s,now(),%s)",
                       (rec, uuid4(), Jsonb(result)))
        assert client.post(endpoint, headers=auth, json={"state": "saved", **event}).is_success
        [note]=client.get("/api/voice-notes", headers=HEAD).json()
        assert note["id"]==str(rec) and note["note_id"]==str(other) and note["audio_available"]
        assert note["summary"]=="会议评审通过" and note["todos"]==["核对样机"] and note["stage"]=="saved"
        assert client.delete(path,headers=HEAD).status_code == 204
        assert client.get("/api/voice-notes", headers=HEAD).json() == []
