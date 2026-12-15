import base64
import json
import logging
import os
from time import monotonic
from uuid import uuid4
from urllib.parse import urlsplit

import httpx
import audio_duration
from dotenv import dotenv_values
from fastapi import APIRouter, HTTPException, Request
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

router = APIRouter()


class Input(BaseModel):
    text_only: bool = False
    text: str = Field(min_length=1, max_length=16000)


class Minutes(BaseModel):
    summary: str
    todos: list[str]


def tingwu(cfg, task="", url=""):
    from aliyunsdkcore.client import AcsClient
    from aliyunsdkcore.request import CommonRequest

    keys = ["TINGWU_APP_KEY", "ALIBABA_CLOUD_ACCESS_KEY_ID", "ALIBABA_CLOUD_ACCESS_KEY_SECRET"]
    if not all(cfg.get(k) for k in keys):
        raise HTTPException(400, "请在 .env.local 填写听悟 AppKey 和阿里云访问密钥 ID、Secret")
    region = cfg.get("TINGWU_REGION") or "cn-beijing"
    client = AcsClient(cfg[keys[1]], cfg[keys[2]], region, auto_retry=False)
    req = CommonRequest()
    req.set_domain(f"tingwu.{region}.aliyuncs.com")
    req.set_protocol_type("https")
    req.set_accept_format("json")
    req.set_version("2023-09-30")
    req.set_method("GET" if task else "PUT")
    req.set_uri_pattern("/openapi/tingwu/v2/tasks" + ("/" + task if task else ""))
    req.set_connect_timeout(5)
    req.set_read_timeout(30)
    if not task:
        req.add_query_param("type", "offline")
        req.add_header("Content-Type", "application/json")
        req.set_content(json.dumps({
            "AppKey": cfg[keys[0]],
            "Input": {"SourceLanguage": "cn", "FileUrl": url, "TaskKey": uuid4().hex},
            "Parameters": {
                "SummarizationEnabled": True, "Summarization": {"Types": ["Paragraph"]},
                "MeetingAssistanceEnabled": True, "MeetingAssistance": {"Types": ["Actions"]},
            },
        }).encode())
    return json.loads(client.do_action_with_exception(req))["Data"]


def results(links):
    def fetch(key):
        url = urlsplit(links[key])
        if not (url.hostname or "").endswith(".aliyuncs.com"):
            raise ValueError("unexpected result host")
        response = httpx.get(url._replace(scheme="https").geturl(), timeout=30)
        response.raise_for_status()
        return response.json()[key]
    return Minutes(summary=fetch("Summarization")["ParagraphSummary"],
                   todos=[a["Text"] for a in fetch("MeetingAssistance").get("Actions", [])])


@router.post("/api/organize")
def organize(data: Input):
    raise HTTPException(410, "请刷新页面，使用带额度的智能整理入口")


from functools import lru_cache
from threading import BoundedSemaphore, Lock
import subprocess
import numpy as np

transcription_lock = Lock()


@lru_cache(maxsize=1)
def local_model():
    from faster_whisper import WhisperModel
    return WhisperModel("small", device="cpu", compute_type="int8", local_files_only=True)


def decode(content):
    pcm = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "pipe",
         "-i", "pipe:0", "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"],
        input=content, capture_output=True, timeout=180, check=True,
    )
    return np.frombuffer(pcm.stdout, dtype="<f4")


def transcribe(content):
    if not transcription_lock.acquire(timeout=45):
        raise HTTPException(409, "正在处理另一段录音，请稍后再试")
    try:
        try:
            model = local_model()
        except Exception:
            raise HTTPException(503, "暂时无法转成文字，录音已保留") from None
        segments, _ = model.transcribe(decode(content), language="zh", beam_size=2,
                                       initial_prompt="请使用简体中文，以下是会议记录。")
        text = "".join(segment.text for segment in segments).strip()
        if not text:
            raise HTTPException(422, "未识别到语音")
        return {"transcript": text}
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(422, "无法读取录音，请先确认能正常回放") from None
    finally:
        transcription_lock.release()


# 云转写需部署者显式启用；不在本机模式或失败时悄悄上传录音。
CLOUD_ASR_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
CLOUD_ASR_MODEL = "qwen3-asr-flash"
CLOUD_ASR_SECONDS = 121
cloud_asr_log = logging.getLogger("uvicorn.error.echo.asr")
cloud_asr_slots = BoundedSemaphore(2)
cloud_asr_window_lock = Lock()
cloud_asr_window = {}


def run_cloud_asr(content, account_id):
    """短时防止同一账号和设备一起打满外部转写；不限制 Pro 每日次数。"""
    now = monotonic()
    if not cloud_asr_slots.acquire(blocking=False):
        raise HTTPException(429, "转写正在排队，原音已保留，可稍后重试")
    try:
        with cloud_asr_window_lock:
            for scope, times in tuple(cloud_asr_window.items()):
                live = [t for t in times if now - t < 60]
                if live:
                    cloud_asr_window[scope] = live
                else:
                    del cloud_asr_window[scope]
            times = cloud_asr_window.setdefault(account_id, [])
            if len(times) >= 6:
                raise HTTPException(429, "转写请求较多，原音已保留，可稍后重试")
            times.append(now)
        return transcribe_cloud(content)
    finally:
        cloud_asr_slots.release()



def cloud_asr_wav(content):
    """统一处理手机、浏览器和设备格式；超出上限报错，不静默截断。"""
    wav = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "pipe",
         "-i", "pipe:0", "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-acodec", "pcm_s16le",
         "-t", str(CLOUD_ASR_SECONDS + 1), "-f", "wav", "pipe:1"],
        input=content, capture_output=True, timeout=35, check=True,
    ).stdout
    if len(wav) < 3200:
        raise HTTPException(422, "录音过短，无法转写")
    if len(wav) > CLOUD_ASR_SECONDS * 32000 + 128:
        raise HTTPException(413, audio_duration.LIMIT_DETAIL)
    # ffmpeg 输出到 pipe 时长度占位为 ff ff ff ff，修复 RIFF/data 长度。
    data_offset = 12
    while data_offset + 8 <= len(wav):
        name = wav[data_offset:data_offset+4]
        if name == b"data":
            return (wav[:4] + (len(wav) - 8).to_bytes(4, "little") + wav[8:data_offset+4]
                    + (len(wav) - data_offset - 8).to_bytes(4, "little") + wav[data_offset+8:])
        size = int.from_bytes(wav[data_offset+4:data_offset+8], "little")
        data_offset += 8 + size + (size % 2)
    raise HTTPException(422, "无法读取录音，原音已保留")


def transcribe_cloud(content):
    cfg = dotenv_values(".env.local", interpolate=False)
    key = os.getenv("DASHSCOPE_API_KEY") or cfg.get("DASHSCOPE_API_KEY")
    begun = monotonic()
    outcome = "unavailable"
    try:
        if not key:
            raise HTTPException(503, "暂时无法转写，原音已保留")
        try:
            wav = cloud_asr_wav(content)
        except (OSError, subprocess.SubprocessError):
            outcome = "invalid_audio"
            raise HTTPException(422, "无法读取录音，原音已保留") from None
        payload = {"model": CLOUD_ASR_MODEL, "stream": False,
                   "asr_options": {"enable_itn": True},
                   "messages": [{"role": "user", "content": [{
                       "type": "input_audio",
                       "input_audio": {"data": "data:audio/wav;base64," +
                                       base64.b64encode(wav).decode("ascii")},
                   }]}]}
        try:
            response = httpx.post(CLOUD_ASR_URL, json=payload,
                                  headers={"Authorization": "Bearer " + key},
                                  timeout=httpx.Timeout(90, connect=6), follow_redirects=False)
            response.raise_for_status()
            message = response.json()["choices"][0]["message"]["content"]
            if not isinstance(message, str):
                raise ValueError("unsupported response")
            text = message.strip()
        except (httpx.HTTPError, ValueError, TypeError, IndexError, KeyError):
            raise HTTPException(503, "暂时无法转写，原音已保留，可稍后重试") from None
        if not text:
            outcome = "no_speech"
            raise HTTPException(422, "未识别到语音")
        outcome = "ok"
        return {"transcript": text}
    finally:
        # 只记结果与耗时，不记用户身份、录音、文字或第三方响应内容。
        cloud_asr_log.info("cloud_asr outcome=%s duration_ms=%d", outcome, (monotonic()-begun)*1000)


@router.post("/api/audio")
async def audio(request: Request):
    if request.headers.get("x-echo-upload") != "1":
        raise HTTPException(403, "请从录音列表提交")
    buf = bytearray()
    async for chunk in request.stream():
        if len(buf) + len(chunk) > 100 * 1024 ** 2:
            raise HTTPException(413, "仅支持 100 MB 以内的录音")
        buf.extend(chunk)
    content = bytes(buf)
    await run_in_threadpool(audio_duration.validate, content)
    strategy = os.environ.get("ECHO_ASR", "local").strip().lower()
    if strategy not in {"local", "cloud"}:
        raise HTTPException(503, "暂时无法转写，原音已保留")
    if strategy == "cloud":
        account = getattr(request.state, "echo_account", None)
        bucket = str(account["id"]) if account else "loopback"
        return await run_in_threadpool(run_cloud_asr, content, bucket)
    return await run_in_threadpool(transcribe, content)


@router.post("/api/live")
async def live(request: Request):
    if request.headers.get("x-echo-upload") != "1":
        raise HTTPException(403, "请从录音页访问")
    buf = bytearray()
    async for chunk in request.stream():
        buf.extend(chunk)
        if len(buf) > 32000*12:
            raise HTTPException(413,"录音片段过长")
    if len(buf)<16000 or len(buf)%2:
        raise HTTPException(422,"录音片段不完整")
    def preview():
        samples = np.frombuffer(buf,dtype="<i2").astype(np.float32)/32768
        if np.max(np.abs(samples)) < .009:
            return {"transcript":""}
        if not transcription_lock.acquire(blocking=False):
            raise HTTPException(409,"正在转写")
        try:
            segments,_=local_model().transcribe(samples,language="zh",beam_size=1,
                initial_prompt="以下是简体中文会议记录。",condition_on_previous_text=False)
            return {"transcript":"".join(s.text for s in segments if s.no_speech_prob < .7).strip()}
        finally:
            transcription_lock.release()
    return await run_in_threadpool(preview)
