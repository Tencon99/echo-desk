from uuid import uuid4
from fastapi.testclient import TestClient
from app import app


def test_board(tmp_path,monkeypatch):
    monkeypatch.setenv("ECHO_DATA",str(tmp_path))
    with TestClient(app) as c:
        a,b = str(uuid4()),str(uuid4())
        for i,s in [(a,"产品设计讨论"),(b,"产品设计方案")]:
            assert c.post("/api/run",json=dict(id=i,text=s,kind="note")).is_success
        url="/api/notes/"+a
        assert c.get(url+"/similar").json()["ids"]==[b]
        assert c.put(url,json=dict(pinned=True,topic="设计")).is_success
        for i,j in [(a,b),(b,a)]:
            assert c.post(f"/api/notes/{i}/merge/{j}").is_success
        assert c.post(url+"/merge/"+a).status_code==422
        rows=c.get("/api/state").json()["entries"]
        assert len(rows)==3 and rows[0]["id"]==a and rows[0]["topic"]=="设计"
        assert rows[1]["body"]=="产品设计讨论\n\n产品设计方案"


def test_deadline_is_not_reminder(monkeypatch):
    import agent_runner as runner
    import json
    calls = [{"id": name, "type":"function", "function":{"name":name, "arguments":json.dumps(args)}}
             for name,args in [("create_todo",dict(title="提交设计稿")),
                               ("create_reminder",dict(title="提交设计稿",when="2099-01-01T14:00:00+08:00"))]]
    answers = iter([{"tool_calls":calls},{"content":"根据系统提示，保留待办。\n已添加待办"}])
    monkeypatch.setattr(runner, "request_model", lambda messages: next(answers))
    summary, actions, *_ = runner.execute_model(None,"设计已定稿。请明天下午三点前提交设计稿。",lambda _: None)
    assert "设计已定稿" in summary and "系统提示" not in summary
    assert [a[0] for a in actions] == ["create_todo"]
