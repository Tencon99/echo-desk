from secrets import token_urlsafe
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pgserver
import psycopg
from psycopg.rows import dict_row

from agent_admin import make_admin_router
from agent_runner import init_agent


def test_admin_quota_and_trace_are_isolated(tmp_path, monkeypatch):
    token = token_urlsafe(32)
    monkeypatch.setenv("ECHO_ADMIN_TOKEN", token)
    first, second, unknown, run, grant = (uuid4() for _ in range(5))
    schemas = {first: "account_first", second: "account_second"}
    server = pgserver.get_server(tmp_path)

    def scoped(account):
        if account not in schemas:
            raise HTTPException(404, "用户不存在")
        return psycopg.connect(server.get_uri(), row_factory=dict_row,
                               options=f"-c search_path={schemas[account]}")

    def fallback():
        raise AssertionError("pilot must never fall back to shared data")

    base = {"Authorization": "Bearer " + token}
    a = {**base, "X-Echo-Account": str(first)}
    b = {**base, "X-Echo-Account": str(second)}
    try:
        with psycopg.connect(server.get_uri()) as db:
            db.execute("create schema account_first")
            db.execute("create schema account_second")
        for account in schemas:
            with scoped(account) as db:
                init_agent(db)
                if account == first:
                    db.execute("""insert into agent_runs
                        (id,digest,run_day,state,token,lease,result)
                        values (%s,'test', '2000-01-01','done',%s,now(),
                        '{"summary":"first only"}')""", (run, uuid4()))
        app = FastAPI()
        app.include_router(make_admin_router(
            fallback, pilot_accounts=lambda: [{"id": uid, "display_name": name, "plan": "free", "secret": "hidden"}
                                              for uid, name in schemas.items()],
            pilot_connect=scoped))
        with TestClient(app) as client:
            q = "/api/admin/agent-quota"
            r = "/api/admin/agent-runs"
            assert client.get("/api/admin/accounts").status_code == 401
            assert client.get("/api/admin/accounts", headers=base).json() == {
                "pilot": True, "accounts": [{"id": str(uid), "display_name": name, "plan": "free", "ai_daily_limit": 10}
                                            for uid, name in schemas.items()]}
            assert client.get(q, headers=base).status_code == 422
            assert client.get(q, headers={**base,"X-Echo-Account":"not-a-uuid"}).status_code == 422
            assert client.get(q, headers={**base,"X-Echo-Account":str(unknown)}).status_code == 404
            assert client.get(f"{r}/{run}", headers=a).json()["summary"] == "first only"
            assert client.get(f"{r}/{run}", headers=b).status_code == 404
            assert client.get(r, headers=b).json() == {"runs": []}
            payload = {"id": str(grant), "action": "grant", "amount": 5, "reason": "试点额度"}
            assert client.post(q, json=payload, headers=a).json()["remaining"] == 15
            assert client.post(q, json=payload, headers=a).json()["remaining"] == 15
            assert client.get(q, headers=b).json()["remaining"] == 10
            assert client.get(q, headers=b).json()["history"] == []
            assert client.post(q, json={"id": str(uuid4()), "action": "reset", "reason": "测试"}, headers=a).json()["remaining"] == 10
    finally:
        server.cleanup()
