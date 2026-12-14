"""Serve the existing application using one OS-assigned loopback port."""
from pathlib import Path
import socket
import sys
import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    sock.listen()
    print(sock.getsockname()[1], flush=True)
    uvicorn.Server(uvicorn.Config("app:app", access_log=False)).run(sockets=[sock])
