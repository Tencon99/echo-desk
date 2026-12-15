"""独立录音进程：领取任务、转写、整理、提交；没有 HTTP 监听。"""
import argparse
from contextlib import contextmanager
import logging
import os
from pathlib import Path
import re
import signal
from threading import Event, Thread

import pgserver
import psycopg
from psycopg.rows import dict_row
from fastapi import HTTPException

from agent_runner import AgentInput, make_agent_executor
import audio_duration
import audio_jobs as queue
import cloud

LOG = logging.getLogger("echo.audio_worker")
SCHEMA = re.compile(r"public|pilot_[0-9a-f]{32}")


@contextmanager
def heartbeat(connect, job):
    stop = Event()
    def pulse():
        while not stop.wait(queue.LEASE_SECONDS/3):
            try:
                if not queue.extend(connect,job["id"],job["token"]):
                    return
            except psycopg.Error:
                LOG.warning("audio_worker heartbeat_unavailable")
    thread = Thread(target=pulse, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join(timeout=2)


def transcribe_audio(content, account):
    audio_duration.validate(content)
    strategy = os.environ.get("ECHO_ASR", "local").strip().lower()
    if strategy == "cloud":
        return cloud.run_cloud_asr(content, account)
    if strategy == "local":
        return cloud.transcribe(content)
    raise HTTPException(503, "暂时无法转写")


def process(connect, job, account):
    id, token = job["id"], job["token"]
    phase = "summary" if job["transcript"] else "transcription"
    def fence(db):
        queue.assert_owner(db,id,token)
    with heartbeat(connect,job):
        try:
            text = job["transcript"]
            if not text:
                with connect() as db:
                    fence(db)
                    row = db.execute("SELECT audio FROM recordings WHERE id=%s",(id,)).fetchone()
                    content = bytes(row["audio"]) if row else None
                if not content:
                    queue.finish(connect,job,error="audio_unavailable")
                    return
                text = transcribe_audio(content,account)["transcript"].strip()
                if not text:
                    raise HTTPException(422,"未识别到语音")
                if len(text)>16000:
                    queue.finish(connect,job,error="transcript_too_long")
                    return
                # 转写与阶段一起提交。重启时重用不可变转写，不重复调用 ASR。
                with connect() as db:
                    fence(db)
                    row = db.execute("""UPDATE recordings SET transcript=coalesce(transcript,%s)
                        WHERE id=%s RETURNING transcript""",(text,id)).fetchone()
                    if not row:
                        raise queue.LeaseLost()
                    text = row["transcript"]
                    db.execute("UPDATE audio_jobs SET status='summarizing',updated_at=now() WHERE id=%s",(id,))
            phase = "summary"
            make_agent_executor(connect)(AgentInput(id=id,text=text),
                device_only=job["device_only"],recording_only=True,fence=fence,origin="recording")
            queue.finish(connect,job)
        except queue.LeaseLost:
            LOG.info("audio_worker discarded_expired_result")
        except HTTPException as exc:
            try:
                if phase == "summary" and exc.status_code == 429:
                    queue.finish(connect,job,error="quota_exhausted",retryable=True)
                elif exc.status_code in {409,429,502,503,504}:
                    # A dead Agent writer can retain its own 4-minute lease. Wait rather than spin.
                    queue.finish(connect,job,error=phase+"_unavailable",transient=True,retryable=True,
                                 wait=95 if phase=="summary" and exc.status_code==409 else None)
                elif phase == "transcription" and exc.status_code == 422 and exc.detail=="未识别到语音":
                    queue.finish(connect,job,error="no_speech")
                elif phase == "transcription" and exc.status_code == 413:
                    queue.finish(connect,job,error="audio_too_long")
                else:
                    queue.finish(connect,job,error=phase+"_failed")
            except queue.LeaseLost:
                LOG.info("audio_worker discarded_expired_result")
        except psycopg.Error:
            # A database outage cannot be safely recorded; the lease makes the job reclaimable.
            LOG.warning("audio_worker database_unavailable")
        except Exception:
            LOG.warning("audio_worker %s_failed",phase)
            try:
                queue.finish(connect,job,error=phase+"_unavailable",transient=True,retryable=True)
            except queue.LeaseLost:
                LOG.info("audio_worker discarded_expired_result")


def database_connect(uri, schema):
    if not SCHEMA.fullmatch(schema):
        raise ValueError("Invalid isolated workspace schema")
    return psycopg.connect(uri,row_factory=dict_row,connect_timeout=5,
                           options=f"-c timezone=Asia/Shanghai -c search_path={schema},pg_catalog")


def connection_factory(uri, schema):
    return lambda: database_connect(uri,schema)


def run_one(uri, pilot):
    with database_connect(uri,"public") as db:
        # Fail closed if accidental cross-mode configuration targets an existing store.
        registry = db.execute("SELECT to_regclass('public.pilot_accounts') AS name").fetchone()["name"]
        if bool(registry) != pilot:
            raise RuntimeError("Worker mode does not match database")
        if pilot:
            accounts = db.execute("SELECT id,schema_name FROM public.pilot_accounts ORDER BY random()").fetchall()
        else:
            accounts = [{"id":"loopback","schema_name":"public"}]
    for account in accounts:
        connect = connection_factory(uri,account["schema_name"])
        job = queue.claim(connect)
        if job:
            process(connect,job,str(account["id"]))
            return True
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once",action="store_true",help="处理至多一个可执行任务后退出")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO)
    pilot = os.getenv("ECHO_PILOT")=="1"
    folder = Path(os.getenv("ECHO_DATA",".data-pilot" if pilot else ".data")).expanduser().resolve()
    explicit_uri = os.getenv("ECHO_DB_DSN")
    if not explicit_uri and not (folder / "PG_VERSION").is_file():
        parser.error("请先在同一 ECHO_DATA 下启动 API 完成数据库初始化")
    done = Event()
    signal.signal(signal.SIGINT,lambda *_: done.set())
    signal.signal(signal.SIGTERM,lambda *_: done.set())
    # A worker restart must never shut down PostgreSQL, which remains shared with the API.
    server = None
    try:
        if not explicit_uri:
            server = pgserver.get_server(folder,cleanup_mode=None)
        uri = explicit_uri or server.get_uri()
        while not done.is_set():
            ran = False
            try:
                ran = run_one(uri,pilot)
            except psycopg.Error:
                if args.once:
                    raise
                LOG.warning("audio_worker database_unavailable")
            if args.once:
                break
            if not ran:
                done.wait(1)
    finally:
        if server:
            server.cleanup()


if __name__ == "__main__":
    main()
