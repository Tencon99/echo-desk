"""真实 ASGI + PostgreSQL；独立子进程跑 Worker，模型和原音均为测试样本。"""
import os
import asyncio
import json
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

PILOT = os.getenv("ECHO_PILOT") == "1"
pytestmark = pytest.mark.skipif(not PILOT, reason="独立试点环境测试")
ORIGIN = {"Origin":"https://testserver"}
HEAD = {**ORIGIN,"X-Echo-Upload":"1"}
AUTH = {**ORIGIN,"Authorization":"Bearer test-isolated-queue-operator-token"}
CHILD = """
import os
import sys
from pathlib import Path
import audio_worker as w
from fastapi import HTTPException
mode, calls = sys.argv[1:]
uri = os.environ['ISOLATED_TEST_DB']
if mode == 'crash':
    with w.database_connect(uri,'public') as conn:
        name=conn.execute('SELECT schema_name FROM pilot_accounts ORDER BY display_name LIMIT 1').fetchone()['schema_name']
    job=w.queue.claim(w.connection_factory(uri,name))
    assert job and job['attempts']==1
    os._exit(33)
def asr(content, scope):
    with open(calls,'a') as out: out.write('asr\\n')
    if mode=='transient': raise HTTPException(503,'test transient')
    if content==b'no speech': raise HTTPException(422,'未识别到语音')
    return {'transcript':'样机已经通过，今天核对规格。'}
def model(messages, **kwargs):
    with open(calls,'a') as out: out.write('model\\n')
    if mode=='summary-fails': raise HTTPException(503,'test summary failure')
    if messages[-1]['role']=='user':
        return {'content':None,'tool_calls':[{'id':'todo','type':'function','function':{
            'name':'create_todo','arguments':'{"title":"核对规格"}'}}]}
    return {'content':'总结：样机已经通过，并创建待办。'}
w.transcribe_audio=asr
w.make_agent_executor.__globals__['request_model']=model
assert w.run_one(uri,pilot=True)
"""


async def first_status_event(app, client, path):
    req=client.build_request("GET",path+"/events")
    received=asyncio.Event()
    frames=[]
    scope={"type":"http","asgi":{"version":"3.0","spec_version":"2.3"},
           "method":"GET","http_version":"1.1","scheme":"https",
           "server":("testserver",443),"client":("testclient",50000),
           "path":req.url.path,"raw_path":req.url.raw_path,"query_string":b"",
           "headers":[(k.lower(),v) for k,v in req.headers.raw]}
    started=False
    async def receive():
        nonlocal started
        if not started:
            started=True
            return {"type":"http.request","body":b"","more_body":False}
        await received.wait()
        return {"type":"http.disconnect"}
    async def send(msg):
        if msg["type"]=="http.response.start":
            assert msg["status"]==200, msg
            assert b"text/event-stream" in dict(msg["headers"])[b"content-type"]
        if msg["type"]=="http.response.body" and msg.get("body"):
            frames.append(msg["body"])
            received.set()
    await asyncio.wait_for(app(scope,receive,send),3)
    return json.loads(frames[0].decode().removeprefix("data: "))


def test_queue_process_recovery_retry_and_tenancy(tmp_path, monkeypatch):
    import app as project
    monkeypatch.setenv("ECHO_DATA",str(tmp_path/"db"))
    monkeypatch.setattr("audio_duration.validate",lambda _: None)
    monkeypatch.setenv("ECHO_ADMIN_TOKEN",AUTH["Authorization"].removeprefix("Bearer "))
    account_a, account_b = (TestClient(project.app,base_url="https://testserver") for _ in range(2))
    calls = tmp_path / "calls"
    with TestClient(project.app,base_url="https://testserver") as operator:
        for client,name in ((account_a,"A"),(account_b,"B")):
            code=operator.post("/api/admin/pilot-invite",headers=AUTH,json={"label":name}).json()["code"]
            assert client.post("/api/pilot/redeem",headers=ORIGIN,json={"code":code,"display_name":name}).is_success
        aid=account_a.get("/api/pilot/me").json()["id"]
        with project.connect_public() as db:
            schema=db.execute("SELECT schema_name FROM pilot_accounts WHERE id=%s",(aid,)).fetchone()["schema_name"]
        def worker(mode="normal", code=0):
            proc=subprocess.run([sys.executable,"-c",CHILD,mode,str(calls)],
                cwd=Path(__file__).parent,env={**os.environ,"ISOLATED_TEST_DB":project.app.state.uri},
                capture_output=True,text=True,timeout=40)
            assert proc.returncode==code,proc.stderr
        def upload(client=account_a, content=b"isolated speech", id=None):
            id=id or str(uuid4())
            x=client.put(f"/api/recordings/{id}?captured=2026-12-15T04:00:00Z",
                headers={**HEAD,"Content-Type":"audio/wav"},content=content)
            assert x.status_code==200,x.text
            return id,f"/api/recordings/{id}/processing"
        def start(path, retry=False):
            r=account_a.post(path,headers=HEAD,json={"retry":retry})
            assert r.status_code==202,r.text
            return r.json()
        def status(path):
            r=account_a.get(path)
            assert r.status_code==200,r.text
            return r.json()
        rid,path=upload()
        assert account_b.post(path,headers=HEAD,json={}).status_code==404
        assert account_b.get(path).status_code==404
        assert account_b.get(path+"/events").status_code==404
        assert operator.get(path).status_code==401
        assert account_a.post(path,headers=ORIGIN,json={}).status_code==403
        assert start(path)["status"]==start(path)["status"]=="queued"
        assert operator.portal.call(first_status_event,project.app,account_a,path)["status"]=="queued"
        assert account_a.get("/api/voice-notes",headers=HEAD).json()[0]["stage"]=="queued"
        assert account_a.delete(f"/api/recordings/{rid}",headers=HEAD).status_code==409
        assert account_a.post("/api/agent/execute",headers=HEAD,json={"id":rid,"text":"旧路径"}).status_code==409
        worker("crash",33)
        before=status(path)
        assert before["status"]=="transcribing" and before["attempts"]==1
        with project.scoped_connection(schema) as db:
            db.execute("UPDATE audio_jobs SET lease=now()-interval '1 second' WHERE id=%s",(rid,))
        worker("summary-fails")
        retrying=status(path)
        assert (retrying["status"],retrying["attempts"],retrying["error"])==("queued",2,"summary_unavailable")
        assert account_a.get("/api/agent/quota").json()["remaining"]==10
        with project.scoped_connection(schema) as db:
            assert db.execute("SELECT transcript FROM recordings WHERE id=%s",(rid,)).fetchone()["transcript"]
            db.execute("UPDATE audio_jobs SET ready_at=now() WHERE id=%s",(rid,))
        worker()
        assert status(path)==start(path)==start(path,True)=={
            "id":rid,"status":"done","attempts":3,"error":None,"retryable":False,"remaining":9}
        assert calls.read_text().splitlines()==["asr","model","model","model"]
        assert operator.portal.call(first_status_event,project.app,account_a,path)["status"]=="done"
        note=account_a.get("/api/voice-notes",headers=HEAD).json()[0]
        assert note["stage"]=="saved" and note["summary"] and note["todos"]==["核对规格"]
        assert sorted(x["tool"] for x in account_a.get("/api/state").json()["entries"])==["create_todo","note"]
        assert account_b.get("/api/agent/quota").json()["remaining"]==10
        _,quiet=upload(content=b"no speech")
        start(quiet)
        worker()
        assert status(quiet)["status"]=="failed" and status(quiet)["error"]=="no_speech"
        assert start(quiet,True)["status"]=="failed"

        pending, path2=upload()
        start(path2)
        with project.scoped_connection(schema) as db:
            db.execute("UPDATE audio_jobs SET attempts=3 WHERE id=%s",(pending,))
        worker("transient")
        failed=status(path2)
        assert (failed["status"],failed["retryable"],failed["remaining"])==("failed",True,9)
        assert start(path2)["status"]=="failed" and start(path2,True)["attempts"]==0
        worker()
        assert status(path2)["remaining"]==8

        # 模拟今天剩余次数用完；仍保留本段转写，套餐升级后原任务可继续。
        with project.scoped_connection(schema) as db:
            for _ in range(8):
                db.execute("""INSERT INTO agent_runs(id,digest,run_day,state,token,lease)
                    VALUES(%s,'isolated-seed',current_date,'done',%s,now())""",(uuid4(),uuid4()))
        _,quota_path=upload()
        start(quota_path)
        worker()
        limited=status(quota_path)
        assert (limited["status"],limited["error"],limited["retryable"],limited["remaining"])==(
            "failed","quota_exhausted",True,0)
        plan=operator.post("/api/admin/pilot-plan",headers={**AUTH,"X-Echo-Account":aid},json={"plan":"pro"})
        assert plan.status_code==200
        assert start(quota_path,True)["status"]=="queued"
        worker()
        assert status(quota_path)["status"]=="done" and status(quota_path)["remaining"] is None
