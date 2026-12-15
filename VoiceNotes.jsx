import React, { useEffect, useState } from "react";
import { AudioLines, LoaderCircle } from "lucide-react";
import { CardOpen, PinButton } from "./Sheet";
import { processingStages } from "./VoiceProcessing";

const stages = {
  saving: "正在上传",
  ...processingStages,
  saved: "已保存",
  error: "处理未完成",
  failed: "处理未完成",
  quota_exhausted: "今日整理次数已用完",
};
const inProgress = new Set(["saving", ...Object.keys(processingStages)]);

export function useBoardVoiceNotes(status, account, revision) {
  const [loaded, setLoaded] = useState([]);
  // 两种设备音源都使用同一份便签记录：不依赖本机录音组件。
  const syncedCapture = Boolean(account) || ["board", "mac"].includes(status?.capture);
  useEffect(() => {
    if (!syncedCapture) return;
    const ac = new AbortController();
    let pending = false;
    async function reload() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const result = await fetch("/api/voice-notes", {
          headers: {"X-Echo-Upload":"1", ...(account ? {"X-Echo-Account":account.id} : {})}, cache:"no-store", signal:ac.signal,
        });
        const items = result.ok ? await result.json() : null;
        if (!ac.signal.aborted && Array.isArray(items)) setLoaded(items);
      } catch {} finally { pending = false; }
    }
    void reload();
    // 软件端上传不走硬件事件，需要独立刷新当前账号的语音便签。
    const timer = account ? setInterval(reload, 4000) : null;
    if (account) window.addEventListener("focus", reload);
    if (account) document.addEventListener("visibilitychange", reload);
    return () => { ac.abort(); clearInterval(timer); window.removeEventListener("focus", reload); document.removeEventListener("visibilitychange", reload); };
  }, [syncedCapture, status?.state, status?.revision, status?.recording_id, account?.id, revision]);
  if (!syncedCapture) return [];
  const merged = new Map(loaded.map(n => [n.id, n]));
  if (status?.recording_id && inProgress.has(status.state)) {
    const old = merged.get(status.recording_id);
    // If storage already has the finished result, never regress the note.
    if (old?.stage !== "saved") {
      merged.set(status.recording_id, {...old, id:status.recording_id,
        captured:old?.captured ?? status.captured, stage:status.state});
    }
  }
  return Array.from(merged.values()).sort((a,b)=>Date.parse(b.captured)-Date.parse(a.captured));
}

export function VoiceCard({ item, entry, change, date, enabled, open }) {
  const busy = inProgress.has(item.stage);
  const status = item.stage !== "saved" ? stages[item.stage] : "";
  const raw = item.summary || item.transcript || entry?.body || "";
  const preview = raw.split("\n").filter(line => !/^已创建待办[：:]/.test(line.trim()))
    .join(" ").trim().replace(/^原文摘录\s*[·：:]\s*/, "");
  return <article className={"row note-card voice-card"+(entry?.pinned?" pinned":"")} data-voice-id={item.id} data-stage={item.stage}>
    <CardOpen label={preview} open={() => open(item.id)} />
    <div className="meta"><AudioLines size={16} aria-hidden="true"/> 语音便签
      {item.source === "simulator_relay" && <span className="note-topic">设备导入</span>}
      {entry?.topic && <span className="note-topic">{entry.topic}</span>}
      <span className="meta-spacer"/>
      {entry && <PinButton note={entry} change={change}/>}
    </div>
    <p className="excerpt">{preview || (item.audio_available ? "录音原声" : "语音便签")}</p>
    {enabled && entry?.suggestion && <button className="hint card-action" onClick={()=>change(entry,{topic:entry.suggestion})}>
      <span>✧　建议归入「{entry.suggestion}」 ＋</span>
    </button>}
    <footer className="note-card-footer">
      {item.captured && <small>{date(item.captured)}</small>}
      {status && <span className={"voice-stage"+(busy?" pending":" problem")} role="status">
        {busy && <LoaderCircle size={12} aria-hidden="true"/>}{status}
      </span>}
    </footer>
  </article>;
}
