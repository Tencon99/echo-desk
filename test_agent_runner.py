from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4
import json
from secrets import token_urlsafe

from fastapi.testclient import TestClient
from app import app
import agent_runner as a

def enable_admin(monkeypatch):
    token=token_urlsafe(32)
    monkeypatch.setenv("ECHO_ADMIN_TOKEN", token)
    return {"Authorization":"Bearer "+token}

def operator(client, run_id, headers):
    r=client.get("/api/admin/agent-runs/"+run_id,headers=headers)
    assert r.is_success,r.text
    data=r.json()
    return {**data,"trace":[x for x in data["events"] if x["category"]=="tool"]}



def test_tools_and_quota(tmp_path, monkeypatch):
    monkeypatch.setenv("ECHO_DATA", str(tmp_path))
    headers=enable_admin(monkeypatch)
    def model(messages):
        def call(name, **kwargs):
            return {"type":"function","id":name,"function":{
                "name":name,"arguments":json.dumps(kwargs,ensure_ascii=False)}}
        if messages[-1]["role"] == "user":
            return {"content":None,"tool_calls":[call("search_notes",query="样机"), call("create_todo",title=messages[-1]["content"][:60])]}
        assert "找到" not in messages[-1]["content"]
        return {"content":"已整理"}
    monkeypatch.setattr(a,"request_model",model)
    with TestClient(app) as c:
        key=str(uuid4())
        c.post("/api/run",json={"id":str(uuid4()),"kind":"note","text":"样机评审通过"})
        payload={"id":key,"text":"明天发方案"}
        first=c.post("/api/agent/execute",json=payload)
        assert first.status_code==200,first.text
        assert set(first.json())=={"id","summary","todos","ids","remaining"}
        assert [t["tool"] for t in operator(c,key,headers)["trace"]]==["search_notes","create_todo"]
        assert first.json()["remaining"]==9
        same=c.post("/api/agent/execute",json=payload)
        assert same.json()==first.json()
        assert c.post("/api/agent/execute",json={**payload,"text":"different"}).status_code==409
        def run(i):
            return c.post("/api/agent/execute",json={"id":str(uuid4()),"text":f"处理 {i}"}).status_code
        with ThreadPoolExecutor(12) as pool:
            codes=list(pool.map(run,range(18)))
        assert sorted(codes)==[200]*9+[429]*9,codes
        assert c.get("/api/agent/quota").json()=={"remaining":0}
        assert c.get("/api/state").json()["left"]==0
        assert len([x for x in c.get("/api/state").json()["entries"] if x["tool"]=="create_todo"])==10
        assert c.post("/api/run",json={"id":str(uuid4()),"kind":"note","text":"手动不计额度"}).is_success


def test_failed_request_can_retry(tmp_path,monkeypatch):
    monkeypatch.setenv("ECHO_DATA", str(tmp_path))
    with TestClient(app) as c:
        def invalid(_):
            return {"tool_calls":[{"type":"function","id":"bad","function":{"name":"delete_everything","arguments":"{}"}}]}
        monkeypatch.setattr(a,"request_model",invalid)
        body={"id":str(uuid4()),"text":"录音"}
        assert c.post("/api/agent/execute",json=body).status_code==502
        assert c.get("/api/agent/quota").json()["remaining"]==10
        assert c.get("/api/state").json()["entries"]==[]
        monkeypatch.setattr(a,"request_model",lambda _:{"content":"整理完成"})
        assert c.post("/api/agent/execute",json=body).status_code==200


def test_simultaneous_retry_does_not_run_provider_twice(tmp_path, monkeypatch):
    from threading import Event

    entered, finish = Event(), Event()
    monkeypatch.setenv("ECHO_DATA", str(tmp_path))
    invocations = []
    def model(messages):
        invocations.append(messages)
        entered.set()
        assert finish.wait(10)
        return {"content":"这条只整理了一次"}
    monkeypatch.setattr(a,"request_model",model)
    with TestClient(app) as c, ThreadPoolExecutor(2) as pool:
        payload={"id":str(uuid4()),"text":"并发测试"}
        first=pool.submit(c.post,"/api/agent/execute",json=payload)
        assert entered.wait(10)
        try:
            assert c.post("/api/agent/execute",json=payload).status_code==409
            assert c.get("/api/agent/quota").json()=={"remaining":10}
            assert c.get("/api/state").json()["left"]==10
        finally:
            finish.set()
        assert first.result(timeout=10).json()["remaining"]==9
        assert c.post("/api/agent/execute",json=payload).json()["remaining"]==9
        assert len(invocations)==1


def test_extended_tools_and_telemetry(tmp_path, monkeypatch):
    from datetime import datetime, timedelta
    headers=enable_admin(monkeypatch)
    monkeypatch.setenv("ECHO_DATA", str(tmp_path))
    def call(name, **params):
        return {"type":"function","id":name,"function":{"name":name,"arguments":json.dumps(params)}}
    with TestClient(app) as c:
        todo=str(uuid4())
        assert c.post("/api/run",json={"id":todo,"kind":"create_todo","text":"结清模拟测试"}).is_success
        when=(datetime.now(a.TZ)+timedelta(days=1)).isoformat()
        def model(messages):
            usage={"prompt_tokens":100,"completion_tokens":20}
            if messages[-1]["role"]=="user":
                return {"tool_calls":[call("get_todos",query="模拟测试"),call("create_note",text="私有测试便签")],"_usage":usage}
            if len(messages)==5:
                return {"tool_calls":[call("complete_todo",id=todo),call("create_reminder",title="复盘",when=when)],"_usage":usage}
            return {"content":"完成测试","_usage":usage,"reasoning_content":"must not escape"}
        monkeypatch.setattr(a,"request_model",model)
        r=c.post("/api/agent/execute",json={"id":str(uuid4()),"text":"完成模拟测试并明日提醒复盘，保存私有测试便签"}); assert r.is_success,r.text
        out=operator(c,r.json()["id"],headers)
        assert {t["tool"] for t in out["trace"]}=={"get_todos","complete_todo","create_reminder","create_note"}
        assert out["metrics"]["input_tokens"]==300 and out["metrics"]["output_tokens"]==60
        assert out["metrics"]["tool_calls"]==4 and out["metrics"]["model_calls"]==3
        assert len(out["events"])==8 and "must not escape" not in r.text
        assert all(t["duration_ms"]>=0 and t["schema"]["type"]=="object" for t in out["trace"])
        entries=c.get("/api/state").json()["entries"]
        assert next(e for e in entries if e["id"]==todo)["done"]
        assert [e["body"] for e in entries if e["tool"]=="note"]==["私有测试便签"]
        assert any(e["tool"]=="create_reminder" and e["body"]=="复盘" and e["due"] for e in entries)


def test_progress_is_visible_during_execution(tmp_path,monkeypatch):
    from threading import Event
    waiting, finish=Event(),Event()
    headers=enable_admin(monkeypatch)
    monkeypatch.setenv("ECHO_DATA",str(tmp_path))
    def model(_):
        waiting.set()
        assert finish.wait(10)
        return {"content":"完成"}
    monkeypatch.setattr(a,"request_model",model)
    with TestClient(app) as c, ThreadPoolExecutor(2) as pool:
        key=str(uuid4())
        f=pool.submit(c.post,"/api/agent/execute",json={"id":key,"text":"不要出现在执行中日志"})
        try:
            assert waiting.wait(10)
            assert c.get("/api/agent/progress/"+key).status_code==404
            assert c.get("/api/admin/agent-runs/"+key).status_code==401
            live=operator(c,key,headers)
            assert live["state"]=="running"
            assert len(live["events"]) == 1
            assert {k:v for k,v in live["events"][0].items() if k!="offset_ms"} == {
                "category":"model","step":1,"round":1,"status":"running"}
            assert live["events"][0]["offset_ms"]>=0
        finally:
            finish.set()
        assert f.result(timeout=10).is_success
        assert operator(c,key,headers)["state"]=="done"


def test_does_not_claim_todo_written_without_a_tool(tmp_path, monkeypatch):
    monkeypatch.setenv("ECHO_DATA",str(tmp_path))
    headers=enable_admin(monkeypatch)
    count=[]
    def model(messages):
        count.append(messages.copy())
        if len(count)==1:
            return {"content":"已为你创建待办：确认投影。"}
        if len(count)==2:
            assert "实际未执行" in messages[-1]["content"]
            return {"tool_calls":[{"type":"function","id":"todo","function":{"name":"create_todo",
                   "arguments":json.dumps({"title":"确认投影"},ensure_ascii=False)}}]}
        return {"content":"已创建待办：确认投影。"}
    monkeypatch.setattr(a,"request_model",model)
    with TestClient(app) as c:
        out=c.post("/api/agent/execute",json={"id":str(uuid4()),"text":"帮我创建待办：确认投影"}).json()
        out=operator(c,out["id"],headers)
        assert out["metrics"]["model_calls"]==3
        assert len(out["trace"])==1 and out["trace"][0]["tool"]=="create_todo"
        assert [x["body"] for x in c.get("/api/state").json()["entries"] if x["tool"]=="create_todo"]==["确认投影"]


def test_admin_boundary_and_redaction(tmp_path,monkeypatch):
    import agent_admin
    monkeypatch.setenv("ECHO_DATA",str(tmp_path))
    monkeypatch.delenv("ECHO_ADMIN_TOKEN",raising=False)
    monkeypatch.setattr(agent_admin,"dotenv_values",lambda *args,**kw:{})
    with TestClient(app) as c:
        assert c.get("/admin/agent").status_code==404
        assert c.get("/api/admin/agent-runs").status_code==404
        assert c.get("/admin/agent-assets/agent-admin.js").status_code==404
        headers=enable_admin(monkeypatch)
        assert c.get("/api/admin/agent-runs").status_code==401
        assert c.get("/api/admin/agent-runs",headers={"Authorization":"Bearer wrong"}).status_code==401
        assert c.get("/api/admin/agent-runs",headers={**headers,"Origin":"https://outside.example"}).status_code==403
        assert c.get("/api/admin/agent-runs",headers=headers).json()=={"runs":[]}
        assert c.get("/agent-admin.js").status_code==404
        assert agent_admin.redact({"query":"password=dummy-for-test","reasoning":"hidden"})=={
            "query":"password=[已隐藏]","reasoning":"[已隐藏]"}
        from starlette.requests import Request
        req=Request({"type":"http","scheme":"http","server":("127.0.0.1",8765),
                     "client":("192.0.2.1",12345),"method":"GET","path":"/admin/agent","headers":[]})
        import pytest
        from fastapi import HTTPException
        with pytest.raises(HTTPException) as exc:
            agent_admin.authorized(req)
        assert exc.value.status_code==404


def test_trace_source_answer_and_failure(tmp_path, monkeypatch):
    monkeypatch.setenv("ECHO_DATA", str(tmp_path))
    headers=enable_admin(monkeypatch)
    sample="你好：password=synthetic-password"
    def answer(_):
        return {"content":"收到，本次未调用工具。","reasoning_content":"不应泄漏","_usage":{"prompt_tokens":97,"completion_tokens":8}}
    monkeypatch.setattr(a,"request_model",answer)
    with TestClient(app) as c:
        request_id=str(uuid4())
        reply=c.post("/api/agent/execute",json={"id":request_id,"text":sample})
        assert reply.is_success
        assert "events" not in reply.json() and "request" not in reply.json()
        data=operator(c,request_id,headers)
        assert data["request"]=={"origin":"user","length":len(sample),"preview":"你好：password=[已隐藏]"}
        model,save=data["events"]
        assert model["decision"]=="answer" and model["usage"]["prompt_tokens"]==97
        assert save["category"]=="system" and save["output"]["saved_items"]==1
        assert data["metrics"]["tool_calls"]==0 and "不应泄漏" not in json.dumps(data,ensure_ascii=False)
        def bad_call(_):
            return {"tool_calls":[{"type":"function","id":"t-1","function":{"name":"create_todo","arguments":"{}"}}]}
        monkeypatch.setattr(a,"request_model",bad_call)
        request_id=str(uuid4())
        assert c.post("/api/agent/execute",json={"id":request_id,"text":"测试错误参数"}).status_code==502
        failed=operator(c,request_id,headers)
        assert failed["state"]=="failed" and "request" not in failed
        assert [(e["category"],e["status"]) for e in failed["events"]]==[("model","ok"),("tool","failed")]
        assert failed["events"][-1]["error_code"]=="tool_error"


def test_admin_quota_grant_reset_and_replay(tmp_path, monkeypatch):
    from datetime import datetime
    monkeypatch.setenv("ECHO_DATA", str(tmp_path))
    auth = enable_admin(monkeypatch)
    calls = []
    def model(messages):
        calls.append(1)
        return {"content":"已整理"}
    monkeypatch.setattr(a, "request_model", model)
    path = "/api/admin/agent-quota"
    with TestClient(app) as c:
        grant = {"id":str(uuid4()),"action":"grant","amount":1,"reason":"验收"}
        assert c.get(path).status_code==401
        assert c.post(path,json=grant).status_code==401
        assert c.post(path,headers={**auth,"Origin":"https://evil.example"},json=grant).status_code==403
        assert c.post(path,headers=auth,json={**grant,"amount":0}).status_code==422
        assert c.post(path,headers=auth,json={**grant,"amount":26}).status_code==422
        assert c.post(path,headers=auth,json={**grant,"amount":True}).status_code==422
        assert c.post(path,headers=auth,json={**grant,"reason":" "}).status_code==422
        init=c.get(path,headers=auth).json()
        assert init=={"base":10,"day":datetime.now(a.TZ).date().isoformat(),"granted":0,"used":0,"remaining":10,"reserved":0,"history":[]}
        bodies=[{"id":str(uuid4()),"text":f"任务 {i}"} for i in range(11)]
        for body in bodies[:10]:
            assert c.post("/api/agent/execute",json=body).is_success
        assert c.get(path,headers=auth).json()["remaining"]==0
        assert c.post("/api/agent/execute",json=bodies[10]).status_code==429
        g=c.post(path,headers=auth,json=grant)
        assert g.is_success,g.text
        assert g.json()["remaining"]==1
        assert c.post(path,headers=auth,json=grant).json()==g.json()
        assert c.post(path,headers=auth,json={**grant,"reason":"不一样"}).status_code==409
        assert c.post("/api/agent/execute",json=bodies[10]).json()["remaining"]==0
        reset={"id":str(uuid4()),"action":"reset","reason":"恢复默认"}
        r=c.post(path,headers=auth,json=reset)
        assert r.is_success,r.text
        assert r.json()["granted"]==0 and r.json()["used"]==0 and r.json()["remaining"]==10
        assert [row["action"] for row in r.json()["history"]]==["reset","grant"]
        assert c.get("/api/admin/agent-runs/"+bodies[0]["id"],headers=auth).json()["state"]=="done"
        assert c.post("/api/agent/execute",json=bodies[0]).json()["remaining"]==10
        assert len(calls)==11
        assert c.post("/api/agent/execute",json={"id":str(uuid4()),"text":"重置后新请求"}).json()["remaining"]==9
        assert c.post(path,headers=auth,json=reset).json()["remaining"]==9
        assert c.post(path,headers=auth,json={**grant,"id":str(uuid4()),"amount":25}).is_success
        assert c.post(path,headers=auth,json={**grant,"id":str(uuid4()),"amount":25}).status_code==409
        assert c.post(path,headers=auth,json={**grant,"id":str(uuid4()),"amount":24}).is_success


def test_quota_reset_preserves_inflight_reservation(tmp_path,monkeypatch):
    from threading import Event
    monkeypatch.setenv("ECHO_DATA", str(tmp_path))
    auth=enable_admin(monkeypatch)
    entered,finish=Event(),Event()
    def model(_):
        entered.set()
        assert finish.wait(10)
        return {"content":"处理中之后完成"}
    monkeypatch.setattr(a,"request_model",model)
    path="/api/admin/agent-quota"
    with TestClient(app) as c, ThreadPoolExecutor(2) as pool:
        f=pool.submit(c.post,"/api/agent/execute",json={"id":str(uuid4()),"text":"处理中"})
        try:
            assert entered.wait(10)
            res=c.post(path,headers=auth,json={"id":str(uuid4()),"action":"reset","reason":"并发验证"})
            assert res.is_success,res.text
            assert res.json()["remaining"]==9 and res.json()["reserved"]==1 and res.json()["used"]==0
        finally:
            finish.set()
        assert f.result(timeout=10).is_success
        now=c.get(path,headers=auth).json()
        assert now["remaining"]==9 and now["reserved"]==0 and now["used"]==1
