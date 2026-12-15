"""录音任务队列：上传与处理分离，任务 UUID 等于录音 UUID。"""
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict

MAX_ATTEMPTS = 4
LEASE_SECONDS = 60
ACTIVE = ("transcribing", "summarizing")


def init_jobs(db):
    db.execute("""CREATE TABLE IF NOT EXISTS audio_jobs (
        id uuid PRIMARY KEY REFERENCES recordings(id) ON DELETE CASCADE,
        device_only boolean NOT NULL,
        status text NOT NULL DEFAULT 'queued'
            CHECK (status IN ('queued','transcribing','summarizing','done','failed')),
        attempts int NOT NULL DEFAULT 0,
        token uuid, lease timestamptz,
        ready_at timestamptz NOT NULL DEFAULT now(),
        error text, retryable boolean NOT NULL DEFAULT false,
        updated_at timestamptz NOT NULL DEFAULT now()
    )""")
    db.execute("""CREATE INDEX IF NOT EXISTS audio_jobs_ready
        ON audio_jobs(ready_at, id) WHERE status='queued'""")
    db.execute("""CREATE INDEX IF NOT EXISTS audio_jobs_recovery
        ON audio_jobs(lease) WHERE status IN ('transcribing','summarizing')""")


class StartJob(BaseModel):
    model_config = ConfigDict(extra="forbid")
    retry: bool = False


class LeaseLost(Exception):
    """当前处理进程已失去任务所有权，不能写回。"""


def assert_owner(db, job_id, token):
    row = db.execute("""SELECT id FROM audio_jobs WHERE id=%s AND token=%s
        AND lease > now() AND status IN ('transcribing','summarizing') FOR UPDATE""",
        (job_id, token)).fetchone()
    if not row:
        raise LeaseLost()


def claim(connect):
    token = uuid4()
    with connect() as db:
        # 若 Agent 已提交而进程在记录完成状态前退出，补齐队列状态，不重复运行。
        db.execute("""UPDATE audio_jobs j SET status='done',token=NULL,lease=NULL,
            error=NULL,retryable=false,updated_at=now()
            FROM agent_runs r WHERE r.id=j.id AND r.state='done'
            AND (j.status='queued' OR (j.status IN ('transcribing','summarizing') AND j.lease<=now()))""")
        # 日志只保留状态。长时间失败或进程反复退出后让用户可以手动重试。
        db.execute("""UPDATE audio_jobs SET status='failed', token=NULL, lease=NULL,
            error='worker_interrupted', retryable=true, updated_at=now()
            WHERE status IN ('transcribing','summarizing') AND lease<=now() AND attempts>=%s""",
            (MAX_ATTEMPTS,))
        return db.execute("""WITH candidate AS (
            SELECT j.id, r.transcript FROM audio_jobs j JOIN recordings r USING(id)
            WHERE attempts<%s AND ((status='queued' AND ready_at<=now())
              OR (status IN ('transcribing','summarizing') AND lease<=now()))
            ORDER BY ready_at,id FOR UPDATE OF j SKIP LOCKED LIMIT 1)
            UPDATE audio_jobs j SET status=CASE WHEN c.transcript IS NULL THEN 'transcribing' ELSE 'summarizing' END,
                token=%s, lease=now()+make_interval(secs=>%s), attempts=attempts+1,
                error=NULL,retryable=false,updated_at=now()
            FROM candidate c WHERE j.id=c.id
            RETURNING j.id,j.token,j.attempts,j.device_only,c.transcript""",
            (MAX_ATTEMPTS, token, LEASE_SECONDS)).fetchone()


def extend(connect, id, token):
    with connect() as db:
        return db.execute("""UPDATE audio_jobs SET lease=now()+make_interval(secs=>%s)
            WHERE id=%s AND token=%s AND lease>now()""",(LEASE_SECONDS,id,token)).rowcount == 1


def finish(connect, job, *, error=None, transient=False, retryable=False, wait=None):
    status = "done" if error is None else "failed"
    delay = 0
    if transient and job["attempts"] < MAX_ATTEMPTS:
        status = "queued"
        delay = wait if wait is not None else 5 * (2 ** (job["attempts"]-1))
    with connect() as db:
        assert_owner(db,job["id"],job["token"])
        db.execute("""UPDATE audio_jobs SET status=%s,error=%s,retryable=%s,
            token=NULL,lease=NULL,ready_at=now()+make_interval(secs=>%s),updated_at=now()
            WHERE id=%s""",(status,error,retryable,delay,job["id"]))


def routes(connect):
    from agent_runner import QUOTA_LOCK, left, quota_updates
    from recordings import lock_recording

    router = APIRouter()

    def view(db, id):
        row = db.execute("""SELECT id,status,error,attempts,retryable,
            EXISTS (SELECT 1 FROM agent_runs r WHERE r.id=j.id AND r.state='done') AS completed
            FROM audio_jobs j WHERE id=%s""",(id,)).fetchone()
        if not row:
            raise HTTPException(404,"找不到录音处理任务")
        completed = row.pop("completed")
        if completed:
            row.update(status="done",error=None,retryable=False)
        return {**row,"id":str(row["id"]),"remaining":left(db)}

    def allowed(request, id, db, *, writing=False):
        device = getattr(request.state,"echo_device",False)
        if request.headers.get("sec-fetch-site") == "cross-site":
            raise HTTPException(403,"请从回响发起录音处理")
        if writing and not device and request.headers.get("x-echo-upload") != "1":
            raise HTTPException(403,"请从回响发起录音处理")
        row = db.execute("""SELECT r.id,b.id IS NOT NULL AS board,b.deleted_at
            FROM recordings r LEFT JOIN board_voice_jobs b USING(id) WHERE r.id=%s""",(id,)).fetchone()
        if not row or row["deleted_at"]:
            raise HTTPException(404,"找不到录音")
        if device and not row["board"]:
            raise HTTPException(403,"设备仅可处理自己的录音")
        return row["board"]

    @router.post("/api/recordings/{rec_id}/processing", status_code=202)
    def start(rec_id: UUID, request: Request, payload: StartJob = StartJob()):
        with connect() as db:
            db.execute(QUOTA_LOCK)
            lock_recording(db,rec_id)
            device = allowed(request,rec_id,db,writing=True)
            db.execute("""INSERT INTO audio_jobs(id,device_only,status)
                VALUES (%s,%s,CASE WHEN EXISTS(SELECT 1 FROM agent_runs WHERE id=%s AND state='done') THEN
                    'done' ELSE 'queued' END) ON CONFLICT(id) DO NOTHING""",(rec_id,device,rec_id))
            if payload.retry:
                db.execute("""UPDATE audio_jobs SET status='queued',attempts=0,error=NULL,
                    retryable=false,ready_at=now(),updated_at=now()
                    WHERE id=%s AND status='failed' AND retryable
                    AND NOT EXISTS(SELECT 1 FROM agent_runs WHERE id=%s AND state='done')""",(rec_id,rec_id))
            return view(db,rec_id)

    @router.get("/api/recordings/{rec_id}/processing")
    def status(rec_id: UUID, request: Request):
        with connect() as db:
            allowed(request,rec_id,db)
            return view(db,rec_id)

    @router.get("/api/recordings/{rec_id}/processing/events")
    async def events(rec_id: UUID, request: Request):
        origin = request.headers.get("origin")
        if origin and origin != str(request.base_url).rstrip("/"):
            raise HTTPException(403,"请从回响查看录音处理")
        def poll():
            with connect() as db:
                allowed(request,rec_id,db)
                return view(db,rec_id)
        initial = await run_in_threadpool(poll)

        async def stream():
            try:
                async for data in quota_updates(request,poll,initial):
                    yield data
            except HTTPException as error:
                if error.status_code != 404:
                    raise
                # 录音在其他终端被删除：正常关闭连接，不再发送过期状态。
        return StreamingResponse(stream(),media_type="text/event-stream",headers={
            "Cache-Control":"no-store","X-Accel-Buffering":"no"})

    return router
