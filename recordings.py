"""Audio and device state for the loopback-only, single-user application."""
from asyncio import Lock, sleep
from collections import deque
from datetime import datetime
import json
from hmac import compare_digest
import os
import audio_duration
from time import monotonic
from typing import Literal
from uuid import UUID, uuid5

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.encoders import jsonable_encoder
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

MAX_AUDIO = 100 * 1024 ** 2
MIMES = {"audio/webm", "audio/ogg", "audio/mp4", "audio/wav", "audio/mpeg", "audio/aac", "audio/flac", "audio/x-m4a"}


def init_recordings(db):
    db.execute("""CREATE TABLE IF NOT EXISTS recordings (
        id uuid PRIMARY KEY, mime text NOT NULL, audio bytea NOT NULL,
        captured timestamptz NOT NULL, transcript text)""")
    db.execute("""CREATE TABLE IF NOT EXISTS board_voice_jobs (
        id uuid PRIMARY KEY, captured timestamptz NOT NULL, stage text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        CHECK(stage IN ('saving','transcribing','summarizing','saved','error','quota_exhausted')))""")
    migrate_recording_deletions(db)


def migrate_recording_deletions(db):
    # 保留设备任务的删除标记；原文件和生成的便签仍从业务表移除。
    db.execute("ALTER TABLE board_voice_jobs ADD COLUMN IF NOT EXISTS deleted_at timestamptz")
    db.execute("ALTER TABLE recordings ADD COLUMN IF NOT EXISTS source text")
    db.execute("CREATE TABLE IF NOT EXISTS deleted_app_relays (id uuid PRIMARY KEY)")



class Transcript(BaseModel):
    text: str = Field(min_length=1, max_length=16000)


class Signal(BaseModel):
    state: Literal["disconnected", "ready", "waiting", "recording", "saving", "saved", "error", "mic_required", "transcribing", "summarizing", "quota_exhausted"]
    link: Literal["connected", "stale", "disconnected"] | None = None
    recording_id: UUID | None = None
    captured: datetime | None = None


def lock_recording(db, rec_id):
    db.execute("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || %s, 0))", (str(rec_id),))


def routes(connect, pilot=False):
    router = APIRouter()

    def blank_device():
        return {"state": "disconnected", "seen": 0.0, "link": "disconnected", "recent": False,
                "revision": 0, "recording_id": None, "captured": None, "capture": None,
                "transitions": deque(maxlen=128), "lock": Lock()}

    legacy_device = blank_device()
    pilot_devices = {}
    token = "" if pilot else os.getenv("ECHO_BRIDGE_TOKEN", "")

    def device_for(request):
        if not pilot:
            return legacy_device
        account = getattr(request.state, "echo_account", None)
        if not account or not account.get("id"):
            raise HTTPException(401, "请先登录")
        # Never accept a routing identifier from the request body/URL.
        account_key = account["id"]
        device = pilot_devices.get(account_key)
        if device is None:
            device = pilot_devices[account_key] = blank_device()
        return device

    def current_capture(device):
        if pilot:
            return device["capture"]
        if os.getenv("ECHO_BOARD_AUDIO") == "1":
            return "board"
        if os.getenv("ECHO_NATIVE_MAC") == "1":
            return "mac"
        return None

    def guard(request):
        if request.headers.get("x-echo-upload") != "1" or request.headers.get("sec-fetch-site") == "cross-site":
            raise HTTPException(403, "请从本机录音页访问")

    # 将心跳新鲜度与处理任务分开：设备掉线并不表示服务端已经停止转写。
    def snapshot(device):
        valid = monotonic() - device["seen"] < 8
        link = device["link"] if valid else ("stale" if device["recent"] else "disconnected")
        stage = device["state"]
        # The recording job can continue after a board heartbeat goes stale.
        moving = stage in ("saving", "transcribing", "summarizing") and monotonic() - device["seen"] < 480
        return {"enabled": pilot or bool(token),
                "state": stage if valid or moving else "disconnected",
                "connection": link,
                "revision": device["revision"],
                **({"recording_id": str(device["recording_id"]), "captured": device["captured"].isoformat()}
                   if device["recording_id"] and device["captured"] else {}),
                **({"capture": capture} if (capture := current_capture(device)) else {})}

    @router.get("/api/device/status")
    async def status(request: Request):
        return snapshot(device_for(request))

    # 异步生成器：按请求存活时间输出 SSE 文本帧，前端断开即停止。
    async def updates(request, device):
        previous = snapshot(device)
        latest = previous["revision"]
        idle = 0
        # 新订阅先发当前快照；之后状态变化时才用 data 行推送，不重复发 HTTP 请求。
        yield "data: " + json.dumps(previous) + "\n\n"
        while not await request.is_disconnected():
            # Report every transition, even if upload or transcription
            # finishes between successive stream ticks.
            # 补发上次游标以来的状态，避免两次检查之间完成的短阶段被直接跳过。
            for event in tuple(device["transitions"]):
                if event["revision"] > latest:
                    latest, previous, idle = event["revision"], event, 0
                    yield "data: " + json.dumps(event) + "\n\n"
            now = snapshot(device)
            if now != previous:
                yield "data: " + json.dumps(now) + "\n\n"
                latest, previous, idle = now["revision"], now, 0
            elif idle >= 40:
                yield ": keepalive\n\n"
                idle = 0
            idle += 1
            await sleep(.25)

    # SSE 是同一个 HTTP 响应持续向客户端写事件；客户端上报走独立的 POST。
    @router.get("/api/device/events")
    async def events(request: Request):
        if not pilot and not token:
            return Response(status_code=204)
        if request.headers.get("sec-fetch-site") == "cross-site":
            raise HTTPException(403, "只允许本机设备页订阅")
        return StreamingResponse(updates(request, device_for(request)), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    @router.post("/api/device/status")
    # 这是桥接写入端；验证桥接口令再更新，和用户端订阅是两个请求。
    async def set_status(state: Signal, request: Request):
        if pilot:
            if getattr(request.state, "echo_device", None) is not True:
                raise HTTPException(403, "设备密钥无效")
        elif not token or not compare_digest(request.headers.get("x-echo-bridge", ""), token):
            raise HTTPException(403, "无效的仿真桥接")
        device = device_for(request)
        link = state.link or ("disconnected" if state.state == "disconnected" else "connected")
        job_states = ("saving", "transcribing", "summarizing", "saved", "error", "quota_exhausted")
        if bool(state.recording_id) != bool(state.captured) or (
                state.captured and (state.captured.tzinfo is None or state.state not in job_states)):
            raise HTTPException(422, "无效的录音记录")
        async with device["lock"]:
            capture = request.state.echo_account.get("capture") if pilot else None
            changed = (device["capture"] != capture or device["state"] != state.state or device["link"] != link or
                       device["recording_id"] != state.recording_id)
            new_stage = device["state"] != state.state or device["recording_id"] != state.recording_id
            if new_stage and state.recording_id:
                def persist_stage():
                    with connect() as db:
                        if pilot:
                            lock_recording(db, state.recording_id)
                            if db.execute("""SELECT 1 FROM recordings r WHERE r.id=%s
                                AND NOT EXISTS(SELECT 1 FROM board_voice_jobs b WHERE b.id=r.id)""",
                                (state.recording_id,)).fetchone():
                                raise HTTPException(409,"同一录音编号已有其他内容")
                        if db.execute("SELECT 1 FROM board_voice_jobs WHERE id=%s AND deleted_at IS NOT NULL", (state.recording_id,)).fetchone():
                            return False
                        db.execute("""INSERT INTO board_voice_jobs(id,captured,stage) VALUES(%s,%s,%s)
                            ON CONFLICT(id) DO UPDATE SET stage=excluded.stage,updated_at=now()
                            WHERE board_voice_jobs.deleted_at IS NULL AND board_voice_jobs.stage<>excluded.stage""",
                            (state.recording_id, state.captured, state.state))
                        return not db.execute("SELECT 1 FROM board_voice_jobs WHERE id=%s AND deleted_at IS NOT NULL", (state.recording_id,)).fetchone()
                if not await run_in_threadpool(persist_stage):
                    return {"ok": True, "discarded": True}
            device.update(state=state.state, seen=monotonic(), link=link,
                          recording_id=state.recording_id, captured=state.captured, capture=capture,
                          recent=(link != "disconnected"), revision=device["revision"] + int(changed))
            if changed:
                device["transitions"].append(snapshot(device))
        return {"ok": True}

    @router.get("/api/voice-notes")
    def voice_notes(request: Request):
        guard(request)
        with connect() as db:
            rows = db.execute("""SELECT coalesce(j.id,r.id) AS id, r.mime,
                coalesce(j.captured,r.captured) AS captured, r.id IS NOT NULL AS audio_available,
                j.id IS NOT NULL AS from_device, r.source,
                r.transcript, a.result->>'summary' AS summary, a.result->'todos' AS todos,
                CASE WHEN a.id IS NOT NULL THEN 'saved'
                     WHEN q.status='queued' THEN 'queued'
                     WHEN q.status IN ('transcribing','summarizing') THEN q.status
                     WHEN q.status='done' THEN 'saved'
                     WHEN q.status='failed' AND q.error='quota_exhausted' THEN 'quota_exhausted'
                     WHEN q.status='failed' THEN 'error'
                     WHEN j.stage IN ('saving','transcribing','summarizing')
                        AND j.updated_at < now()-interval '5 minutes' THEN 'error'
                     ELSE coalesce(j.stage,'saved') END AS stage,
                q.status AS processing_status, q.error AS processing_error, q.retryable AS processing_retryable,
                (SELECT n.id FROM jsonb_array_elements_text(coalesce(a.result->'ids','[]'::jsonb))
                    WITH ORDINALITY item(id, position)
                 JOIN entries n ON n.id::text=item.id AND n.tool='note'
                 ORDER BY item.position LIMIT 1) AS note_id
                FROM board_voice_jobs j FULL JOIN recordings r ON j.id=r.id
                LEFT JOIN agent_runs a ON a.id=r.id AND a.state='done'
                LEFT JOIN audio_jobs q ON q.id=r.id
                WHERE j.deleted_at IS NULL
                ORDER BY coalesce(j.captured,r.captured) DESC""").fetchall()
        return JSONResponse(jsonable_encoder(rows), headers={"Cache-Control": "no-store"})

    @router.get("/api/recordings")
    def listing(request: Request):
        guard(request)
        with connect() as db:
            rows = db.execute("""SELECT r.id,r.mime,r.captured,r.transcript,r.source,
                a.result->>'summary' AS summary, a.result->'todos' AS todos, a.result->'ids' AS ids
                FROM recordings r LEFT JOIN agent_runs a ON a.id=r.id AND a.state='done'
                ORDER BY r.captured DESC""").fetchall()
        return JSONResponse(jsonable_encoder(rows), headers={"Cache-Control": "no-store"})

    def persist(rec_id, content, mime, captured, device_only, source):
        with connect() as db:
            if pilot:
                lock_recording(db, rec_id)
            job = db.execute("SELECT deleted_at FROM board_voice_jobs WHERE id=%s FOR UPDATE",(rec_id,)).fetchone()
            if job and job["deleted_at"]:
                raise HTTPException(410,"这条设备录音已删除")
            if pilot and db.execute("SELECT 1 FROM deleted_app_relays WHERE id=%s", (rec_id,)).fetchone():
                raise HTTPException(410,"这条设备导入的录音已删除")
            if pilot and (job is not None) != device_only:
                raise HTTPException(403,"录音来源不对应")
            if db.execute("""INSERT INTO recordings(id,mime,audio,captured,source)
                VALUES(%s,%s,%s,%s,%s) ON CONFLICT(id) DO NOTHING""", (rec_id,mime,content,captured,source)).rowcount:
                return
            match = db.execute("SELECT mime=%s AND audio=%s AND source IS NOT DISTINCT FROM %s AS same FROM recordings WHERE id=%s",
                               (mime,content,source,rec_id)).fetchone()
            if not match or not match["same"]:
                raise HTTPException(409, "同一录音编号已有其他内容")

    @router.put("/api/recordings/{rec_id}")
    async def upload(rec_id: UUID, captured: datetime, request: Request, source: Literal["simulator_relay"] | None = None):
        guard(request)
        device_only = getattr(request.state, "echo_device", False)
        # App 声明的导入来源只用于展示，绝不提升为设备凭据或设备任务。
        if source and (not pilot or device_only):
            raise HTTPException(403, "此来源只用于试用版 App 导入")

        mime = request.headers.get("content-type", "").split(";", 1)[0].lower()
        if mime not in MIMES or captured.tzinfo is None:
            raise HTTPException(415, "不支持的音频格式")
        buf = bytearray()
        async for chunk in request.stream():
            if len(buf) + len(chunk) > MAX_AUDIO:
                raise HTTPException(413, "仅支持 100 MB 以内的录音")
            buf.extend(chunk)
        if not buf:
            raise HTTPException(422, "未收到录音")
        content = bytes(buf)
        await run_in_threadpool(audio_duration.validate, content)
        await run_in_threadpool(persist, rec_id, content, mime, captured, device_only, source)
        return {"synced": True}

    @router.get("/api/recordings/{rec_id}/audio")
    def playback(rec_id: UUID, request: Request):
        guard(request)
        with connect() as db:
            item = db.execute("SELECT mime,audio FROM recordings WHERE id=%s", (rec_id,)).fetchone()
        if not item:
            raise HTTPException(404, "找不到录音")
        return Response(bytes(item["audio"]), media_type=item["mime"],
                        headers={"Cache-Control":"no-store", "X-Content-Type-Options":"nosniff"})

    @router.put("/api/recordings/{rec_id}/transcript")
    def save_transcript(rec_id: UUID, value: Transcript, request: Request):
        guard(request)
        with connect() as db:
            if pilot:
                lock_recording(db, rec_id)
                job = db.execute("SELECT deleted_at FROM board_voice_jobs WHERE id=%s", (rec_id,)).fetchone()
                if job and job["deleted_at"]:
                    raise HTTPException(410,"这条设备录音已删除")
                if (job is not None) != getattr(request.state, "echo_device", False):
                    raise HTTPException(403,"录音来源不对应")
            count = db.execute("""UPDATE recordings SET transcript=COALESCE(transcript,%s)
                WHERE id=%s AND (transcript IS NULL OR transcript=%s)""", (value.text,rec_id,value.text)).rowcount
        if not count:
            raise HTTPException(409, "录音不存在或转写已保存")
        return {"synced": True}

    @router.delete("/api/recordings/{rec_id}")
    def remove(rec_id: UUID, request: Request, source: Literal["device", "simulator_relay"] | None = None):
        guard(request)
        with connect() as db:
            from agent_runner import QUOTA_LOCK
            db.execute(QUOTA_LOCK)
            if db.execute("""SELECT 1 FROM audio_jobs WHERE id=%s
                AND status IN ('queued','transcribing','summarizing')
                AND NOT EXISTS(SELECT 1 FROM agent_runs WHERE id=%s AND state='done')""",(rec_id,rec_id)).fetchone():
                raise HTTPException(409,"这条录音还在处理中，完成后再删除")
            if pilot and source == "simulator_relay":
                lock_recording(db, rec_id)
                if db.execute("SELECT 1 FROM deleted_app_relays WHERE id=%s", (rec_id,)).fetchone():
                    return Response(status_code=204)
                match = db.execute("SELECT source FROM recordings WHERE id=%s", (rec_id,)).fetchone()
                if not match or match["source"] != source:
                    raise HTTPException(404, "找不到这条设备导入的录音")
                if db.execute("SELECT 1 FROM agent_runs WHERE id=%s AND state='running' AND lease>now()", (rec_id,)).fetchone():
                    raise HTTPException(409, "这条录音还在处理中，完成后再删除")
            if pilot and source == "device":
                # 与 Agent 的额度锁顺序一致，避免正在处理的录音被删到一半。
                job = db.execute("""SELECT deleted_at, stage, updated_at > now()-interval '5 minutes' AS fresh
                    FROM board_voice_jobs WHERE id=%s FOR UPDATE""", (rec_id,)).fetchone()
                if not job:
                    raise HTTPException(404, "找不到设备录音")
                if job["deleted_at"]:
                    return Response(status_code=204)
                run = db.execute("SELECT state, lease>now() AS leased, result FROM agent_runs WHERE id=%s FOR UPDATE",
                                 (rec_id,)).fetchone()
                if ((run and run["state"] == "running" and run["leased"]) or
                    (job["fresh"] and job["stage"] in ("saving","transcribing","summarizing"))):
                    raise HTTPException(409,"这条录音还在处理中，完成后再删除")
                # 只删本次运行实际生成的便签；不删既有便签、独立待办或额度账。
                ids = ((run["result"] or {}).get("ids") or []) if run else []
                generated = [uuid5(rec_id, f"agent-result:{i}") for i in range(len(ids))
                             if ids[i] == str(uuid5(rec_id, f"agent-result:{i}"))]
                if generated:
                    if db.execute("SELECT to_regclass('echo_related_confirmed') IS NOT NULL AS present").fetchone()["present"]:
                        db.execute("DELETE FROM echo_related_confirmed WHERE a=ANY(%s) OR b=ANY(%s)", (generated, generated))
                    db.execute("DELETE FROM echo_related_dismissals WHERE a=ANY(%s) OR b=ANY(%s)", (generated, generated))
                    db.execute("DELETE FROM entries WHERE tool='note' AND id=ANY(%s)", (generated,))
                db.execute("UPDATE board_voice_jobs SET deleted_at=now() WHERE id=%s", (rec_id,))
            else:
                if pilot:
                    lock_recording(db, rec_id)
                    db.execute("""INSERT INTO deleted_app_relays(id)
                        SELECT id FROM recordings WHERE id=%s AND source='simulator_relay'
                        ON CONFLICT DO NOTHING""", (rec_id,))
                db.execute("DELETE FROM board_voice_jobs WHERE id=%s AND deleted_at IS NULL", (rec_id,))
            db.execute("DELETE FROM recordings WHERE id=%s", (rec_id,))
        return Response(status_code=204)

    return router
