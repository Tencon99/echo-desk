"""Opt-in semantic retrieval for Echo Desk's single-user, loopback backend."""
from hashlib import sha256
from math import isfinite, sqrt
import os
from uuid import UUID

import httpx
from dotenv import dotenv_values
from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel

TABLES = (
    """CREATE TABLE IF NOT EXISTS echo_related_vectors (
    model text NOT NULL, content_hash text NOT NULL, embedding real[] NOT NULL,
    PRIMARY KEY(model, content_hash))""",
    """CREATE TABLE IF NOT EXISTS echo_related_dismissals (
    a uuid NOT NULL, b uuid NOT NULL, PRIMARY KEY(a,b))""",
    """CREATE TABLE IF NOT EXISTS echo_related_confirmed (
    a uuid NOT NULL, b uuid NOT NULL, PRIMARY KEY(a,b))""",
)


def chunks(text):
    text = ' '.join(text.split())[:3200]
    return [text[i:i + 480] for i in range(0, len(text), 420)]


def digest(text):
    return sha256(text.encode()).hexdigest()


def vectors(cfg, inputs):
    base = cfg.get("KNOWLEDGE_EMBEDDING_BASE_URL") or "https://api.siliconflow.cn/v1"
    if base.rstrip("/") != "https://api.siliconflow.cn/v1":
        raise HTTPException(503, "语义服务地址未启用")
    key = cfg.get("KNOWLEDGE_EMBEDDING_API_KEY")
    if not key or key.lower() in {"xxxxx", "changeme"}:
        raise HTTPException(503, "尚未配置关联服务，请在本机配置密钥")
    try:
        res = httpx.post(base.rstrip("/") + "/embeddings", headers={"Authorization": "Bearer " + key},
                         json={"model": model(cfg), "input": inputs}, timeout=12, follow_redirects=False)
        res.raise_for_status()
        data = sorted(res.json()["data"], key=lambda item: item["index"])
        if [x["index"] for x in data] != list(range(len(inputs))):
            raise ValueError()
        out = [x["embedding"] for x in data]
        if any(len(v) != 1024 or not all(isinstance(x, (int, float)) and isfinite(x) for x in v) for v in out):
            raise ValueError()
        return out
    except httpx.HTTPStatusError as error:
        if error.response.status_code in (401, 403):
            raise HTTPException(503, "关联服务鉴权未通过，请检查本机配置的服务密钥") from None
        if error.response.status_code == 429:
            raise HTTPException(503, "关联服务当前繁忙，请稍后重试") from None
        raise HTTPException(502, "暂时无法生成相关便签，请稍后重试") from None
    except Exception:
        raise HTTPException(502, "暂时无法生成相关便签，请稍后重试") from None


def model(cfg):
    return cfg.get("KNOWLEDGE_EMBEDDING_MODEL_ID") or "Pro/BAAI/bge-m3"


def cosine(a, b):
    norm = sqrt(sum(x*x for x in a) * sum(x*x for x in b))
    return sum(x*y for x, y in zip(a,b)) / norm if norm else 0


class Lookup(BaseModel):
    note_id: UUID
    consent: bool = False


class Pair(BaseModel):
    note_id: UUID
    related_id: UUID


def local(req, header):
    if req.url.hostname not in {"localhost", "127.0.0.1", "testserver"} or header != "1":
        raise HTTPException(403, "请从本机笔记界面操作")
    origin = req.headers.get("origin")
    if origin and origin != str(req.base_url).rstrip("/"):
        raise HTTPException(403, "不允许跨站调用")


def setup(db):
    db.execute("SELECT pg_advisory_xact_lock(43176)")
    for sql in TABLES:
        db.execute(sql)


def make_router(connect):
    r = APIRouter(prefix="/api/related")

    @r.post("/lookup")
    def lookup(body: Lookup, req: Request, x_echo_related: str = Header(default="")):
        local(req, x_echo_related)
        if not body.consent:
            raise HTTPException(403, "请先同意发送笔记文字")
        cfg = {**dotenv_values(".env.local", interpolate=False),
               **{k: v for k,v in os.environ.items() if k.startswith("KNOWLEDGE_EMBEDDING_")}}
        m = model(cfg)
        with connect() as db:
            setup(db)
            rows = db.execute("""SELECT id,body FROM entries WHERE tool='note'
                AND btrim(body)<>'' AND (id=%s OR id NOT IN (
                SELECT CASE WHEN a=%s THEN b ELSE a END FROM (
                    SELECT a,b FROM echo_related_dismissals
                    UNION SELECT a,b FROM echo_related_confirmed
                ) pairs WHERE a=%s OR b=%s)) ORDER BY (id=%s) DESC, created DESC LIMIT 40""",
                              (body.note_id,)*5).fetchall()
            if not rows or rows[0]["id"] != body.note_id:
                raise HTTPException(404, "找不到这条笔记")
        if len(rows) == 1:
            return {"matches":[]}
        parts = {row["id"]: chunks(row["body"]) for row in rows}
        texts = {digest(p):p for ps in parts.values() for p in ps}
        with connect() as db:
            cached = {x["content_hash"]:x["embedding"] for x in db.execute(
                "SELECT content_hash,embedding FROM echo_related_vectors WHERE model=%s AND content_hash=ANY(%s)",
                (m,list(texts))).fetchall()}
        missing = [h for h in texts if h not in cached]
        for i in range(0, len(missing), 32):
            batch = missing[i:i+32]
            result = vectors(cfg, [texts[h] for h in batch])
            with connect() as db:
                for h, v in zip(batch, result):
                    db.execute("INSERT INTO echo_related_vectors VALUES (%s,%s,%s) ON CONFLICT DO NOTHING",(m,h,v))
                    cached[h] = v
        source = [cached[digest(p)] for p in parts[body.note_id]]
        matches = []
        for row in rows[1:]:
            score, evidence = max((cosine(v,cached[digest(s)]),s) for v in source for s in parts[row["id"]])
            if score >= .65:
                matches.append({"id": row["id"], "excerpt": evidence[:140],
                                "score":round(score,3), "tag":"相关便签"})
        matches.sort(key=lambda x: x["score"], reverse=True)
        return {"matches":matches[:3]}

    @r.get("/confirmed/{note_id}")
    def confirmed(note_id: UUID, req: Request, x_echo_related: str = Header(default="")):
        local(req, x_echo_related)
        with connect() as db:
            setup(db)
            rows = db.execute("""SELECT n.id, left(n.body,140) AS excerpt FROM entries n
                JOIN echo_related_confirmed c ON n.id=CASE WHEN c.a=%s THEN c.b ELSE c.a END
                WHERE (c.a=%s OR c.b=%s) AND n.tool='note' ORDER BY n.created DESC""",
                              (note_id,)*3).fetchall()
        return {"matches":rows}

    @r.post("/confirm")
    def confirm(body: Pair, req: Request, x_echo_related: str = Header(default="")):
        local(req, x_echo_related)
        a,b = sorted([body.note_id, body.related_id])
        if a == b:
            raise HTTPException(422, "不能关联自身")
        with connect() as db:
            setup(db)
            rows = db.execute("SELECT id FROM entries WHERE tool='note' AND id IN (%s,%s)",(a,b)).fetchall()
            if len(rows)!=2:
                raise HTTPException(404, "找不到关联便签")
            db.execute("DELETE FROM echo_related_dismissals WHERE a=%s AND b=%s",(a,b))
            db.execute("INSERT INTO echo_related_confirmed VALUES (%s,%s) ON CONFLICT DO NOTHING",(a,b))
        return {"confirmed":True}

    @r.post("/unlink")
    def unlink(body: Pair, req: Request, x_echo_related: str = Header(default="")):
        local(req, x_echo_related)
        a,b = sorted([body.note_id, body.related_id])
        with connect() as db:
            setup(db)
            deleted = db.execute("DELETE FROM echo_related_confirmed WHERE a=%s AND b=%s",(a,b)).rowcount
            if not deleted:
                raise HTTPException(404,"没有已确认的关联")
            db.execute("INSERT INTO echo_related_dismissals VALUES (%s,%s) ON CONFLICT DO NOTHING",(a,b))
        return {"unlinked":True}

    @r.post("/dismiss")
    def dismiss(body: Pair, req: Request, x_echo_related: str = Header(default="")):
        local(req, x_echo_related)
        if body.note_id == body.related_id:
            raise HTTPException(422, "不能取消自身关联")
        a,b = sorted([body.note_id, body.related_id])
        with connect() as db:
            setup(db)
            rows = db.execute("SELECT id FROM entries WHERE tool='note' AND id IN (%s,%s)",(a,b)).fetchall()
            if len(rows)!=2:
                raise HTTPException(404, "找不到关联便签")
            db.execute("INSERT INTO echo_related_dismissals VALUES (%s,%s) ON CONFLICT DO NOTHING",(a,b))
        return {"dismissed":True}

    return r
