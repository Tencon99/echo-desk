import {openDB} from "idb";
import {createRecorderLimit, maxVoiceMs, readVoiceDuration, voiceLimitMessage, voiceLimitReached} from "./VoiceLimit.mjs";
import React, {useEffect, useRef, useState} from "react";
import {AudioLines, Mic, Square, Upload} from "lucide-react";
import {requestId} from "./request-id.js";
import {processingErrors, queueVoiceProcessing} from "./VoiceProcessing";

const types = {wav:"audio/wav",webm:"audio/webm",ogg:"audio/ogg",mp4:"audio/mp4",m4a:"audio/mp4",mp3:"audio/mpeg",aac:"audio/aac",flac:"audio/flac"};
const mimes = new Set([...Object.values(types),"audio/x-m4a"]);
const maxBytes = 25 * 1024 * 1024;
let capStore;
function cappedDrafts() {
  capStore ??= openDB("echo-pilot-capped-voice",1,{upgrade(db){db.createObjectStore("drafts");}})
    .catch(error=>{capStore=null;throw error;});
  return capStore;
}
export default function PilotVoice({account, remaining, onSessionLost, onChanged}) {
  const [phase, setPhase] = useState("");
  const [rec, setRec] = useState("idle");
  const [consent, setConsent] = useState(false);
  const [draft, setDraft] = useState(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const stream = useRef(null), recorder = useRef(null), active = useRef(null), live = useRef(false);
  const file = useRef(null), limit = useRef(null), preparing = useRef(false);
  const [checkingFile, setCheckingFile] = useState(false);
  const canRecord = Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  useEffect(() => {
    live.current = true;
    const check = () => limit.current?.check();
    document.addEventListener("visibilitychange", check);
    return () => {
      document.removeEventListener("visibilitychange", check);
      limit.current?.dispose();
      live.current = false;
      active.current?.abort();
      if (recorder.current) {
        recorder.current.onstop = null; recorder.current.ondataavailable = null; recorder.current.onerror = null;
        if (recorder.current.state !== "inactive") recorder.current.stop();
      }
      stream.current?.getTracks().forEach(t => t.stop());
    };
  }, []);

  useEffect(() => {
    if (draft || rec !== "idle" || checkingFile) return;
    let cancelled = false;
    const range = IDBKeyRange.bound([account.id],[account.id,[]],false,true);
    cappedDrafts().then(db=>db.get("drafts",range)).then(job=>{
      if (cancelled || !job) return;
      setDraft(current=>current ?? job);
      setMessage("恢复了一条尚未同步的录音。");
    }).catch(() => {});
    return () => {cancelled = true;};
  }, [account.id, draft, rec, checkingFile]);

  function choose(blob, name="", capped=false) {
    setError(""); setMessage("");
    const guessed = types[name.split(".").pop()?.toLowerCase()];
    const type = blob.type?.split(";")[0].toLowerCase();
    if (!mimes.has(type) && !guessed) return setError("请选择 WAV、M4A、MP3、WebM、OGG、AAC 或 FLAC 音频。");
    if (!blob.size || blob.size > maxBytes) return setError("请选择非空且不超过 25 MB 的录音。");
    const job = {blob, type:mimes.has(type) ? type : guessed, id:requestId(), captured:new Date().toISOString(), capped};
    setConsent(!capped && remaining !== 0);
    setDraft(job);
    if (capped) void save(job,false);
  }
  async function importAudio(audio) {
    if (!audio || preparing.current) return;
    preparing.current = true; setCheckingFile(true); setError(""); setMessage("");
    try {
      if (audio.size > maxBytes) return setError("音频太大，请选择 25 MB 以内的文件。");
      const duration = await readVoiceDuration(audio);
      if (!live.current) return;
      if (duration !== null && duration > maxVoiceMs) return setError(voiceLimitMessage + "请先裁剪音频。");
      choose(audio,audio.name);
    } finally {
      preparing.current = false;
      if (live.current) setCheckingFile(false);
    }
  }
  async function start() {
    if (!canRecord || draft || rec !== "idle" || active.current || preparing.current) return;
    setRec("starting"); setError(""); setMessage("");
    try {
      const s = await navigator.mediaDevices.getUserMedia({audio:true});
      if (!live.current) { s.getTracks().forEach(t => t.stop()); return; }
      stream.current = s;
      const r = new MediaRecorder(s), chunks = [];
      recorder.current = r;
      let size = 0, failed = false, capped = false;
      const governor = createRecorderLimit(() => {
        if (r.state === "inactive") return;
        capped = true; r.stop();
      });
      limit.current = governor;
      r.ondataavailable = ({data}) => {
        size += data.size;
        if (size > maxBytes) {
          failed = true;
          setError("录音超过 25 MB，请分段录制。");
          if (r.state !== "inactive") r.stop();
        } else if (data.size) chunks.push(data);
      };
      r.onerror = () => { failed = true; setError("录音中断，请重新录制。"); };
      r.onstop = () => {
        governor.dispose();
        limit.current = null;
        s.getTracks().forEach(t => t.stop());
        recorder.current = null;
        stream.current = null;
        if (!live.current) return;
        setRec("idle");
        if (!failed) {
          const next = new Blob(chunks,{type:r.mimeType || chunks[0]?.type});
          if (next.size) choose(next,"",capped); else setError("没有录到声音，请检查麦克风后重试。");
        }
      };
      r.start(1000);
      governor.resume();
      setRec("recording");
    } catch {
      limit.current?.dispose();
      stream.current?.getTracks().forEach(t => t.stop());
      if (live.current) { setRec("idle"); setError("无法使用麦克风，请检查权限，或直接上传音频。"); }
    }
  }

  // 先保存原音，再按同一录音编号提交后台整理。只保存不创建任务。
  async function save(recording=draft, organize=consent) {
    if (!recording || active.current || (!recording.capped && rec !== "idle")) return;
    const wantsAI = organize && remaining !== 0;
    const job = {...recording}, control = new AbortController();
    active.current = control;
    setError(""); setMessage("");
    setPhase("正在保存录音…");
    let localSaved = false;
    async function call(path, method="GET", body, type="application/json") {
      const r = await fetch("/api/" + path, {method, body, cache:"no-store", signal:control.signal,
        headers:{"X-Echo-Upload":"1","X-Echo-Account":account.id,"Content-Type":type}});
      if (r.status === 401) { void onSessionLost(); throw Object.assign(Error("登录已失效，请重新登录。"),{status:401}); }
      const result = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(Error(typeof result.detail === "string" ? result.detail : "暂时无法处理，请重试。"),{status:r.status});
      return result;
    }
    try {
      if (job.capped) {
        try {
          await (await cappedDrafts()).put("drafts",job,[account.id,job.id]);
          localSaved = true;
        } catch { /* 仍尝试同步；如失败，当前页面保留录音。 */ }
      }
      if (!job.synced) {
        setPhase("正在同步录音…");
        await call("recordings/"+job.id+"?captured="+encodeURIComponent(job.captured),"PUT",job.blob,job.type);
        job.synced = true;
        if (job.capped && localSaved) {
          try { await (await cappedDrafts()).delete("drafts",[account.id,job.id]); } catch {}
        }
        if (live.current) { setDraft({...job}); onChanged(); }
      }
      if (wantsAI) {
        setPhase("正在启动整理…");
        const processing = await queueVoiceProcessing(job.id, account, control.signal, job.retryProcessing);
        if (processing.status === "failed") {
          if (live.current) setDraft({...job, retryProcessing: processing.retryable === true, retryBlocked: processing.retryable === false});
          throw Error(processingErrors[processing.error] || "整理未完成，请重试。");
        }
      }
      if (!live.current) return;
      setDraft(null); setConsent(false);
      setMessage(wantsAI ? "录音已保存，可在便签中查看整理进度。" :
        job.capped ? `${voiceLimitReached} 录音已保存，可在便签中回放或整理。` : "录音已保存，可在便签中回放。");
      onChanged();
    } catch (e) {
      if (e.status === 401 && live.current && !control.signal.aborted) void onSessionLost();
      if (live.current && !control.signal.aborted && e.status !== 401) {
        setError(e.status === 429 ? "今日整理次数已用完，原音已保存。" : (job.capped && localSaved && !job.synced ? "录音已保存到本机，恢复网络后可重试同步。" : (job.synced ? "原音已保存。" : "") + (e.message || "暂时无法保存，请重试。")));
        if (job.synced) onChanged();
      }
    } finally {
      if (active.current === control) active.current = null;
      if (live.current) setPhase("");
    }
  }

  return <section className="pilot-voice" aria-label="新建语音便签">
    <header><AudioLines size={20} aria-hidden="true"/><h2>语音便签</h2></header>
    {!draft && <div className="pilot-voice-actions">
      {canRecord && <button type="button" disabled={rec === "starting" || checkingFile} onClick={rec === "recording" ? () => { if (recorder.current?.state === "recording") recorder.current.stop(); } : start}>
        {rec === "recording" ? <Square size={16}/> : <Mic size={16}/>}
        {rec === "recording" ? "结束录音" : rec === "starting" ? "正在连接麦克风…" : "开始录音"}
      </button>}
      <button type="button" disabled={rec !== "idle" || checkingFile} onClick={() => file.current?.click()}><Upload size={16}/>上传音频</button>
      <input type="file" ref={file} hidden accept="audio/*,.webm,.m4a" onChange={e => {const f=e.target.files?.[0]; if (f) void importAudio(f); e.target.value="";}}/>
    </div>}
    {!canRecord && !draft && <small>当前地址不支持麦克风录音，请使用 HTTPS 或上传音频。</small>}
    {!draft && <small>{voiceLimitMessage}</small>}
    {checkingFile && <p role="status">正在读取音频…</p>}
    {rec === "recording" && <p role="status">录音中</p>}
    {draft && <>
      <p>{draft.synced ? "原音已同步" : "录音已就绪"} · {(draft.blob.size/1024).toFixed(0)} KB</p>
      <label><input type="checkbox" disabled={Boolean(phase) || (remaining === 0 && !consent)} checked={consent} onChange={e => setConsent(e.target.checked)}/>转写并整理</label>
      {remaining === 0 && <small>今日整理次数已用完，仍可保存和回放原音。</small>}
      <div className="pilot-voice-actions">
        <button type="button" disabled={Boolean(phase) || (consent && draft.retryBlocked)} onClick={()=>void save()}>{draft.synced && consent && remaining !== 0 ? "重试整理" : "保存语音便签"}</button>
        <button type="button" disabled={Boolean(phase)} onClick={async () => {
          if (draft.capped) {
            try { await (await cappedDrafts()).delete("drafts",[account.id,draft.id]); } catch {}
          }
          setDraft(null); setError(""); setConsent(false);
        }}>{draft.synced ? "完成" : "放弃录音"}</button>
      </div>
    </>}
    {(phase || message) && <p role="status">{phase || message}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
