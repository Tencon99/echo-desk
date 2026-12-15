import Knowledge from "./Knowledge";
import React, { useRef, useState, useEffect } from "react";
import Related from "./Related";
import { X, Pin, Sparkles } from "lucide-react";

// 打开按钮铺满卡片。图钉与分类建议是独立兄弟按钮，不触发打开。
export function CardOpen({label, open}) {
  return <button className="card-open" type="button" aria-label={label ? "打开便签："+label.slice(0, 62) : "打开语音便签"} onClick={open}/>;
}
export function PinButton({ note, change }) {
  const label = note.pinned ? "取消置顶" : "置顶";
  return (
    <button
      className="card-action"
      title={label}
      aria-label={label}
      onClick={() => change(note, { pinned: !note.pinned })}
    >
      {note.pinned ? "📌" : <Pin size={17} />}
    </button>
  );
}
export function VoiceDetails({ voice, body, account }) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const player = useRef(null);
  const pending = useRef(null);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (!url) return;
    player.current?.play().catch(() => {});
    return () => URL.revokeObjectURL(url);
  }, [url]);
  async function load() {
    setLoading(true);
    setError("");
    const controller = new AbortController();
    pending.current = controller;
    try {
      const r = await fetch("/api/recordings/" + encodeURIComponent(voice.id) + "/audio", {
        headers: {"X-Echo-Upload":"1", ...(account ? {"X-Echo-Account":account.id} : {})}, signal: controller.signal
      });
      if (!r.ok) throw Error();
      const blob = await r.blob();
      if (!controller.signal.aborted) setUrl(URL.createObjectURL(blob));
    } catch {
      if (!controller.signal.aborted) setError("暂时无法播放，稍后再试");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  return <section className="voice-note-media" aria-label="语音录音">
    {url ? <audio aria-label="录音原声" ref={player} src={url} controls /> :
      <button className="hint" disabled={loading} onClick={load}>{loading ? "正在加载…" : "播放录音"}</button>}
    {error && <small role="alert">{error}</small>}
    {voice.summary && voice.summary !== body && <details open><summary>摘要</summary><p>{voice.summary}</p></details>}
    {voice.transcript && <details><summary>转写原文</summary><p>{voice.transcript}</p></details>}
  </section>;
}

function OrganizeSavedVoice({voice, account, remaining, onChanged}) {
  const [phase, setPhase] = useState("");
  const [error, warn] = useState("");
  const active = useRef(null);
  useEffect(() => () => active.current?.abort(), []);
  async function organize() {
    if (active.current || remaining === 0) return;
    const control = new AbortController();
    active.current = control;
    warn("");
    const request = async (path, method, body, type) => {
      const res = await fetch("/api/" + path, {method,body,cache:"no-store",signal:control.signal,
        headers:{"X-Echo-Upload":"1","X-Echo-Account":account.id,...(type ? {"Content-Type":type} : {})}});
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw Error(typeof data.detail==="string" ? data.detail : "暂时无法整理，请重试。");
      }
      return res;
    };
    const path = "recordings/" + encodeURIComponent(voice.id);
    try {
      let transcript = voice.transcript;
      if (!transcript) {
        setPhase("正在转写…");
        const audio = await (await request(path+"/audio","GET")).blob();
        const reply = await (await request("audio","POST",audio,audio.type)).json();
        transcript = reply.transcript?.trim();
        if (!transcript) throw Error("没听清录音里的内容，原音仍可回放。");
        await request(path+"/transcript","PUT",JSON.stringify({text:transcript}),"application/json");
      }
      setPhase("正在整理…");
      await request("agent/execute","POST",JSON.stringify({id:voice.id,text:transcript}),"application/json");
      onChanged();
    } catch(e) {
      if (!control.signal.aborted) {warn(e.message);onChanged();}
    } finally {
      if (active.current===control) active.current=null;
      if (!control.signal.aborted) setPhase("");
    }
  }
  return <div className="saved-voice-organize">
    <button type="button" disabled={!!phase || remaining === 0} onClick={organize}>{phase || (error ? "重试整理" : "整理这条便签")}</button>
    {phase && <small role="status">{phase}</small>}
    {error && <p role="alert">{error}</p>}
    {remaining === 0 && <small>今日整理次数已用完。原音仍可播放。</small>}
  </div>;
}

export function Sheet({
  note,
  voiceItem,
  account,
  entries,
  enabled,
  change,
  close,
  api,
  merge,
  open,
  refresh,
  date,
  remaining,
  voiceChanged,
}) {
  const dialog = useRef(null);
  const voice = voiceItem || note?.voice;
  const captured = voiceItem?.captured || note?.created;
  const title = voice ? "语音便签" : "便签";
  const [picked, pick] = useState("");
  const [matches, set] = useState([]);
  const [error, warn] = useState("");
  useEffect(() => {
    dialog.current.showModal();
  }, []);
  useEffect(() => {
    let active = true;
    if (enabled && note)
      api("notes/" + note.id + "/similar")
        .then((r) => {
          if (active) set(r.ids);
        })
        .catch((e) => {
          if (active) warn(e.message);
        });
    return () => {
      active = false;
    };
  }, [note?.id, enabled]);
  return (
    <dialog
      ref={dialog}
      aria-label={title}
      onClose={close}
      onClick={(e) => {
        if (e.target === dialog.current) dialog.current.close();
      }}
    >
      <div className="sheet">
        <header>
          <small>{title}{captured && "　"+date(captured)}</small>
          <span />
          {note && <PinButton note={note} change={change} />}
          <button aria-label="关闭" onClick={close}>
            <X size={19} />
          </button>
        </header>
        {voiceItem && <>
          {voiceItem.summary && <section className="voice-note-part"><h3>摘要</h3><p>{voiceItem.summary}</p></section>}
          {voiceItem.todos?.length > 0 && <section className="voice-note-part"><h3>待办</h3><ul>{voiceItem.todos.map((todo,i)=><li key={i}>{todo}</li>)}</ul></section>}
          {voiceItem.audio_available && <VoiceDetails account={account} voice={{id:voiceItem.id,transcript:voiceItem.transcript}} body=""/>}
          {!voiceItem.audio_available && voiceItem.transcript && <details><summary>转写原文</summary><p>{voiceItem.transcript}</p></details>}
          {account && voiceItem.from_device === false && voiceItem.audio_available && !voiceItem.summary &&
            <OrganizeSavedVoice voice={voiceItem} account={account} remaining={remaining} onChanged={voiceChanged}/>}
          {voiceItem.stage === "error" && <p>处理未完成。{voiceItem.audio_available ? "可回放原音。" : "尚未收到原音。"}</p>}
          {voiceItem.stage === "quota_exhausted" && <p>今日整理次数已用完。</p>}
          {["saving","transcribing","summarizing"].includes(voiceItem.stage) && <p role="status">正在处理，完成后会显示在这里。</p>}
        </>}
        {note && <>
        {!voiceItem && (note.voice?.summary === note.body ? <div className="voice-note-summary"><h3>摘要</h3><p>{note.body}</p></div> : <p>{note.body}</p>)}
        {note.source_ids?.map((id) => (
          <button key={id} className="hint" onClick={() => open(id)}>
            原始便签 · {entries.find((x) => x.id === id)?.body.slice(0, 26)}
          </button>
        ))}
        {!voiceItem && note.voice && <VoiceDetails account={account} voice={note.voice} body={note.body} />}
        {!voiceItem && !note.voice && note.original !== note.body && (
          <details>
            <summary>查看原文</summary>
            <p>{note.original}</p>
          </details>
        )}
        <h3>
          {enabled && note.suggestion
            ? "建议归入「" + note.suggestion + "」"
            : "分类"}
        </h3>
        <div className="topics">
          {["产品设计", "会议纪要", "工作项目", "学习成长", "生活随记"].map(
            (t) => (
              <button
                key={t}
                aria-pressed={note.topic === t}
                onClick={() =>
                  change(note, { topic: note.topic === t ? "" : t })
                }
              >
                {t}
              </button>
            ),
          )}
        </div>
        {enabled && matches.length > 0 && (
          <>
            <h3>
              <Sparkles size={16} /> 内容相近
            </h3>
            {matches
              .map((id) => entries.find((i) => i.id === id))
              .filter(Boolean)
              .map((i) => (
                <details key={i.id}>
                  <summary>{i.body.slice(0, 38)}</summary>
                  <p>{i.body}</p>
                  <Knowledge
                    pair={[note.id, i.id]}
                    {...{ api, refresh, entries, open, remaining }}
                  />
                  <button
                    className="send"
                    onClick={() => merge(note, i).catch((e) => warn(e.message))}
                  >
                    合并为新便签 · 保留原文
                  </button>
                </details>
              ))}
          </>
        )}
        <details>
          <summary>选择其他便签融合</summary>
          <select
            aria-label="选择另一条便签"
            value={picked}
            onChange={(e) => pick(e.target.value)}
            style={{ maxWidth: "100%", padding: 10, marginTop: 10 }}
          >
            <option value="">选择便签</option>
            {entries
              .filter((e) => e.tool === "note" && e.id !== note.id)
              .map((e) => (
                <option key={e.id} value={e.id}>
                  {date(e.created)} · {e.body.slice(0, 40)}
                </option>
              ))}
          </select>
          {picked && (
            <Knowledge
              key={picked}
              pair={[note.id, picked]}
              {...{ api, refresh, entries, open, remaining }}
            />
          )}
        </details>
        {error && <p role="alert">{error}</p>}
        <Related note={note} enabled={enabled} entries={entries} />
        </>}
      </div>
    </dialog>
  );
}
