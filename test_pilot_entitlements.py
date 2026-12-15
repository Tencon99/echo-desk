"""Isolated pilot entitlement contract, tenancy, migration and quota regression."""
import os
from uuid import uuid4

import pgserver
import psycopg
import pytest
from fastapi.testclient import TestClient
from psycopg.rows import dict_row

pytestmark = pytest.mark.skipif(os.getenv("ECHO_PILOT") != "1", reason="独立试点额度测试")
BASE_URL = "https://testserver"
ORIGIN = {"Origin": BASE_URL}
ADMIN = "isolated-plan-admin-test-credential"


def test_free_and_pro_same_login_quota(tmp_path, monkeypatch):
    import app as project
    monkeypatch.setenv("ECHO_DATA", str(tmp_path / "pilot"))
    monkeypatch.setenv("ECHO_ADMIN_TOKEN", ADMIN)
    monkeypatch.setattr("agent_runner.request_model", lambda messages: {"content": "已整理测试便签。"})
    with TestClient(project.app, base_url=BASE_URL) as operator:
        admin = {**ORIGIN, "Authorization": "Bearer " + ADMIN}
        a, b, mirror = (TestClient(project.app, base_url=BASE_URL) for _ in range(3))
        def redeem(client, label):
            invite = operator.post("/api/admin/pilot-invite", headers=admin, json={"label": label})
            r = client.post("/api/pilot/redeem", headers=ORIGIN, json={"display_name": label,
                             "code": invite.json()["code"]})
            assert r.status_code == 200, r.text
            return r.json()

        first, second = redeem(a, "甲"), redeem(b, "乙")
        for account in (first, second):
            assert account["plan"] == "free" and account["ai_daily_limit"] == 10
        assert mirror.post("/api/pilot/login", headers=ORIGIN,
                           json={"recovery_key": first["recovery_key"]}).json()["plan"] == "free"
        plan = "/api/admin/pilot-plan"
        target = {**admin, "X-Echo-Account":first["id"]}
        assert a.post(plan, headers={**ORIGIN, "X-Echo-Account":first["id"]}, json={"plan":"pro"}).status_code == 401
        assert operator.post(plan, headers=target, json={"plan":"pro", "pro_daily_limit":100}).status_code == 422

        for _ in range(10):
            r = a.post("/api/agent/execute", headers=ORIGIN, json={"id":str(uuid4()), "text":"隔离样本"})
            assert r.status_code == 200, r.text
        payload = {"id":str(uuid4()), "text":"不限次数测试"}
        assert a.post("/api/agent/execute", headers=ORIGIN, json=payload).status_code == 429
        switched = operator.post(plan, headers=target, json={"plan":"pro"})
        assert switched.status_code == 200, switched.text
        assert switched.json()["ai_daily_limit"] is None
        assert a.get("/api/pilot/me").json()["plan"] == "pro"
        assert mirror.get("/api/agent/quota").json() == {"plan":"pro","base":None,"remaining":None}
        assert a.get("/api/state").json()["left"] is None
        assert b.get("/api/agent/quota").json() == {"plan":"free","base":10,"remaining":10}
        assert operator.get("/api/admin/accounts",headers=admin).json()["accounts"][0]["plan"] == "pro"
        assert operator.post("/api/admin/agent-quota",headers=target,json={
            "id":str(uuid4()),"action":"grant","amount":1,"reason":"隔离测试"}).status_code == 409
        for _ in range(2):
            r = a.post("/api/agent/execute", headers=ORIGIN, json=payload)
            assert r.status_code == 200, r.text
            assert r.json()["remaining"] is None
        assert len(a.get("/api/state").json()["entries"]) == 11
        assert b.get("/api/state").json()["entries"] == []
        assert operator.post(plan, headers=target, json={"plan":"free"}).status_code == 200
        assert mirror.get("/api/agent/quota").json() == {"plan":"free","base":10,"remaining":0}
        assert a.post("/api/agent/execute", headers=ORIGIN,
                      json={"id":str(uuid4()), "text":"降级后不额外发放额度"}).status_code == 429


def test_plan_migration_keeps_prior_accounts(tmp_path):
    from pilot_auth import init_registry
    folder = tmp_path / "legacy"
    folder.mkdir(mode=0o700)
    server = pgserver.get_server(folder)
    account = uuid4()
    try:
        with psycopg.connect(server.get_uri(), row_factory=dict_row) as db:
            db.execute("""CREATE TABLE public.pilot_accounts (
                id uuid PRIMARY KEY, display_name text NOT NULL, schema_name text NOT NULL UNIQUE,
                recovery_hash text UNIQUE NOT NULL, created_at timestamptz NOT NULL DEFAULT now())""")
            db.execute("INSERT INTO public.pilot_accounts(id,display_name,schema_name,recovery_hash) VALUES(%s,%s,%s,%s)",
                       (account,"测试保留",f"pilot_{account.hex}","isolated-legacy-digest"))
            init_registry(db)
            init_registry(db)
            assert db.execute("SELECT id,display_name,plan FROM public.pilot_accounts").fetchone() == {
                "id":account,"display_name":"测试保留","plan":"free"}
    finally:
        server.cleanup()
