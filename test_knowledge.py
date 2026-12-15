import json
from uuid import uuid4
from fastapi.testclient import TestClient
from app import app
import agent_runner


def test_cited_answers_and_fusion(tmp_path,monkeypatch):
    monkeypatch.setenv("ECHO_DATA",str(tmp_path))
    ids=[str(uuid4()),str(uuid4())]
    answer={"answer":"林悦周五交付","refs":[{"n":1,"quote":"林悦周五交付"}]}
    def model(messages,structured):
        assert structured and len(messages)==2
        return {"content":json.dumps(answer)}
    monkeypatch.setattr(agent_runner,"request_model",model)
    with TestClient(app) as c:
        for i,body in zip(ids,["星桥林悦周五交付","星桥林悦周五交付，王明验收"]):
            assert c.post("/api/run",json=dict(id=i,kind="note",text=body)).is_success
        url="/api/agent/execute"
        q=dict(id=str(uuid4()),mode="ask",text="星桥谁交付")
        assert c.post(url,json=q).status_code==422
        q["consent"]=True
        for _ in range(2):
            r=c.post(url,json=q).json()
            assert r["remaining"]==9 and r["refs"][0]["id"] in ids and not r["ids"]
        answer["refs"][0]["quote"]="无依据的内容"
        assert c.post(url,json={**q,"id":str(uuid4())}).status_code==422
        assert c.post(url,json={**q,"id":str(uuid4()),"text":"海豚"}).status_code==404
        draft=str(uuid4())
        f=c.post(url,json={**q,"id":draft,"mode":"fuse","pair":ids}).json()
        assert f["remaining"]==8 and len(c.get("/api/state").json()["entries"])==2
        for _ in range(2):
            assert c.post("/api/notes/save-fusion/"+draft,json={}).is_success
        rows=c.get("/api/state").json()["entries"]
        assert len(rows)==3 and sorted(rows[0]["source_ids"])==sorted(ids)
        assert c.post("/api/notes/save-fusion/"+q["id"],json={}).status_code==404
        assert c.post("/api/live",content=bytes(32000)).status_code==403
        assert c.post("/api/live",content=bytes(32000),headers={"X-Echo-Upload":"1"}).json()=={"transcript":""}
