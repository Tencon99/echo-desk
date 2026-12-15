"""Real loopback server, two user sessions and SSE; no live service or provider."""
import json
import os
import queue
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from uuid import uuid4

import requests

ROOT = Path(__file__).resolve().parent.parent


def receive(stream, output):
    try:
        for line in stream.iter_lines(chunk_size=1):
            if line.startswith(b"data:"):
                output.put(json.loads(line[5:])["remaining"])
    except requests.RequestException:
        pass


def test():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    with tempfile.TemporaryDirectory(prefix="echo-pilot-e2e-") as path, tempfile.TemporaryFile() as log:
        token = "test-" + uuid4().hex
        admin = {"Authorization": f"Bearer {token}", "Origin": origin}
        local = {"Origin": origin}
        env = {**os.environ, "ECHO_DATA": path + "/db", "ECHO_PILOT": "1",
               "ECHO_PILOT_LOCAL_HTTP": "1", "ECHO_ADMIN_TOKEN": token}
        p = subprocess.Popen([sys.executable, "-m", "uvicorn", "app:app", "--host", "127.0.0.1",
                              "--port", str(port), "--no-access-log"], cwd=ROOT, env=env, stdout=log, stderr=log)
        streams = []
        try:
            for _ in range(100):
                try:
                    if requests.get(origin + "/api/pilot/me", timeout=.3).status_code == 401:
                        break
                except requests.RequestException:
                    pass
                time.sleep(.1)
            else:
                raise AssertionError("试点服务未启动")
            ids, sessions, queues = [], [], []
            for name in ["验收 A", "验收 B"]:
                r = requests.post(origin + "/api/admin/pilot-invite", headers=admin, json={"label": name}, timeout=4)
                r.raise_for_status()
                session = requests.Session()
                r = session.post(origin + "/api/pilot/redeem", headers=local,
                                 json={"code": r.json()["code"], "display_name": name}, timeout=4)
                r.raise_for_status()
                ids.append(r.json()["id"])
                sessions.append(session)
                stream = session.get(origin + "/api/agent/quota/events", stream=True, timeout=(3, 15))
                stream.raise_for_status()
                streams.append(stream)
                values = queue.Queue()
                queues.append(values)
                threading.Thread(target=receive, args=(stream, values), daemon=True).start()
            assert [q.get(timeout=4) for q in queues] == [10, 10]

            def send(action, **fields):
                r = requests.post(origin + "/api/admin/agent-quota",
                                  headers={**admin, "X-Echo-Account": ids[0]},
                                  json={"id": str(uuid4()), "action": action, "reason": "独立推送测试", **fields}, timeout=4)
                r.raise_for_status()

            send("grant", amount=5)
            assert queues[0].get(timeout=5) == 15
            send("reset")
            assert queues[0].get(timeout=5) == 10
            assert queues[1].empty()
            assert sessions[1].get(origin + "/api/agent/quota", timeout=4).json()["remaining"] == 10
            print("PASS：真实 SSE，A 10 → 15 → 10，B 保持 10、无跨账户推送")
        finally:
            p.terminate()
            try:
                p.wait(timeout=6)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
            for stream in streams:
                stream.close()


if __name__ == "__main__":
    test()
