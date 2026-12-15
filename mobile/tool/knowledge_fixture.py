"""Loopback-only sample source for the iOS integration test. Run on a test simulator."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess
import sys

device, dest = sys.argv[1:]
folder = Path(dest).resolve()
folder.mkdir(parents=True, exist_ok=True)
with TemporaryDirectory() as tmp:
    audio = str(Path(tmp) / "sample.aiff")
    subprocess.run(["say","-v","Tingting","-o",audio,"周五下午三点开会，确认产品方案，请记得带上电脑。"],check=True)
    pcm = subprocess.check_output(["ffmpeg","-v","error","-i",audio,"-ar","16000","-ac","1","-f","s16le","pipe:1"])


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.headers.get("Origin") or self.headers.get("Host") != "127.0.0.1:18791":
            return self.send_error(403)
        name = self.path[1:]
        if name == "sample":
            data = pcm
        elif name in ("answer","source","preview","saved","live","pause"):
            subprocess.run(["xcrun","simctl","io",device,"screenshot",str(folder / (name+".png"))],check=True)
            data = b"ok"
        else:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Length",str(len(data)))
        self.end_headers()
        self.wfile.write(data)


HTTPServer(("127.0.0.1",18791),Fixture).serve_forever()
