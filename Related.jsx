import React, { useEffect, useRef, useState } from "react";

function displayDate(created) {
  const d = new Date(created);
  return created && Number.isFinite(d.getTime()) ? d.toLocaleDateString("zh-CN") : "";
}

export default function Related({ note, enabled = false, entries = [] }) {
  const id = note.id;
  const [open, setOpen] = useState(false);
  const [matches, setMatches] = useState(null);
  const [confirmed, setConfirmed] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lookup = useRef(null);
  async function request(path, body, signal) {
    const res = await fetch("/api/related/" + path, { method:body ? "POST" : "GET", headers: {
      "Content-Type": "application/json", "X-Echo-Related": "1"
    }, body: body && JSON.stringify(body), signal });
    const data = await res.json();
    if (!res.ok) throw Error(typeof data.detail === "string" ? data.detail : "无法完成关联");
    return data;
  }
  useEffect(() => {
    if (!open) return;
    let current=true;
    request("confirmed/" + id).then(out => {
      if(current) setConfirmed(out.matches);
    }).catch(e => {if(current) setError(e.message);});
    return () => {current=false;};
  },[id,open]);
  useEffect(() => {
    if(!enabled) setMatches(null);
    return () => { lookup.current?.abort(); };
  }, [enabled,id]);
  async function action(kind, item) {
    setBusy(true); setError("");
    try {
      if (kind === "lookup") {
        const pending = new AbortController();
        lookup.current = pending;
        setMatches(null);
        const out = await request(kind, {note_id:id, consent:true},pending.signal);
        if(!pending.signal.aborted) setMatches(out.matches);
      } else {
        await request(kind, {note_id:id, related_id:item.id});
        if(kind === "confirm") setConfirmed(list => [...list.filter(x => x.id !== item.id),item]);
        if(kind === "unlink") setConfirmed(list => list.filter(x => x.id !== item.id));
        if(kind !== "unlink") setMatches(list => (list || []).filter(x => x.id !== item.id));
      }
    } catch (e) { if(e.name !== "AbortError") setError(e.message || "暂时不可用"); }
    finally { setBusy(false); }
  }
  function card(item, accepted) {
    const target = entries.find(n => n.id === item.id) || item;
    const original = target.body || item.excerpt;
    const title = target.title || original.trim().split(/[\n。！？]/)[0].slice(0,45);
    const date = displayDate(target.created);
    return <details key={item.id}>
      <summary>{accepted ? "已关联" : "待确认推荐"} · {title}{date ? " · " + date : ""}</summary>
      <p>{item.excerpt}</p>
      <details>
        <summary>查看完整原文</summary><p>{original}</p>
        {!accepted && <button disabled={busy} onClick={() => action("confirm",item)}>确认关联</button>}
      </details>
      {accepted
        ? <button disabled={busy} onClick={() => action("unlink",item)}>解除关联</button>
        : <button disabled={busy} onClick={() => action("dismiss",item)}>忽略推荐</button>}
    </details>;
  }
  return <details className="note-related" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>相关便签</summary>
    {open && <>
      {error && <p role="alert">{error}</p>}
      <p>已确认关联：{confirmed.length} 条</p>
      {confirmed.map(item => card(item,true))}
      {enabled && <>
        <p>只使用相关便签的文字片段，不上传录音，也不会自动关联。</p>
        <button disabled={busy} onClick={() => action("lookup")}>{busy ? "处理中…" : "查找相关"}</button>
        {matches?.length === 0 && <p>没有找到新的相关便签。</p>}
        {matches?.map(item => card(item,false))}
      </>}
    </>}
  </details>;
}
