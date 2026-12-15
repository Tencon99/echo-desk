"""小规模试点：注册表留在 public，笔记数据由调用方建独立 schema。"""
import hashlib
import os
import secrets
from datetime import timedelta
from uuid import UUID, uuid4
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from psycopg.rows import dict_row
from pydantic import BaseModel, ConfigDict, Field

COOKIE = "echo_pilot_session"
SESSION_DAYS = 14
FREE_DAILY_LIMIT = 10


def entitlement(row):
    plan = row["plan"]
    return {"plan":plan, "ai_daily_limit":None if plan == "pro" else FREE_DAILY_LIMIT}


class PlanAdjustment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    plan: Literal["free", "pro"]


def set_plan(connect_public, account_id, payload):
    from agent_runner import QUOTA_LOCK
    with connect_public() as db:
        db.execute(QUOTA_LOCK)
        row = db.execute("""UPDATE public.pilot_accounts SET plan=%s
            WHERE id=%s RETURNING id,display_name,plan""",
            (payload.plan,account_id)).fetchone()
        if not row:
            raise HTTPException(404,"找不到这个试用账户")
    return {"id":str(row["id"]),"display_name":row["display_name"],**entitlement(row)}


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def init_registry(db):
    db.execute("""CREATE TABLE IF NOT EXISTS public.pilot_accounts (
        id uuid PRIMARY KEY, display_name text NOT NULL,
        schema_name text NOT NULL UNIQUE CHECK(schema_name ~ '^pilot_[0-9a-f]{32}$'),
        recovery_hash text UNIQUE NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    )""")
    db.execute("ALTER TABLE public.pilot_accounts ADD COLUMN IF NOT EXISTS plan text NOT NULL DEFAULT 'free' CHECK (plan IN ('free','pro'))")
    db.execute("""CREATE TABLE IF NOT EXISTS public.pilot_invites (
        id uuid PRIMARY KEY, label text NOT NULL, code_hash text NOT NULL UNIQUE,
        expires_at timestamptz NOT NULL, used_by uuid REFERENCES public.pilot_accounts(id)
    )""")
    db.execute("""CREATE TABLE IF NOT EXISTS public.pilot_sessions (
        token_hash text PRIMARY KEY, account_id uuid NOT NULL REFERENCES public.pilot_accounts(id),
        expires_at timestamptz NOT NULL
    )""")


def list_accounts(connect_public):
    with connect_public() as db, db.cursor(row_factory=dict_row) as c:
        return c.execute("""SELECT id,display_name,schema_name,created_at,plan
            FROM public.pilot_accounts ORDER BY created_at,id""").fetchall()


def get_account(connect_public, account_id):
    try:
        account_id = UUID(str(account_id))
    except (ValueError, TypeError):
        return None
    with connect_public() as db, db.cursor(row_factory=dict_row) as c:
        return c.execute("""SELECT id,display_name,schema_name
            FROM public.pilot_accounts WHERE id=%s""",(account_id,)).fetchone()


def create_invite(connect_public, label, ttl_hours=72):
    if not isinstance(ttl_hours,int) or not 1 <= ttl_hours <= 168:
        raise ValueError("邀请码有效期须为 1–168 小时")
    if not isinstance(label,str) or not 1 <= len(label.strip()) <= 100:
        raise ValueError("请填写邀请备注")
    invite, code = uuid4(), secrets.token_urlsafe(32)
    with connect_public() as db, db.cursor(row_factory=dict_row) as c:
        row=c.execute("""INSERT INTO public.pilot_invites(id,label,code_hash,expires_at)
            VALUES(%s,%s,%s,now()+%s) RETURNING expires_at""",
            (invite,label.strip(),digest(code),timedelta(hours=ttl_hours))).fetchone()
    return {"id":invite,"code":code,**row}


def resolve_session(request,connect_public):
    token=request.cookies.get(COOKIE,"")
    if not 32 <= len(token) <= 100:
        return None
    with connect_public() as db, db.cursor(row_factory=dict_row) as c:
        return c.execute("""SELECT a.id,a.display_name,a.schema_name,a.plan
            FROM public.pilot_sessions s JOIN public.pilot_accounts a ON a.id=s.account_id
            WHERE s.token_hash=%s AND s.expires_at>now()""",(digest(token),)).fetchone()


def write_policy(req):
    origin=req.headers.get("origin")
    if req.headers.get("sec-fetch-site")=="cross-site" or (origin and origin!=str(req.base_url).rstrip("/")):
        raise HTTPException(403,"请从本页操作")
    if req.url.scheme=="https":
        return True
    if (os.getenv("ECHO_PILOT_LOCAL_HTTP")=="1" and req.client and
            req.client.host in {"127.0.0.1","::1","testclient"} and
            req.url.hostname in {"127.0.0.1","::1","localhost","testserver"}):
        return False
    raise HTTPException(403,"试点账户需要 HTTPS")


def issue_session(db, response, account_id, secure):
    token = secrets.token_urlsafe(32)
    db.execute("""INSERT INTO public.pilot_sessions(token_hash,account_id,expires_at)
        VALUES(%s,%s,now()+%s)""",(digest(token),account_id,timedelta(days=SESSION_DAYS)))
    response.set_cookie(COOKIE,token,max_age=86400*SESSION_DAYS,httponly=True,secure=secure,samesite="strict")
    response.headers["Cache-Control"]="no-store"


class Redeem(BaseModel):
    code: str = Field(min_length=32,max_length=100)
    display_name: str = Field(min_length=1,max_length=60)


class Login(BaseModel):
    recovery_key: str = Field(min_length=32,max_length=100)


def pilot_router(connect_public, provision_schema):
    router=APIRouter(prefix="/api/pilot")

    @router.post("/redeem")
    def redeem(payload: Redeem, request: Request, response: Response):
        secure=write_policy(request)
        name=payload.display_name.strip()
        if not name:
            raise HTTPException(422,"请输入昵称")
        account_id,recovery=uuid4(),secrets.token_urlsafe(32)
        schema_name="pilot_"+account_id.hex
        with connect_public() as db, db.cursor(row_factory=dict_row) as c:
            # 行锁确保同一个邀请码的两个并发提交只有一个能成功。
            row=c.execute("""SELECT id FROM public.pilot_invites WHERE code_hash=%s
                AND expires_at>now() AND used_by IS NULL FOR UPDATE""",(digest(payload.code),)).fetchone()
            if not row:
                raise HTTPException(409,"邀请码无效、已过期或已使用")
            c.execute("""INSERT INTO public.pilot_accounts(id,display_name,schema_name,recovery_hash)
                VALUES(%s,%s,%s,%s)""",(account_id,name,schema_name,digest(recovery)))
            provision_schema(db,schema_name)
            c.execute("UPDATE public.pilot_invites SET used_by=%s WHERE id=%s",(account_id,row["id"]))
            issue_session(db,response,account_id,secure)
        return {"id":account_id,"display_name":name,"recovery_key":recovery,"plan":"free","ai_daily_limit":FREE_DAILY_LIMIT}

    @router.post("/login")
    def login(payload: Login, request: Request, response: Response):
        secure=write_policy(request)
        with connect_public() as db, db.cursor(row_factory=dict_row) as c:
            row=c.execute("""SELECT id,display_name,plan FROM public.pilot_accounts WHERE recovery_hash=%s""",
                (digest(payload.recovery_key),)).fetchone()
            if not row:
                raise HTTPException(401,"登录密钥不正确")
            issue_session(db,response,row["id"],secure)
        return {"id":row["id"],"display_name":row["display_name"],**entitlement(row)}

    @router.get("/me")
    def me(request:Request,response:Response):
        account=resolve_session(request,connect_public)
        response.headers["Cache-Control"]="no-store"
        if not account:
            raise HTTPException(401,"请先登录",headers={"Cache-Control":"no-store"})
        return {**{key:account[key] for key in ("id","display_name")},**entitlement(account)}

    @router.post("/logout")
    def logout(request:Request,response:Response):
        secure=write_policy(request)
        token=request.cookies.get(COOKIE,"")
        if 32 <= len(token) <= 100:
            with connect_public() as db:
                db.execute("DELETE FROM public.pilot_sessions WHERE token_hash=%s",(digest(token),))
        response.delete_cookie(COOKIE,secure=secure,httponly=True,samesite="strict")
        response.headers["Cache-Control"]="no-store"
        return {"ok":True}
    return router
