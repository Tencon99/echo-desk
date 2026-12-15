import React, {useEffect, useRef, useState} from "react";
import { AudioLines, ChevronDown, Radio, RefreshCw, Trash2, X } from "lucide-react";
import {VoiceDetails} from "./Sheet";

const phases = {
  mic_required: "等待启用麦克风",
  ready: "可以录音",
  recording: "正在录音",
  saving: "正在上传",
  transcribing: "正在转写",
  summarizing: "正在整理",
  saved: "已同步",
  error: "同步失败",
  quota_exhausted: "录音已保存，今日整理次数已用完",
};

export function linkLabel(status) {
  if (!status) return "检查中";
  if (status.unavailable) return "未知";
  return status.connection === "connected" ? "在线" : "离线";
}

export default function PilotDeviceSetup({status, close, recordings, date, onRefresh, account, onDelete}) {
  const [expanded, setExpanded] = useState(null);
  const [remove, setRemove] = useState(null), [busy, setBusy] = useState(false), [error, setError] = useState("");
  async function confirmRemoval() {
    if (!remove || busy) return;
    setBusy(true); setError("");
    try { await onDelete(remove); setExpanded(null); setRemove(null); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  const dialog = useRef(null);
  useEffect(() => {
    const panel = dialog.current;
    panel.showModal();
  }, []);
  const online = status?.connection === "connected";
  const offline = status?.connection === "stale";
  const board = status?.capture === "board";
  const phase = (!online && !["saving","transcribing","summarizing"].includes(status?.state))
    ? null : phases[status?.state];
  return <dialog ref={dialog} aria-labelledby="pilot-device-title" onClose={close}
    onClick={e => { if (e.target === dialog.current) dialog.current.close(); }}>
    <div className="sheet pilot-device-sheet">
      <header>
        <h2 id="pilot-device-title">设备</h2><span />
        <button type="button" aria-label="刷新连接状态" title="刷新连接状态" onClick={onRefresh}><RefreshCw size={17}/></button>
        <button type="button" aria-label="关闭设备面板" onClick={()=>dialog.current.close()}><X size={19}/></button>
      </header>
      <div className="pilot-device-card">
        <Radio size={23} aria-hidden="true"/>
        <div><h3>{status?.capture === "hardware" ? "录音设备" : "Wokwi 模拟器"}</h3>
          <div className="pilot-device-status" role="status">
            <b data-online={online}>{online ? "已连接" : offline ? "连接已中断" :
              status?.unavailable ? "暂时无法获取状态" : status ? "等待连接" : "正在检查连接…"}</b>
            {phase && <span>{phase}</span>}
          </div>
        </div>
      </div>
      {!online && status && !status.unavailable && <p className="pilot-device-help">{status.capture==="hardware"
        ? "请确认设备已开机并联网。恢复后会自动重连。"
        : "请启动 Wokwi 模拟器。检测到设备后会自动连接。"}</p>}
      {online && status?.state === "mic_required" && !board &&
        <p className="pilot-device-help">请先在 Mac 录音助手启用麦克风。</p>}
      {status?.state === "error" && <div className="pilot-device-help" role="alert">
        这次同步没完成。请检查设备连接，再刷新状态。
      </div>}
      {online && !["mic_required","error","quota_exhausted"].includes(status?.state) &&
        <p className="pilot-device-help">按住蓝色按钮{board ? "开始录音" : "说话"}，松手后录音会自动同步到便签。</p>}
      <section className="pilot-device-library" aria-label="设备录音">
        <h3>设备录音 <small>{recordings.length} 条</small></h3>
        {recordings.length === 0 ? <p className="pilot-device-help">还没有设备录音。</p> :
          <ul className="device-recording-rows">{recordings.map(item => {
            const open = expanded === item.id;
            const detailId = "device-recording-" + item.id;
            const title = (item.summary || item.transcript || "语音便签").replace(/\s+/g," ").trim();
            const todos = Array.isArray(item.todos) ? item.todos : [];
            return <li key={item.id} data-expanded={open}>
              <button type="button" className="device-recording-row" aria-expanded={open} aria-controls={detailId}
                disabled={busy} onClick={() => { setError("");setRemove(null);setExpanded(open ? null : item.id); }}>
                <i className="device-recording-icon"><AudioLines size={18} aria-hidden="true"/></i>
                <span className="device-recording-label"><b>{title}</b>
                {item.captured && <small>{date(item.captured)}</small>}
                {item.stage !== "saved" && phases[item.stage] && <small>{phases[item.stage]}</small>}</span>
                <ChevronDown className="device-recording-chevron" size={16} aria-hidden="true"/>
              </button>
              <div className="device-recording-content" id={detailId} hidden={!open}>
                {open && <>
                  {item.audio_available && <VoiceDetails voice={{id:item.id}} account={account}/>}
                  {item.summary && <section className="device-recording-text"><h4>摘要</h4><p>{item.summary}</p></section>}
                  {item.transcript && <details className="device-recording-transcript">
                    <summary>转写原文</summary><p>{item.transcript}</p>
                  </details>}
                  {todos.length > 0 && <div className="device-recording-todos">
                    <h4>待办</h4>
                    <ul>{todos.map((todo,i)=><li key={i}>{todo}</li>)}</ul>
                  </div>}
                  {remove !== item.id && <button className="device-delete" type="button" aria-label="删除这条设备录音"
                    disabled={["saving","transcribing","summarizing"].includes(item.stage) || busy}
                    onClick={()=>{setError("");setRemove(item.id);}}><Trash2 size={15}/> 删除录音</button>}
                  {remove === item.id && <div className="device-delete-confirm" role="group" aria-label="确认删除设备录音">
                    <p>删除录音和对应的语音便签？已创建的待办会保留。</p>
                    <button type="button" disabled={busy} onClick={()=>setRemove(null)}>取消</button>
                    <button type="button" disabled={busy} onClick={confirmRemoval}>{busy?"删除中…":"确认删除"}</button>
                    {error && <small role="alert">{error}</small>}
                  </div>}
                </>}
              </div>
            </li>;
          })}</ul>}
      </section>
    </div>
  </dialog>;
}
