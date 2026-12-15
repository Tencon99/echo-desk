export const maxVoiceMs = 120_000;
export const voiceLimitMessage = "单条录音最多 2 分钟。";
export const voiceLimitReached = "已录满 2 分钟。";

export function createRecorderLimit(stop, {
  max = maxVoiceMs, now = () => performance.now(),
  schedule = (callback, delay) => setTimeout(callback, delay),
  cancel = timer => clearTimeout(timer),
} = {}) {
  let available = max, started, timer, finished = false;
  function clear() {
    if (timer !== undefined) { cancel(timer); timer = undefined; }
  }
  function expire() {
    if (finished || started === undefined) return;
    const left = available - (now()-started);
    if (left > 0) { clear(); timer = schedule(expire, Math.max(1,left)); return; }
    finished = true; clear(); stop();
  }
  return {
    resume() {
      if (finished || started !== undefined) return;
      started = now(); expire();
    },
    pause() {
      if (started === undefined || finished) return;
      available = Math.max(0,available-(now()-started));
      started = undefined; clear();
    },
    check: expire,
    dispose() { finished = true; clear(); },
  };
}

// 未知时长交由服务端验证，兼容无法在浏览器预读时长的音频容器。
export async function readVoiceDuration(file) {
  const url = URL.createObjectURL(file), media = document.createElement("audio");
  return new Promise(resolve => {
    let timer;
    const finish = value => {
      clearTimeout(timer);
      media.onloadedmetadata = null; media.onerror = null;
      media.removeAttribute("src");
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(value) && value > 0 ? value * 1000 : null);
    };
    media.onloadedmetadata = () => finish(media.duration);
    media.onerror = () => finish(null);
    timer = setTimeout(() => finish(null),1800);
    media.preload = "metadata";
    media.src = url;
  });
}
