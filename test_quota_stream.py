import asyncio

from fastapi import FastAPI
from fastapi.testclient import TestClient

from agent_runner import make_agent_router, quota_updates


class Request:
    stop = False

    async def is_disconnected(self):
        return self.stop


def test_stream_emits_snapshot_delta_and_heartbeat_then_closes():
    async def run():
        req = Request()
        states = iter([{"remaining": 10}, {"remaining": 8}, {"remaining": 8}])
        updates = quota_updates(req, lambda: next(states), {"remaining": 10}, poll=0, heartbeat=0)
        assert await anext(updates) == 'data: {"remaining": 10}\n\n'
        assert await anext(updates) == ': keepalive\n\n'
        assert await anext(updates) == 'data: {"remaining": 8}\n\n'
        assert await anext(updates) == ': keepalive\n\n'
        req.stop = True
        assert await anext(updates, None) is None
    asyncio.run(run())


def test_quota_sse_rejects_cross_site_before_opening_db():
    app = FastAPI()
    def no_db():
        raise AssertionError("cross-site request must not open a database")
    app.include_router(make_agent_router(no_db))
    c = TestClient(app)
    route = '/api/agent/quota/events'
    assert c.get(route, headers={"Sec-Fetch-Site":"cross-site"}).status_code == 403
    assert c.get(route, headers={"Origin":"https://outside.example"}).status_code == 403
