"""Device auth/account isolation through the actual pilot ASGI app; no live device/audio."""
import asyncio
import json
import os
from uuid import UUID, uuid4, uuid5
from psycopg.types.json import Jsonb

import pytest
from fastapi.testclient import TestClient

pytestmark = pytest.mark.skipif(os.getenv("ECHO_PILOT") != "1", reason="独立试点设备测试")
ORIGIN = {"Origin": "https://testserver"}
UPLOAD = {"X-Echo-Upload": "1"}
MANAGER_PASS = "isolated-device-admin-test-credential"


async def first_device_event(app, client):
    frames = bytearray()
    received = asyncio.Event()
    request = client.build_request("GET", "/api/device/events")
    scope = {
        "type":"http", "asgi":{"version":"3.0","spec_version":"2.3"},
        "method":"GET","http_version":"1.1","scheme":"https",
        "server":("testserver",443),"client":("testclient",50000),
        "path":"/api/device/events","raw_path":b"/api/device/events",
        "query_string":b"", "headers":[(k.lower(),v) for k,v in request.headers.raw],
    }

    async def send(msg):
        if msg["type"] == "http.response.start":
            assert msg["status"] == 200
        if msg["type"] == "http.response.body" and msg.get("body"):
            frames.extend(msg["body"])
            received.set()

    async def receive():
        await received.wait()
        return {"type": "http.disconnect"}

    await asyncio.wait_for(app(scope,receive,send),2)
    return json.loads(bytes(frames).split(b"\n",1)[0].removeprefix(b"data: "))


def test_device_binding_and_cross_account_routing(tmp_path,monkeypatch):
    monkeypatch.setattr("audio_duration.validate", lambda _: None)  # 传输 / 权限测试使用非媒体占位样本。
    import app as project
    from pilot_auth import digest
    monkeypatch.setenv("ECHO_DATA",str(tmp_path/"isolated-devices"))
    monkeypatch.setenv("ECHO_ADMIN_TOKEN",MANAGER_PASS)
    monkeypatch.setenv("ECHO_BRIDGE_TOKEN","not-a-valid-pilot-credential")
    monkeypatch.delenv("ECHO_PILOT_LOCAL_HTTP",raising=False)
    with TestClient(project.app,base_url="https://testserver") as admin:
        a,b,anon=(TestClient(project.app,base_url="https://testserver") for _ in range(3))
        for user,name in ((a,"甲"),(b,"乙")):
            invite=admin.post("/api/admin/pilot-invite",headers={**ORIGIN,"Authorization":"Bearer "+MANAGER_PASS},json={"label":name})
            assert invite.status_code==200,invite.text
            assert user.post("/api/pilot/redeem",headers=ORIGIN,json={"code":invite.json()["code"],"display_name":name}).is_success
        endpoint="/api/pilot/device-token"
        assert anon.post(endpoint,headers=ORIGIN,json={}).status_code==401
        assert a.post(endpoint,json={}).status_code==403
        assert a.post(endpoint,headers={"Origin":"https://elsewhere.example"},json={}).status_code==403
        issue=a.post(endpoint,headers=ORIGIN,json={"capture":"mac"})
        assert issue.status_code==201,issue.text
        assert "no-store" in issue.headers["Cache-Control"]
        issued=issue.json()
        token=issued["token"]
        header={"X-Echo-Device-Key":token}
        assert token.startswith("edk_")
        with project.connect_public() as db:
            rows=db.execute("SELECT token_hash FROM public.pilot_device_bindings").fetchall()
        assert rows==[{"token_hash":digest(token)}]
        assert a.post(endpoint,headers=ORIGIN,json={}).status_code==409
        assert anon.post(endpoint,headers={**ORIGIN,**header},json={"rotate":True}).status_code==403

        status="/api/device/status"
        assert a.post(status,headers=ORIGIN,json={"state":"recording"}).status_code in (401,403)
        assert not anon.post(status,headers={"X-Echo-Bridge":"not-a-valid-pilot-credential"},json={"state":"recording"}).is_success
        assert not anon.get("/api/state",headers=header).is_success
        assert not anon.get("/api/device/events",headers=header).is_success
        assert not anon.post(status,headers={**header,"Origin":"https://elsewhere.example"},json={"state":"recording"}).is_success
        plain=TestClient(project.app,base_url="http://testserver")
        assert not plain.post(status,headers=header,json={"state":"recording"}).is_success
        recording=str(uuid4())
        evt={"state":"saving","recording_id":recording,"captured":"2026-12-15T04:00:00Z"}
        report=anon.post(status,headers=header,json=evt)
        assert report.is_success,report.text
        sa,sb=a.get(status).json(),b.get(status).json()
        assert sa["recording_id"]==recording and sa["capture"]=="mac" and sa["state"]=="saving"
        assert sb["state"]=="disconnected" and sb.get("recording_id") is None
        assert a.get("/api/voice-notes",headers=UPLOAD).json()[0]["id"]==recording
        assert b.get("/api/voice-notes",headers=UPLOAD).json()==[]
        assert admin.portal.call(first_device_event,project.app,a)["recording_id"]==recording
        assert admin.portal.call(first_device_event,project.app,b).get("recording_id") is None

        path=f"/api/recordings/{recording}"
        upload=anon.put(path+"?captured=2026-12-15T04:00:00Z",headers={**UPLOAD,**header,"Content-Type":"audio/wav"},content=b"isolated-fake")
        assert upload.is_success,upload.text
        assert a.get(path+"/audio",headers=UPLOAD).content==b"isolated-fake"
        assert b.get(path+"/audio",headers=UPLOAD).status_code==404
        assert not anon.get(path+"/audio",headers={**UPLOAD,**header}).is_success
        assert not anon.delete(path,headers={**UPLOAD,**header}).is_success
        software=str(uuid4())
        assert a.put(f"/api/recordings/{software}?captured=2026-12-15T04:01:00Z",
                     headers={**UPLOAD,**ORIGIN,"Content-Type":"audio/wav"},content=b"software").is_success
        items={row["id"]:row for row in a.get("/api/voice-notes",headers=UPLOAD).json()}
        assert items[recording]["audio_available"] and items[recording]["from_device"]
        assert items[software]["audio_available"] and not items[software]["from_device"]


        new=a.post(endpoint,headers=ORIGIN,json={"rotate":True,"capture":"board"})
        assert new.status_code==201 and new.json()["device_id"]!=issued["device_id"]
        assert not anon.post(status,headers=header,json={"state":"recording"}).is_success
        new_header={"X-Echo-Device-Key":new.json()["token"]}
        assert anon.post(status,headers=new_header,json={"state":"ready"}).is_success
        assert a.get(status).json()["capture"]=="board"
        assert b.get(status).json().get("capture") is None

        # Same UUID from a separately bound bridge lands in that account alone.
        other=b.post(endpoint,headers=ORIGIN,json={"capture":"hardware"})
        assert other.status_code==201,other.text
        bh={"X-Echo-Device-Key":other.json()["token"]}
        assert anon.post(status,headers=bh,json=evt).is_success
        alt=anon.put(path+"?captured=2026-12-15T04:00:00Z",headers={**UPLOAD,**bh,"Content-Type":"audio/wav"},content=b"separate")
        assert alt.is_success,alt.text
        assert a.get(path+"/audio",headers=UPLOAD).content==b"isolated-fake"
        assert b.get(path+"/audio",headers=UPLOAD).content==b"separate"

        # 设备令牌只整理已上传、已转写的设备录音，不可接触已有笔记或软件录音。
        model_calls = []
        def mock_model(messages, *, device_only):
            assert device_only
            model_calls.append(messages[0]["content"])
            if len(model_calls) == 1:
                calls = [
                    {"id":"denied","type":"function","function":{"name":"search_notes","arguments":'{"query":"隔离样本"}'}},
                    {"id":"created","type":"function","function":{"name":"create_todo","arguments":'{"title":"核对样机"}'}},
                ]
                return {"content":None,"tool_calls":calls}
            assert json.loads(next(item["content"] for item in messages if item.get("tool_call_id") == "denied"))["queued"] is False
            return {"content":"已整理录音，并创建待办。"}
        monkeypatch.setattr("agent_runner.request_model", mock_model)
        runner="/api/agent/execute"
        assert anon.post(runner,headers=bh,json={"id":recording,"mode":"ask","consent":True,"text":"隔离样本"}).status_code==403
        assert anon.post(runner,headers=bh,json={"id":str(uuid4()),"text":"隔离样本"}).status_code==403
        assert anon.post(runner,headers=bh,json={"id":recording,"text":"尚未转写"}).status_code==403
        assert anon.post(status,headers=new_header,json={**evt,"recording_id":software}).status_code==409
        assert anon.put(f"/api/recordings/{software}/transcript",headers={**UPLOAD,**new_header},json={"text":"隔离样本"}).status_code==403
        assert anon.post(status,headers=bh,json={**evt,"state":"transcribing"}).is_success
        def transcribe_fixture(content):
            assert content == b"separate"
            return {"transcript":"录音文字：核对样机。"}
        monkeypatch.setattr("cloud.transcribe", transcribe_fixture)
        asr=anon.post("/api/audio",headers={**UPLOAD,**bh,"Content-Type":"audio/wav"},content=b"separate")
        assert asr.status_code==200,asr.text
        assert anon.put(path+"/transcript",headers={**UPLOAD,**bh},json={"text":asr.json()["transcript"]}).is_success
        assert anon.post(status,headers=bh,json={**evt,"state":"summarizing"}).is_success
        assert anon.post(runner,headers=bh,json={"id":recording,"text":"与转写不一致"}).status_code==403
        assert not model_calls
        valid={"id":recording,"text":"录音文字：核对样机。"}
        for _ in range(2):
            receipt=anon.post(runner,headers=bh,json=valid)
            assert receipt.status_code==200,receipt.text
            assert receipt.json()=={"id":recording,"remaining":9}
        assert len(model_calls)==2
        assert b.get("/api/voice-notes",headers=UPLOAD).json()[0]["summary"]
        assert len([entry for entry in b.get("/api/state").json()["entries"] if entry["tool"]=="create_todo"])==1

        assert a.get(status).json()["state"]=="ready"
        assert b.get(status).json()["state"]=="summarizing"
        assert admin.portal.call(first_device_event,project.app,b)["capture"]=="hardware"

        opts={**ORIGIN,**UPLOAD}
        device_path=path+"?source=device"
        assert a.delete(f"/api/recordings/{software}?source=device",headers=opts).status_code==404
        assert a.delete(device_path,headers=UPLOAD).status_code==403
        assert b.delete(device_path,headers=opts).status_code==409
        assert anon.post(status,headers=bh,json={**evt,"state":"saved"}).is_success
        assert anon.post(status,headers=new_header,json={**evt,"state":"saved"}).is_success
        account_id=a.get("/api/pilot/me").json()["id"]
        with project.connect_public() as db:
            schema=db.execute("SELECT schema_name FROM pilot_accounts WHERE id=%s",(account_id,)).fetchone()["schema_name"]
        rec_id=UUID(recording)
        note_id,todo_id=(uuid5(rec_id,f"agent-result:{i}") for i in range(2))
        with project.scoped_connection(schema) as db:
            db.execute("INSERT INTO entries(id,tool,body,original) VALUES(%s,'note','验收便签','录音原文'),(%s,'create_todo','保留待办','录音原文')",(note_id,todo_id))
            db.execute("""INSERT INTO agent_runs(id,digest,state,run_day,result,token,lease)
                        VALUES(%s,'proof','done',current_date,%s,%s,now())""",
                       (rec_id,Jsonb({"ids":[str(note_id),str(todo_id)],"summary":"验收便签"}),uuid4()))
            from agent_runner import left
            quota=left(db)
        assert a.delete(device_path,headers=opts).status_code==204
        assert a.get(path+"/audio",headers=UPLOAD).status_code==404
        assert a.get(f"/api/recordings/{software}/audio",headers=UPLOAD).content==b"software"
        assert a.delete(device_path,headers=opts).status_code==204
        assert b.get(path+"/audio",headers=UPLOAD).content==b"separate"
        assert anon.post(status,headers=new_header,json={"state":"ready"}).is_success
        assert anon.post(status,headers=new_header,json={**evt,"state":"saved"}).json()["discarded"] is True
        assert anon.put(path+"?captured=2026-12-15T04:00:00Z",headers={**UPLOAD,**new_header,"Content-Type":"audio/wav"},content=b"retry").status_code==410
        with project.scoped_connection(schema) as db:
            assert db.execute("SELECT id FROM entries ORDER BY id").fetchall()==[{"id":todo_id}]
            assert left(db)==quota
