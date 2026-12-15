import json
from datetime import datetime
from uuid import uuid4
from contextlib import contextmanager

from fastapi import HTTPException
import knowledge

QUERY = "我的库存什么时候需要联系厂家？"
TARGET = "下周和供应商确认足贴的补货时间：周三。"


class Db:
    def __init__(self):
        self.id = str(uuid4())
    def execute(self, sql):
        assert "FROM entries WHERE tool='note'" in sql
        return [dict(id=self.id, original=TARGET, body=TARGET, created=datetime(2026,12,15)),
                dict(id=str(uuid4()),original="付款已到账",body="付款已到账",created=datetime(2026,12,15))]


def test_hybrid_opt_in_bridges_synonyms_with_verified_quote(monkeypatch):
    db = Db()
    calls=[]
    @contextmanager
    def connect():
        yield db
    def vector(cfg,inputs):
        calls.append(inputs)
        assert inputs==[QUERY,TARGET,"付款已到账"]
        return [[1,0],[1,0],[0.55,0.84]]
    def model(msg, structured):
        docs=json.loads(msg[1]['content'])['docs']
        assert len(docs)==1 and docs[0]['text']==TARGET
        return {'content':json.dumps({'answer':'下周三联系供应商。','refs':[{'n':1,'quote':'补货时间：周三'}]})}
    monkeypatch.setattr(knowledge.related,'vectors',vector)
    assert knowledge.sources(db,QUERY,None)==[]
    assert not calls
    answer,refs=knowledge.answer(connect,QUERY,None,model,lambda _:None,semantic=True)
    assert answer[0]=="下周三联系供应商。"
    assert refs==[{'id':db.id,'quote':'补货时间：周三'}]


def test_hybrid_provider_error_falls_back_to_keyword(monkeypatch):
    def unavailable(config,inputs):
        raise HTTPException(503,'unavailable')
    monkeypatch.setattr(knowledge.related,'vectors',unavailable)
    db=Db()
    assert knowledge.sources(db,"足贴补货",None,semantic=True)[0]['id']==db.id
    assert knowledge.sources(db,QUERY,None,semantic=True)==[]
