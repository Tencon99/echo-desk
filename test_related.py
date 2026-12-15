import uuid

import pgserver
import psycopg
from fastapi import FastAPI
from fastapi.testclient import TestClient
from psycopg.rows import dict_row

import related


def test_related_consent_cache_and_dismiss(tmp_path, monkeypatch):
    server = pgserver.get_server(tmp_path)
    def connect():
        return psycopg.connect(server.get_uri(), row_factory=dict_row)
    example = [uuid.uuid4() for _ in range(3)]
    hits = []
    def embed(cfg, texts):
        hits.extend(texts)
        return [[1, 0] if "物流" in t else [0, 1] for t in texts]
    monkeypatch.setattr(related, "vectors", embed)
    try:
        with connect() as db:
            db.execute("CREATE TABLE entries(id uuid PRIMARY KEY, body text, tool text, created timestamptz DEFAULT now())")
            for i,t in zip(example, ["物流延误需要追单", "物流团队反馈延误", "秋天空气清新"]):
                db.execute("INSERT INTO entries(id,body,tool) VALUES (%s,%s,'note')",(i,t))
        app = FastAPI()
        app.include_router(related.make_router(connect))
        c = TestClient(app)
        a,b,d = map(str,example)
        h={"X-Echo-Related":"1"}
        def find(note, consent=True, header=h):
            return c.post("/api/related/lookup", json={"note_id":note,"consent":consent}, headers=header)
        assert find(a, False).status_code == 403 and not hits
        assert find(a, header={**h,"Origin":"https://example.org"}).status_code == 403 and not hits
        assert [x["id"] for x in find(a).json()["matches"]] == [b]
        assert len(hits) == 3
        assert [x["id"] for x in find(a).json()["matches"]] == [b] and len(hits)==3
        def confirmed(note):
            return c.get("/api/related/confirmed/"+note,headers=h).json()["matches"]
        def pair(action, left=a, right=b):
            return c.post("/api/related/"+action,headers=h,json={"note_id":left,"related_id":right})
        assert confirmed(a) == [] # Retrieval does not persist an association.
        assert pair("dismiss").status_code == 200
        assert find(a).json()=={"matches":[]} and find(b).json()=={"matches":[]} and len(hits)==3
        assert confirmed(a)==[] and confirmed(b)==[]
        assert pair("confirm").status_code == 200
        assert pair("confirm",b,a).status_code == 200 # Same undirected edge.
        assert [x["id"] for x in confirmed(a)] == [b]
        assert [x["id"] for x in confirmed(b)] == [a]
        assert find(a,False).status_code == 403 and [x["id"] for x in confirmed(a)] == [b]
        assert find(a).json() == {"matches":[]}
        assert pair("unlink",b,a).status_code == 200
        assert confirmed(a)==[] and confirmed(b)==[] and find(a).json()=={"matches":[]}
    finally:
        server.cleanup()
