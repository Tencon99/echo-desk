"""Serve the existing application using one OS-assigned loopback port."""
from pathlib import Path
import os
import socket
import sys
import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
with socket.socket() as sock:
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    port = int(os.getenv("ECHO_SIM_PORT", "0"))
    if not (port == 0 or 18000 <= port <= 18999):
        raise SystemExit("联调端口须在 18000–18999 内，或使用自动端口")
    sock.bind(("127.0.0.1", port))
    sock.listen()
    print(sock.getsockname()[1], flush=True)
    uvicorn.Server(uvicorn.Config("app:app", access_log=False)).run(sockets=[sock])
