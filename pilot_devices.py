"""Account-bound, write-only credentials for the pilot device bridge."""
import re
import secrets
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from psycopg.rows import dict_row
from pydantic import BaseModel, ConfigDict

from pilot_auth import digest, resolve_session, write_policy

DEVICE_HEADER = "x-echo-device-key"
TOKEN_PATTERN = re.compile(r"edk_[A-Za-z0-9_-]{43}\Z")
SECRET_HEADERS = {"Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer"}


def init_devices(db):
    db.execute("""CREATE TABLE IF NOT EXISTS public.pilot_device_bindings (
        account_id uuid PRIMARY KEY REFERENCES public.pilot_accounts(id) ON DELETE CASCADE,
        device_id uuid UNIQUE NOT NULL, token_hash text UNIQUE NOT NULL,
        capture text NOT NULL CHECK (capture IN ('board','mac','hardware')),
        created_at timestamptz NOT NULL DEFAULT now()
    )""")


def resolve_device(request, connect_public):
    token = request.headers.get(DEVICE_HEADER, "")
    if not TOKEN_PATTERN.fullmatch(token):
        return None
    # Device clients do not send Origin. If one is present it must match. HTTPS
    # is mandatory except explicit same-machine lab use from pilot_auth.
    write_policy(request)
    with connect_public() as db, db.cursor(row_factory=dict_row) as c:
        return c.execute("""SELECT a.id,a.display_name,a.schema_name,d.device_id,d.capture
            FROM public.pilot_device_bindings d JOIN public.pilot_accounts a ON a.id=d.account_id
            WHERE d.token_hash=%s""", (digest(token),)).fetchone()


class IssueDevice(BaseModel):
    model_config = ConfigDict(extra="forbid")
    rotate: bool = False
    capture: Literal["board", "mac", "hardware"] = "board"


def device_router(connect_public):
    router = APIRouter(prefix="/api/pilot")

    @router.post("/device-token")
    def issue(payload: IssueDevice, request: Request):
        if not request.headers.get("origin"):
            raise HTTPException(403, "请从试用网页操作", headers=SECRET_HEADERS)
        write_policy(request)
        # Can only issue from a valid session, never from a device credential.
        if getattr(request.state, "echo_device", False) or request.headers.get(DEVICE_HEADER) is not None:
            raise HTTPException(403, "只能在登录后绑定设备", headers=SECRET_HEADERS)
        account = getattr(request.state, "echo_account", None) or resolve_session(request, connect_public)
        if not account:
            raise HTTPException(401, "请先登录", headers=SECRET_HEADERS)
        expected = request.headers.get("x-echo-account")
        if expected is not None and expected != str(account["id"]):
            raise HTTPException(401, "试用账号已切换，请重新绑定", headers=SECRET_HEADERS)
        device_id, token = uuid4(), "edk_" + secrets.token_urlsafe(32)
        with connect_public() as db, db.cursor(row_factory=dict_row) as c:
            # Concurrent first redemptions must issue at most one valid result.
            account_lock = c.execute("SELECT id FROM public.pilot_accounts WHERE id=%s FOR UPDATE",
                (account["id"],)).fetchone()
            if not account_lock:
                raise HTTPException(401, "请先登录", headers=SECRET_HEADERS)
            old = c.execute("SELECT device_id FROM public.pilot_device_bindings WHERE account_id=%s",
                (account["id"],)).fetchone()
            if old and not payload.rotate:
                raise HTTPException(409, "设备已绑定；需明确选择更换设备密钥", headers=SECRET_HEADERS)
            c.execute("""INSERT INTO public.pilot_device_bindings(account_id,device_id,token_hash,capture)
                VALUES(%s,%s,%s,%s) ON CONFLICT(account_id) DO UPDATE SET
                device_id=excluded.device_id, token_hash=excluded.token_hash,
                capture=excluded.capture, created_at=now()""",
                (account["id"],device_id,digest(token),payload.capture))
        return JSONResponse({"device_id":str(device_id),"capture":payload.capture,"token":token},
            status_code=201, headers=SECRET_HEADERS)

    return router
