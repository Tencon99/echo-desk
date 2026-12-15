from datetime import datetime, timezone
from typing import Literal
from contextlib import asynccontextmanager
from contextvars import ContextVar
from pathlib import Path
import re
from uuid import UUID
import os

import pgserver
import psycopg
from psycopg.rows import dict_row
from psycopg import sql
from fastapi import FastAPI, HTTPException, Request
from fastapi.staticfiles import StaticFiles
from starlette.responses import JSONResponse
from starlette.concurrency import run_in_threadpool
from starlette.middleware.trustedhost import TrustedHostMiddleware
from pydantic import BaseModel, Field

from planner import plan
import notes
import recordings
import audio_jobs
from cloud import router
from agent_runner import init_agent, left, make_agent_router
from related import make_router
from agent_admin import make_admin_router


PILOT_ENABLED = os.getenv("ECHO_PILOT") == "1"
PILOT_SCHEMA = re.compile(r"^pilot_[0-9a-f]{32}$")
account_scope = ContextVar("echo_pilot_account", default=None)
DEVICE_WRITES = re.compile(r"^/api/recordings/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:/transcript)?$", re.I)
DEVICE_JOB = re.compile(r"^/api/recordings/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/processing$", re.I)
DEVICE_CALLS = {("POST","/api/device/status"), ("POST","/api/audio"),
                ("POST","/api/agent/execute"), ("GET","/api/agent/quota")}



def connect_public():
    return psycopg.connect(app.state.uri, row_factory=dict_row,
                           options="-c timezone=Asia/Shanghai -c search_path=public,pg_catalog")


def scoped_connection(schema):
    # 不接受来自客户端的 schema 名；只使用数据库注册并校验过的账户范围。
    if not PILOT_SCHEMA.fullmatch(schema):
        raise HTTPException(403, "无效的账户范围")
    return psycopg.connect(app.state.uri, row_factory=dict_row,
                           options=f"-c timezone=Asia/Shanghai -c search_path={schema},pg_catalog")


def connect():
    if not PILOT_ENABLED:
        return connect_public()
    account = account_scope.get()
    if account is None:
        raise HTTPException(401, "请先登录试用账户")
    return scoped_connection(account["schema_name"])


def initialize_workspace(db):
    db.execute("""CREATE TABLE IF NOT EXISTS entries (
        id uuid PRIMARY KEY, tool text NOT NULL, body text NOT NULL, original text NOT NULL,
        created timestamptz DEFAULT now(), due timestamptz, done boolean DEFAULT false)""")
    init_agent(db)
    notes.init_notes(db)
    recordings.init_recordings(db)
    audio_jobs.init_jobs(db)


def provision_pilot_schema(db, schema):
    if not PILOT_SCHEMA.fullmatch(schema):
        raise ValueError("invalid schema")
    db.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
    db.execute(sql.SQL("SET LOCAL search_path TO {}, pg_catalog").format(sql.Identifier(schema)))
    initialize_workspace(db)
    db.execute("SET LOCAL search_path TO public, pg_catalog")


class PilotBoundary:
    """每个 HTTP 请求只进入一个账户数据域；SSE 在响应关闭前保留相同身份。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        rq = Request(scope, receive=receive)
        path = rq.url.path
        async def no_store(event):
            if event["type"] == "http.response.start":
                headers=[(k,v) for k,v in event.get("headers",[]) if k.lower()!=b"cache-control"]
                event = {**event,"headers":[*headers,(b"cache-control",b"private, no-store")]}
            await send(event)
        # 管理入口只接受本机 Host 和独立管理员口令，不能用普通会话进入。
        if path.startswith("/admin/") or path.startswith("/api/admin/"):
            if rq.url.hostname not in {"127.0.0.1", "localhost", "testserver"}:
                return await JSONResponse({"detail":"页面未启用"},status_code=404)(scope,receive,no_store)
            return await self.app(scope, receive, no_store)
        if path.startswith("/api/pilot/"):
            return await self.app(scope, receive, no_store)
        if not path.startswith("/api/"):
            return await self.app(scope, receive, send)
        if rq.headers.get("sec-fetch-site") == "cross-site":
            return await JSONResponse({"detail":"不允许跨站读取笔记"}, status_code=403)(scope, receive, no_store)
        device_key = rq.headers.get("x-echo-device-key")
        if device_key is not None:
            # 专用设备凭据仅用于收音链路，不可读笔记、管理配额或操作网页登录。
            if (rq.method,path) not in DEVICE_CALLS and not (
                (rq.method=="PUT" and DEVICE_WRITES.fullmatch(path)) or
                (rq.method in {"GET","POST"} and DEVICE_JOB.fullmatch(path))
            ):
                return await JSONResponse({"detail":"设备凭据不能调用此接口"},status_code=403)(scope,receive,no_store)
            try:
                account = await run_in_threadpool(resolve_device, rq, connect_public)
            except HTTPException as e:
                return await JSONResponse({"detail":e.detail},status_code=e.status_code)(scope,receive,no_store)
            rq.state.echo_device = True
        else:
            if rq.method not in {"GET","HEAD","OPTIONS"} and rq.headers.get("origin") != str(rq.base_url).rstrip("/"):
                return await JSONResponse({"detail":"请从回响网页发起请求"},status_code=403)(scope,receive,no_store)
            account = await run_in_threadpool(resolve_session, rq, connect_public)
        if not account:
            return await JSONResponse({"detail":"请先登录或绑定设备"},status_code=401)(scope,receive,no_store)
        expected_account = rq.headers.get("x-echo-account")
        if expected_account is not None and expected_account != str(account["id"]):
            return await JSONResponse({"detail":"账户已切换，请重新打开这条便签"},status_code=401)(scope,receive,no_store)
        rq.state.echo_account = account
        bound = account_scope.set(account)
        try:
            return await self.app(scope, receive, no_store)
        finally:
            account_scope.reset(bound)


@asynccontextmanager
async def lifespan(app):
    folder = Path(os.getenv("ECHO_DATA", ".data-pilot" if PILOT_ENABLED else ".data")).resolve()
    folder.mkdir(mode=0o700, exist_ok=True)
    server = pgserver.get_server(folder)
    app.state.uri = server.get_uri()
    try:
        with connect_public() as db:
            if PILOT_ENABLED:
                if db.execute("SELECT to_regclass('public.entries') AS legacy").fetchone()["legacy"] is not None:
                    raise RuntimeError("试点模式不可复用单用户数据目录")
                init_registry(db)
                init_devices(db)
                schemas = db.execute("SELECT schema_name FROM public.pilot_accounts").fetchall()
                for row in schemas:
                    schema = row["schema_name"]
                    if not PILOT_SCHEMA.fullmatch(schema):
                        raise RuntimeError("无效的试点数据范围")
                    db.execute(sql.SQL("SET LOCAL search_path TO {}, pg_catalog").format(sql.Identifier(schema)))
                    recordings.migrate_recording_deletions(db)
                    audio_jobs.init_jobs(db)
                db.execute("SET LOCAL search_path TO public, pg_catalog")

            else:
                if db.execute("SELECT to_regclass('public.pilot_accounts') AS pilot").fetchone()["pilot"] is not None:
                    raise RuntimeError("单用户模式不可复用试点数据目录")
                initialize_workspace(db)
        yield
    finally:
        server.cleanup()


app = FastAPI(lifespan=lifespan)
app.include_router(router)
app.include_router(recordings.routes(connect, pilot=PILOT_ENABLED))
app.include_router(audio_jobs.routes(connect))
app.include_router(notes.routes(connect))
app.include_router(make_agent_router(connect, pilot=PILOT_ENABLED))
if PILOT_ENABLED:
    from pilot_auth import init_registry, pilot_router, resolve_session, list_accounts, get_account, create_invite, PlanAdjustment, set_plan
    from pilot_devices import init_devices, device_router, resolve_device
    app.include_router(pilot_router(connect_public, provision_pilot_schema))
    app.include_router(device_router(connect_public))
    def pilot_admin_connect(user_id):
        account = get_account(connect_public, user_id)
        if not account:
            raise HTTPException(404, "找不到这个试用账户")
        return scoped_connection(account["schema_name"])
    app.include_router(make_admin_router(connect, pilot_accounts=lambda: list_accounts(connect_public), pilot_connect=pilot_admin_connect))
    # 发码仍是管理操作，用户登录不会得到管理员权限。
    @app.post("/api/admin/pilot-invite", include_in_schema=False)
    def admin_invite(request: Request, payload: dict):
        from agent_admin import authorized
        authorized(request, data=True)
        try:
            return create_invite(connect_public, payload.get("label"), ttl_hours=payload.get("ttl_hours",72))
        except ValueError as e:
            raise HTTPException(422,str(e)) from None
    @app.post("/api/admin/pilot-plan", include_in_schema=False)
    def admin_plan(request: Request, payload: PlanAdjustment):
        from agent_admin import authorized, HEADERS
        authorized(request, data=True)
        try:
            account_id = UUID(request.headers.get("x-echo-account", ""))
        except ValueError:
            raise HTTPException(422,"请先选择用户",headers=HEADERS) from None
        return JSONResponse(set_plan(connect_public, account_id, payload), headers=HEADERS)
    app.add_middleware(PilotBoundary)
else:
    app.include_router(make_admin_router(connect))
app.include_router(make_router(connect))
pilot_hosts = ([v.strip() for v in os.getenv("ECHO_PILOT_HOSTS", "").split(",")
                if v.strip() and "*" not in v] if PILOT_ENABLED else [])
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost", "testserver", *pilot_hosts])


class Command(BaseModel):
    id: UUID
    kind: Literal["note", "create_todo", "create_reminder"] | None = None
    when: datetime | None = None
    text: str = Field(min_length=1, max_length=16000)


@app.get("/api/state")
def state():
    with connect() as db:
        return dict(left=left(db), entries=notes.listing(db))


@app.post("/api/run")
def run(cmd: Command):
    with connect() as db:
        # Serialize conflicting manual retries; AI quota is reserved separately.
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
