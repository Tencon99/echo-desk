from concurrent.futures import ThreadPoolExecutor
import pgserver
import psycopg
import pytest
from psycopg import sql
from fastapi import FastAPI
from fastapi.testclient import TestClient

from pilot_auth import create_invite, init_registry, list_accounts, pilot_router


@pytest.fixture
def pilot(tmp_path):
    server=pgserver.get_server(tmp_path)
    def conn():
        return psycopg.connect(server.get_uri())
    def schema(db,name):
        db.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(name)))
    with conn() as db:
        init_registry(db)
    app=FastAPI()
    app.include_router(pilot_router(conn,schema))
    try:
        yield app, conn
    finally:
        server.cleanup()


def test_pilot_redeem_login_logout(pilot):
    app,conn=pilot
    invite=create_invite(conn,"first")
    with TestClient(app,base_url="https://testserver") as c:
        assert c.get('/api/pilot/me').status_code==401
        result=c.post('/api/pilot/redeem',json={"code":invite["code"],"display_name":"Pilot"})
        assert result.status_code==200
        cookie=result.headers["set-cookie"].lower()
        assert all(x in cookie for x in ("secure","httponly","samesite=strict"))
        key=result.json()["recovery_key"]
        assert c.get('/api/pilot/me').json()["display_name"]=="Pilot"
        assert c.post('/api/pilot/logout').status_code==200
        assert c.get('/api/pilot/me').status_code==401
        assert c.post('/api/pilot/login',json={"recovery_key":key}).status_code==200
        assert c.get('/api/pilot/me').json()["display_name"]=="Pilot"
        assert "recovery_hash" not in list_accounts(conn)[0]


def test_pilot_expiry_and_atomic_redeem(pilot):
    app,conn=pilot
    invite=create_invite(conn,"concurrent")
    expired=create_invite(conn,"expired")
    with conn() as db:
        db.execute("UPDATE public.pilot_invites SET expires_at=now()-interval '1 second' WHERE id=%s",(expired["id"],))
    def redeem(v):
        with TestClient(app,base_url="https://testserver") as c:
            return c.post('/api/pilot/redeem',json={"code":v,"display_name":"Pilot"}).status_code
    assert redeem(expired["code"])==409
    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(redeem,[invite["code"]]*2))==[200,409]


def test_pilot_secure_by_default(pilot,monkeypatch):
    app,conn=pilot
    payload={"code":create_invite(conn,"local")["code"],"display_name":"Pilot"}
    with TestClient(app) as c:
        assert c.post('/api/pilot/redeem',json=payload).status_code==403
        monkeypatch.setenv("ECHO_PILOT_LOCAL_HTTP","1")
        assert c.post('/api/pilot/redeem',json=payload,headers={"Origin":"http://other.example"}).status_code==403
        assert c.post('/api/pilot/redeem',json=payload).status_code==200
