// 录音 ID 同时是服务端任务标识，点击重试不会创建另一条便签。
export const processingStages = {
  queued: "等待处理",
  transcribing: "正在转写",
  summarizing: "正在整理",
};
export const processingErrors = {
  quota_exhausted: "今日整理次数已用完，原音仍可回放。",
  no_speech: "没听清录音。原音仍可回放，也可以重新录制。",
  audio_unavailable: "原音暂不可用，请重新上传。",
  audio_too_long: "单条录音最多 2 分钟，请分段录制。",
  transcription_unavailable: "转写暂未完成，请重试。",
  summary_unavailable: "整理暂未完成，请重试。",
  worker_interrupted: "处理已中断，请重试。",
};
export function queueVoiceProcessing(id, account, signal, retry = false) {
  return processingRequest(id, account, signal, "POST", retry);
}
export function getVoiceProcessing(id, account, signal) {
  return processingRequest(id, account, signal, "GET");
}
async function processingRequest(id, account, signal, method, retry = false) {
  const response = await fetch("/api/recordings/" + encodeURIComponent(id) + "/processing", {
    method, ...(method === "POST" ? {body:JSON.stringify(retry ? {retry:true} : {})} : {}), cache: "no-store", signal,
    headers: {"X-Echo-Upload":"1", "X-Echo-Account":account.id, "Content-Type":"application/json"},
  });
  const job = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = response.status===401 ? "登录已失效，请重新登录。" :
      response.status===429 ? "今日整理次数已用完。" :
      "暂时无法开始整理，请重试。";
    throw Object.assign(Error(message), {status:response.status});
  }
  if (!["queued","transcribing","summarizing","done","failed"].includes(job.status))
    throw Error("暂时无法确认整理状态，请重试。");
  return job;
}
