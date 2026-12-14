from datetime import datetime, timezone
from typing import Literal
from contextlib import asynccontextmanager
from pathlib import Path
from uuid import UUID
import os

import pgserver
import psycopg
from psycopg.rows import dict_row
from fastapi import FastAPI, HTTPException
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware
from pydantic import BaseModel, Field

from planner import plan
from cloud import router


def connect():
    return psycopg.connect(app.state.uri, row_factory=dict_row, options="-c timezone=Asia/Shanghai")


@asynccontextmanager
async def lifespan(app):
    folder = Path(os.getenv("ECHO_DATA", ".data")).resolve()
    folder.mkdir(mode=0o700, exist_ok=True)
    server = pgserver.get_server(folder)
    app.state.uri = server.get_uri()
    try:
        with connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS entries (
                id uuid PRIMARY KEY, tool text NOT NULL, body text NOT NULL, original text NOT NULL,
                created timestamptz DEFAULT now(), due timestamptz, done boolean DEFAULT false)""")
        yield
    finally:
        server.cleanup()


app = FastAPI(lifespan=lifespan)
app.include_router(router)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost", "testserver"])


class Command(BaseModel):
    id: UUID
    kind: Literal["note", "create_todo", "create_reminder"] | None = None
    when: datetime | None = None
    text: str = Field(min_length=1, max_length=16000)


def remaining(db):
    return 10 - db.execute("SELECT count(*) AS n FROM entries WHERE created::date=current_date").fetchone()["n"]


@app.get("/api/state")
def state():
    with connect() as db:
        return dict(left=remaining(db), entries=db.execute("SELECT * FROM entries ORDER BY created DESC").fetchall())


@app.post("/api/run")
def run(cmd: Command):
    with connect() as db:
        # One local notebook shares one daily budget. Serialize its check and insert.
        db.execute("SELECT pg_advisory_xact_lock(43170)")
        old = db.execute("SELECT * FROM entries WHERE id=%s", (cmd.id,)).fetchone()
        if old:
            if old["original"] != cmd.text or (cmd.kind and (cmd.kind != old["tool"] or cmd.when != old["due"])):
                raise HTTPException(409, "请求编号已使用")
            return dict(tool=old["tool"], body=old["body"], ids=[cmd.id])
        if cmd.kind:
            tool, body, due = cmd.kind, cmd.text.strip(), cmd.when
            if not body:
                raise HTTPException(422, "先写点内容吧")
            if tool == "create_reminder":
                if not due or not due.tzinfo or due <= datetime.now(timezone.utc):
                    raise HTTPException(422, "请选择未来的提醒时间")
            elif due:
                raise HTTPException(422, "只有提醒需要设置时间")
        else:
            tool, body, due = plan(cmd.text)
        if tool == "search_notes":
            rows = db.execute("SELECT id FROM entries WHERE strpos(lower(original),lower(%s))>0", (body,))
        elif tool == "get_todos":
            rows = db.execute("SELECT id FROM entries WHERE tool='create_todo' AND NOT done")
        else:
            if remaining(db) <= 0:
                raise HTTPException(429, "今天的记录次数已用完，仍可查看和搜索")
            rows = db.execute("""INSERT INTO entries(id,tool,body,original,due)
                VALUES(%s,%s,%s,%s,%s) RETURNING id""", (cmd.id, tool, body, cmd.text, due))
        return dict(tool=tool, body=body, ids=[r["id"] for r in rows])


class Change(BaseModel):
    done: bool


@app.put("/api/items/{item}")
def change(item: UUID, data: Change):
    with connect() as db:
        if not db.execute("UPDATE entries SET done=%s WHERE id=%s AND tool!='note'", (data.done, item)).rowcount:
            raise HTTPException(404, "找不到任务")
    return {"done": data.done}


app.mount("/", StaticFiles(directory="dist", html=True, check_dir=False))
