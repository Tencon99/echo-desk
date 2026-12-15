import React, {useEffect, useRef, useState} from "react";
import {AudioLines, Mic, Square, Upload} from "lucide-react";
import {requestId} from "./request-id.js";

const types = {wav:"audio/wav",webm:"audio/webm",ogg:"audio/ogg",mp4:"audio/mp4",m4a:"audio/mp4",mp3:"audio/mpeg",aac:"audio/aac",flac:"audio/flac"};
const mimes = new Set([...Object.values(types),"audio/x-m4a"]);
const maxBytes = 25 * 1024 * 1024;
export default function PilotVoice({account, remaining, onSessionLost, onChanged}) {
  const [phase, setPhase] = useState("");
  const [rec, setRec] = useState("idle");
  const [consent, setConsent] = useState(false);
  const [draft, setDraft] = useState(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const stream = useRef(null), recorder = useRef(null), active = useRef(null), live = useRef(false);
  const file = useRef(null);
  const canRecord = Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      active.current?.abort();
      if (recorder.current) {
        recorder.current.onstop = null; recorder.current.ondataavailable = null; recorder.current.onerror = null;
        if (recorder.current.state !== "inactive") recorder.current.stop();
      }
      stream.current?.getTracks().forEach(t => t.stop());
    };
  }, []);

  function choose(blob, name="") {
    setError(""); setMessage("");
    const guessed = types[name.split(".").pop()?.toLowerCase()];
    const type = blob.type?.split(";")[0].toLowerCase();
    if (!mimes.has(type) && !guessed) return setError("请选择 WAV、M4A、MP3、WebM、OGG、AAC 或 FLAC 音频。");
    if (!blob.size || blob.size > maxBytes) return setError("请选择非空且不超过 25 MB 的录音。");
    setConsent(remaining !== 0);
    setDraft({blob, type:mimes.has(type) ? type : guessed, id:requestId(), captured:new Date().toISOString()});
  }
  async function start() {
    if (!canRecord || draft || rec !== "idle" || active.current) return;
    setRec("starting"); setError(""); setMessage("");
    try {
      const s = await navigator.mediaDevices.getUserMedia({audio:true});
      if (!live.current) { s.getTracks().forEach(t => t.stop()); return; }
      stream.current = s;
      const r = new MediaRecorder(s), chunks = [];
      recorder.current = r;
      let size = 0, failed = false;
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
        s.getTracks().forEach(t => t.stop());
        recorder.current = null;
        stream.current = null;
        if (!live.current) return;
        setRec("idle");
        if (!failed) {
          const next = new Blob(chunks,{type:r.mimeType || chunks[0]?.type});
          if (next.size) choose(next); else setError("没有录到声音，请检查麦克风后重试。");
        }
      };
      r.start(1000);
      setRec("recording");
    } catch {
      stream.current?.getTracks().forEach(t => t.stop());
      if (live.current) { setRec("idle"); setError("无法使用麦克风，请检查权限，或直接上传音频。"); }
    }
  }

  // 用同一个编号同步原音、保存转写、整理；失败保留当前步骤，避免重试造成重复扣次。
  async function save() {
    if (!draft || active.current || rec !== "idle") return;
    const wantsAI = consent && (remaining !== 0 || draft.executeAttempted);
    const job = {...draft}, control = new AbortController();
    active.current = control;
    setError(""); setMessage("");
    async function call(path, method="GET", body, type="application/json") {
      const r = await fetch("/api/" + path, {method, body, cache:"no-store", signal:control.signal,
        headers:{"X-Echo-Upload":"1","X-Echo-Account":account.id,"Content-Type":type}});
      if (r.status === 401) { void onSessionLost(); throw Object.assign(Error("登录已失效，请重新登录。"),{status:401}); }
      const result = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(Error(typeof result.detail === "string" ? result.detail : "暂时无法处理，请重试。"),{status:r.status});
      return result;
    }
    try {
      if (!job.synced) {
        setPhase("正在同步录音…");
        await call("recordings/"+job.id+"?captured="+encodeURIComponent(job.captured),"PUT",job.blob,job.type);
        job.synced = true;
        if (live.current) { setDraft({...job}); onChanged(); }
      }
      if (wantsAI) {
        const quota = job.executeAttempted ? null : await call("agent/quota");
        if (quota?.remaining === 0) throw Object.assign(Error("今日整理次数已用完，原音已保存。"),{status:429});
        if (!job.transcript) {
          setPhase("正在转写…");
          const result = await call("audio","POST",job.blob,job.type);
          if (!result.transcript?.trim()) throw Error("没听清录音里的内容。可重试，或只保留原音。");
          job.transcript = result.transcript.trim();
          if (live.current) setDraft({...job});
        }
        await call("recordings/"+job.id+"/transcript","PUT",JSON.stringify({text:job.transcript}));
        setPhase("正在整理…");
        job.executeAttempted = true;
        if (live.current) setDraft({...job});
        await call("agent/execute","POST",JSON.stringify({id:job.id,text:job.transcript}));
      }
      if (!live.current) return;
      setDraft(null); setConsent(false);
      setMessage(wantsAI ? "语音便签已保存并整理。" : "录音已保存，可在便签中回放。");
      onChanged();
    } catch (e) {
      if (live.current && !control.signal.aborted && e.status !== 401) {
        setError(e.status === 429 ? "今日整理次数已用完，原音已保存。" : (job.synced ? "原音已保存。" : "") + (e.message || "暂时无法保存，请重试。"));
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
      {canRecord && <button type="button" disabled={rec === "starting"} onClick={rec === "recording" ? () => { if (recorder.current?.state === "recording") recorder.current.stop(); } : start}>
        {rec === "recording" ? <Square size={16}/> : <Mic size={16}/>}
        {rec === "recording" ? "结束录音" : rec === "starting" ? "正在连接麦克风…" : "开始录音"}
      </button>}
      <button type="button" disabled={rec !== "idle"} onClick={() => file.current?.click()}><Upload size={16}/>上传音频</button>
      <input type="file" ref={file} hidden accept="audio/*,.webm,.m4a" onChange={e => {const f=e.target.files?.[0]; if (f) choose(f,f.name); e.target.value="";}}/>
    </div>}
    {!canRecord && !draft && <small>当前地址不支持麦克风录音，请使用 HTTPS 或上传音频。</small>}
    {rec === "recording" && <p role="status">录音中</p>}
    {draft && <>
      <p>{draft.synced ? "原音已同步" : "录音已就绪"} · {(draft.blob.size/1024).toFixed(0)} KB</p>
      <label><input type="checkbox" disabled={Boolean(phase) || (remaining === 0 && !consent)} checked={consent} onChange={e => setConsent(e.target.checked)}/>转写并整理</label>
      {remaining === 0 && <small>今日整理次数已用完，仍可保存和回放原音。</small>}
      <div className="pilot-voice-actions">
        <button type="button" disabled={Boolean(phase)} onClick={save}>{draft.synced && consent && (remaining !== 0 || draft.executeAttempted) ? "重试整理" : "保存语音便签"}</button>
        <button type="button" disabled={Boolean(phase)} onClick={() => {setDraft(null); setError(""); setConsent(false);}}>{draft.synced ? "完成" : "放弃录音"}</button>
      </div>
    </>}
    {(phase || message) && <p role="status">{phase || message}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
