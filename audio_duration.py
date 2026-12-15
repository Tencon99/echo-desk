"""按解码后的有效采样限制音频；不相信文件尺寸、时间戳或客户端时长字段。"""
import subprocess
from threading import BoundedSemaphore

from fastapi import HTTPException

LIMIT_SECONDS = 120
LIMIT_DETAIL = "每条语音便签最多录制 2 分钟，请分段录制。"
RATE = 16000
# AAC/Opus 可能补齐最后一个编码帧；这 80ms 不是给 UI 的额外录音时间。
PADDING_SAMPLES = int(.08 * RATE)
PROBES = BoundedSemaphore(2)


def validate(content: bytes):
    if not content:
        raise HTTPException(422,"未收到录音")
    if not PROBES.acquire(timeout=5):
        raise HTTPException(503,"录音正在排队验证，请稍后重试")
    try:
        try:
            proc = subprocess.run(
                ["ffmpeg","-nostdin","-v","error","-protocol_whitelist","pipe",
                 "-i","pipe:0","-map","0:a:0","-vn","-af","asetpts=N/SR/TB",
                 "-ac","1","-ar",str(RATE),"-t","120.25","-f","s16le","pipe:1"],
                input=content,capture_output=True,check=True,timeout=20)
        except (FileNotFoundError,subprocess.TimeoutExpired):
            raise HTTPException(503,"暂时无法验证录音，请稍后重试") from None
        except (OSError,subprocess.CalledProcessError):
            raise HTTPException(422,"无法读取录音，请先确认能正常回放") from None
        samples = len(proc.stdout)//2
        if not samples:
            raise HTTPException(422,"未收到有效录音")
        if samples > LIMIT_SECONDS*RATE+PADDING_SAMPLES:
            raise HTTPException(413,LIMIT_DETAIL)
    finally:
        PROBES.release()
