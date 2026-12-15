"""Explicitly enabled operator surface for the local Echo Desk MVP."""
from hmac import compare_digest
import os
import re
from pathlib import Path
from uuid import UUID
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field

from dotenv import dotenv_values
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse

FILES = Path(__file__).resolve().parent / "admin-dist"
HEADERS = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
}
KEYS = re.compile(r"api.?key|secret|^authorization$|^cookie$|^password$|^token$|^headers$|^messages$|^prompt$|^reasoning(?:_content)?$|^chain_of_thought$", re.I)
TOKEN = re.compile(r"\b(?:sk-[\w-]{12,}|github_pat_[\w]+|Bearer [A-Za-z0-9._~-]{8,})\b", re.I)
TEXT_CREDS = re.compile(r"""((?:api.?key|authorization|password|secret|access_token)\s*[=:]\s*["']?)[^\s"',}]+""", re.I)


def redact(value, depth=0):
    if depth > 7:
        return "…"
    if isinstance(value, str):
        return TEXT_CREDS.sub(r"\1[已隐藏]", TOKEN.sub("[已隐藏]", value[:4000]))
    if isinstance(value, list):
        return [redact(x, depth+1) for x in value[:30]]
    if isinstance(value, dict):
        return {key: ("[已隐藏]" if KEYS.search(key) else redact(val, depth+1))
                for key,val in list(value.items())[:60]}
    return value


def authorized(req, *, data=False):
    secret = os.getenv("ECHO_ADMIN_TOKEN") or dotenv_values(".env.local", interpolate=False).get("ECHO_ADMIN_TOKEN")
    if not secret or len(secret) < 24 or not req.client or req.client.host not in {"127.0.0.1", "::1", "testclient"}:
        raise HTTPException(404, "页面未启用", headers=HEADERS)
    # A browser on another site may not read or invoke this surface.
    origin = req.headers.get("origin")
    if origin and origin != str(req.base_url).rstrip("/"):
        raise HTTPException(403, "仅允许本机后台访问", headers=HEADERS)
    if data:
        supplied = req.headers.get("authorization", "")
        if len(supplied) > 512 or not compare_digest(supplied.encode(), ("Bearer "+secret).encode()):
            raise HTTPException(401, "请输入正确的后台访问口令", headers=HEADERS)


class QuotaAdjustment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    action: Literal["grant", "reset"]
    amount: int | None = Field(default=None, strict=True, ge=1, le=25)
    reason: str = Field(min_length=1, max_length=150)


def quota_operator(req: Request):
    authorized(req,data=True)


def make_admin_router(connect, *, pilot_accounts=None, pilot_connect=None, pilot_invite=None):
    router = APIRouter()

    # 先认证，再选库；缺少用户时不能回落到公共库。
    if (pilot_accounts is None) != (pilot_connect is None):
        raise ValueError("试点后台需要账号和隔离库")

    def select_db(req):
        if pilot_connect is None:
            return connect()
        try:
            account = UUID(req.headers.get("x-echo-account", ""))
        except ValueError as exc:
            raise HTTPException(422, "请先选择用户", headers=HEADERS) from exc
        return pilot_connect(account)

    @router.get("/api/admin/accounts", include_in_schema=False)
    def accounts(req: Request):
        authorized(req, data=True)
        from pilot_auth import entitlement
        rows = pilot_accounts() if pilot_accounts else []
        return JSONResponse({
            "pilot": pilot_accounts is not None,
            "accounts": [{"id": str(row["id"]), "display_name": row["display_name"], **entitlement(row)} for row in rows],
        }, headers=HEADERS)

    @router.get("/admin/agent", include_in_schema=False)
    def index(req:Request):
        authorized(req)
        file=FILES/"index.html"
        if not file.is_file():
            raise HTTPException(503, "请先构建管理页面", headers=HEADERS)
        return FileResponse(file, headers=HEADERS)

    @router.get("/admin/agent-assets/{name}",include_in_schema=False)
    def assets(name:str, req:Request):
        authorized(req)
        if name not in {"agent-admin.js","agent-admin.css"} or not (FILES/name).is_file():
            raise HTTPException(404, headers=HEADERS)
        return FileResponse(FILES/name,headers=HEADERS)

    @router.get("/api/admin/agent-runs",include_in_schema=False)
    def runs(req:Request):
        authorized(req,data=True)
        with select_db(req) as db:
            rows=db.execute("""SELECT id,state,observed_at, lease<now() AS expired,
                result->'metrics' AS metrics FROM agent_runs
                ORDER BY observed_at DESC LIMIT 40""").fetchall()
        return JSONResponse({"runs":[{"id":str(r["id"]),
            "state":"expired" if r["state"]=="running" and r["expired"] else r["state"],
            "updated_at":r["observed_at"].isoformat() if r["observed_at"] else None,
            "metrics":redact(r["metrics"])} for r in rows]},headers=HEADERS)

    @router.get("/api/admin/agent-runs/{run_id}",include_in_schema=False)
    def detail(run_id:UUID,req:Request):
        authorized(req,data=True)
        with select_db(req) as db:
            row=db.execute("SELECT state,progress,result,lease<now() AS expired FROM agent_runs WHERE id=%s",(run_id,)).fetchone()
        if not row:
            raise HTTPException(404,"找不到执行记录",headers=HEADERS)
        obj=row["result"] or {}
        data={k:obj[k] for k in ("events","metrics","request","summary") if k in obj}
        if not data: data["events"]=row["progress"] or []
        return JSONResponse(redact({"state":"expired" if row["state"]=="running" and row["expired"] else row["state"],**data}),headers=HEADERS)

    def public_quota(db, quota_view):
        quota = quota_view(db)
        if pilot_accounts is None:
            quota.pop("plan", None)
        return quota

    @router.get("/api/admin/agent-quota", include_in_schema=False, dependencies=[Depends(quota_operator)])
    def read_quota(req: Request):
        from agent_runner import admin_history, quota_view
        with select_db(req) as db:
            return JSONResponse({**public_quota(db, quota_view), "history": admin_history(db)}, headers=HEADERS)

    @router.post("/api/admin/agent-quota", include_in_schema=False, dependencies=[Depends(quota_operator)])
    def write_quota(payload: QuotaAdjustment, req: Request):
        from agent_runner import adjust_quota, admin_history, quota_view
        reason = payload.reason.strip()
        if not reason or (payload.action=="grant")!=(payload.amount is not None):
            raise HTTPException(422, "请输入调整原因，补发时填写 1–25 次", headers=HEADERS)
        with select_db(req) as db:
            try:
                adjust_quota(db,payload.id,payload.action,payload.amount,reason)
            except HTTPException as exc:
                raise HTTPException(exc.status_code,exc.detail,headers=HEADERS) from exc
            return JSONResponse({**public_quota(db, quota_view), "history": admin_history(db)}, headers=HEADERS)

    return router
