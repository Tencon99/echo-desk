from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

from fastapi.testclient import TestClient

from app import app
from planner import plan


def test_flow(tmp_path, monkeypatch):
    monkeypatch.setenv("ECHO_DATA", str(tmp_path))
    with TestClient(app) as c:
        def send(text, key=None):
            return c.post("/api/run", json={"text": text, "id": key or str(uuid4())})

        key = str(uuid4())
        with ThreadPoolExecutor(8) as pool:
            assert all(r.status_code == 200 for r in pool.map(lambda _: send("添加待办 对账", key), range(12)))
        assert send("记录 其他", key).status_code == 409
        assert send("查看待办").json()["ids"] == [key]
        assert c.put("/api/items/" + key, json={"done": True}).is_success
        assert send("查看待办").json()["ids"] == []
        assert send("明天上午9点提醒我发方案").is_success
        assert send("提醒我").status_code == 422
        assert len(send("搜索 方案").json()["ids"]) == 1
        with ThreadPoolExecutor(8) as pool:
            codes = list(pool.map(lambda i: send(f"记录 第{i}次").status_code, range(24)))
        assert codes.count(200) == 8 and codes.count(429) == 16
        assert c.get("/api/state").json()["left"] == 0
        assert send("搜索 对账").is_success


def test_planner():
    assert plan("我还有什么没做")[0] == "get_todos"
    assert plan("记录 明天提醒我")[0] == "note"
    assert plan("明天下午3点半提醒我开会")[2].hour == 15


def test_cloud(tmp_path, monkeypatch):
    import cloud
    from aliyunsdkcore.client import AcsClient
    import json
    monkeypatch.chdir(tmp_path)
    c = TestClient(app)
    assert c.post("/api/organize", json={"text":"会议"}).status_code == 400
    (tmp_path/".env.local").write_text("TINGWU_APP_KEY=a\nALIBABA_CLOUD_ACCESS_KEY_ID=b\nALIBABA_CLOUD_ACCESS_KEY_SECRET=c\nDASHSCOPE_API_KEY=test")
    def submit(self, req):
        if req.get_method() == "PUT":
            params = json.loads(req.get_content())["Parameters"]
            assert params["MeetingAssistance"]["Types"] == ["Actions"]
            return b'{"Data":{"TaskId":"abc"}}'
        links = {k:"https://oss.aliyuncs.com/"+k for k in ["Summarization","MeetingAssistance"]}
        return json.dumps({"Data":{"TaskStatus":"COMPLETED","Result":links}})
    monkeypatch.setattr(AcsClient, "do_action_with_exception", submit)
    class Reply:
        def raise_for_status(self): pass
        def json(self):
            return {"MeetingAssistance":{"Actions":[{"Text":"发方案"}]},
                    "Summarization":{"ParagraphSummary":"评审"},
                    "choices":[{"message":{"content":'{"summary":"评审","todos":["发方案"]}'}}]}
    monkeypatch.setattr(cloud.httpx, "get", lambda *a,**k: Reply())
    monkeypatch.setattr(cloud.httpx, "post", lambda *a,**k: Reply())
    assert c.post("/api/organize", json={"text":"https://example.org/a.mp3"}).json()=={"task":"abc"}
    assert c.get("/api/organize/abc").json()==c.post("/api/organize",json={"text":"评审"}).json()=={"summary":"评审","todos":["发方案"]}


def test_recording_upload(tmp_path, monkeypatch):
    import cloud
    import subprocess
    import shutil
    import pytest
    if not shutil.which("ffmpeg"):
        pytest.skip("需要 ffmpeg")
    monkeypatch.chdir(tmp_path)
    (tmp_path/".env.local").write_text("TINGWU_APP_KEY=a\nALIBABA_CLOUD_ACCESS_KEY_ID=b\nALIBABA_CLOUD_ACCESS_KEY_SECRET=c\nOSS_BUCKET=test\nOSS_ENDPOINT=oss-cn-beijing.aliyuncs.com")
    objects = {}
    class Store:
        def put_object(self,key,data,headers):
            assert headers["x-oss-object-acl"]=="private"
            objects[key]=data
        def sign_url(self,*args): return "https://example.com/test"
        def delete_object(self,key): del objects[key]
    monkeypatch.setattr(cloud,"bucket",lambda cfg: Store())
    monkeypatch.setattr(cloud,"tingwu",lambda *args, **kwargs: {"TaskId":"123","TaskStatus":"FAILED"})
    audio = subprocess.check_output(["ffmpeg","-v","error","-f","lavfi","-i","sine=duration=1","-f","webm","pipe:1"])
    c=TestClient(app)
    assert c.post("/api/audio",content=audio).status_code==403
    assert c.post("/api/audio",headers={"X-Echo-Upload":"1"},content=audio).json()=={"task":"123"}
    assert len(next(iter(objects.values())))>1000
    assert c.get("/api/organize/123").status_code==422
    assert not objects
