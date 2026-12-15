import { PilotAccess, usePilotDevice, usePilotQuota } from "./PilotAccess";
import PilotVoice from "./PilotVoice";
import PilotDeviceSetup, { linkLabel } from "./PilotDeviceSetup";
import { requestId } from "./request-id.js";
import Knowledge from "./Knowledge";
import Meeting from "./Meeting";
import {useBoardVoiceNotes, VoiceCard} from "./VoiceNotes";
import { CardOpen, Sheet, PinButton } from "./Sheet";
import React, { useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  AudioLines,
  ArrowUpRight,
  Search,
  Check,
  Bell,
  NotebookPen,
  CircleCheck,
  Square,
} from "lucide-react";
import "./ui.css";

const names = {
  all: "全部",
  note: "笔记",
  create_todo: "待办",
  create_reminder: "提醒",
  search_notes: "搜索记录",
  get_todos: "未完成待办",
};
const icons = {
  note: NotebookPen,
  create_todo: CircleCheck,
  create_reminder: Bell,
};
const date = (t) =>
  new Date(t).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Shanghai",
  });
async function api(url, method, body) {
  const res = await fetch("/api/" + url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok)
    throw Object.assign(Error(
      typeof data.detail === "string" ? data.detail : "请检查输入内容",
    ), {status:res.status});
  return data;
}
function App({account, logout, onSessionLost}) {
  const [kind, choose] = useState("note"),
    [when, schedule] = useState("");
  const [data, set] = useState({ entries: [], left: "—" }),
    [tab, select] = useState("all"),
    [q, search] = useState(""),
    [text, edit] = useState(""),
    [trace, show] = useState(null),
    [error, warn] = useState(""),
    [busy, lock] = useState(false),
    [now, tick] = useState(Date.now());
  const lookup = useRef(),
    field = useRef(),
    retry = useRef();
  const [relatedEnabled, enableRelated] = useState(() => {
    try {
      return localStorage.getItem(account ? "echo-pilot-related-" + account.id : "echo-related-enabled") !== "off";
    } catch {
      return true;
    }
  });
  function changeRelated(enabled) {
    enableRelated(enabled);
    try {
      localStorage.setItem(account ? "echo-pilot-related-" + account.id : "echo-related-enabled", enabled ? "on" : "off");
    } catch {
      /* keep the current page setting when storage is unavailable */
    }
  }
  const stateGeneration = useRef(0);
  const [livePlan, updatePlan] = useState();
  const plan = livePlan ?? account?.plan;
  function setRemaining(data) {
    stateGeneration.current++;
    set((current) => ({ ...current, left: data === null || typeof data === "number" ? data : data?.remaining }));
    if (data?.plan === "free" || data?.plan === "pro") updatePlan(data.plan);
  }
  usePilotQuota(account, setRemaining);
  async function refresh() {
    const generation = ++stateGeneration.current;
    const state = await api("state").catch(e => { if (account && e.status === 401) void onSessionLost(); throw e; });
    if (generation === stateGeneration.current) set(state);
  }
  useEffect(() => {
    refresh().catch(() => warn("暂时无法加载笔记，请刷新重试"));
    const id = setInterval(() => tick(Date.now()), 5000);
    const update = () => {
      if (!document.hidden) refresh().catch(() => {});
    };
    const sync = setInterval(update, 15000);
    const shortcuts = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        lookup.current.focus();
        lookup.current.select();
      }
    };
    window.addEventListener("focus", update);
    window.addEventListener("keydown", shortcuts);
    return () => {
      clearInterval(id);
      clearInterval(sync);
      window.removeEventListener("focus", update);
      window.removeEventListener("keydown", shortcuts);
    };
  }, []);
  const due = data.entries.filter(
    (i) => !i.done && i.due && Date.parse(i.due) <= now,
  );
  const [selected, open] = useState(null);
  const [deviceStatus, setDeviceStatus] = useState(null);
  const [deviceOpen, setDeviceOpen] = useState(false);
  const [deviceRecheck, setDeviceRecheck] = useState(0);
  usePilotDevice(account, setDeviceStatus, deviceRecheck);
  const [voiceRevision, setVoiceRevision] = useState(0);
  const voiceNotes = useBoardVoiceNotes(deviceStatus, account, voiceRevision);
  function voiceChanged() {
    setVoiceRevision(n => n+1);
    refresh().catch(() => {});
  }
  const [deletedDeviceAudio, setDeletedDeviceAudio] = useState([]);
  async function deleteDeviceRecording(id) {
    const response = await fetch("/api/recordings/" + encodeURIComponent(id) + "?source=device", {
      method:"DELETE",headers:{"X-Echo-Upload":"1","X-Echo-Account":account.id}
    });
    if (response.status === 401) void onSessionLost();
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw Error(typeof data.detail === "string" ? data.detail : "暂时无法删除录音，请重试");
    }
    setDeletedDeviceAudio(list => [...list,id]);
    voiceChanged();
  }
  const [topic, group] = useState("");
  const currentVoice = voiceNotes.find(i => i.id === selected);
  const current = data.entries.find(i => i.id === selected || (currentVoice && (i.id === currentVoice.note_id || i.voice?.id === currentVoice.id)));
  async function change(note, patch) {
    try {
      await api("notes/" + note.id, "PUT", patch);
      if ("topic" in patch) group("");
      await refresh();
    } catch (e) {
      window.alert(e.message);
    }
  }
  async function merge(a, b) {
    const res = await api("notes/" + a.id + "/merge/" + b.id, "POST", {});
    await refresh();
    filter("all");
    open(res.id);
  }
  const rows = data.entries.filter(
    (i) =>
      (tab === "all" ||
        i.tool === tab ||
        (tab === "get_todos" && i.tool === "create_todo" && !i.done)) &&
      (!topic || i.topic === topic) &&
      [i.body, i.original, i.topic]
        .join(" ")
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  const voiceEntries = new Map(data.entries.filter(i=>i.voice).map(i=>[i.voice.id,i]));
  const entriesById = new Map(data.entries.map(i=>[i.id,i]));
  for (const item of voiceNotes) if (item.note_id && entriesById.has(item.note_id)) voiceEntries.set(item.id, entriesById.get(item.note_id));
  const voiceEntryIds = new Set([...voiceEntries].filter(([id])=>voiceNotes.some(item=>item.id===id)).map(([,i])=>i.id));
  const otherRows = rows.filter(i=>!voiceEntryIds.has(i.id) && !deletedDeviceAudio.includes(i.voice?.id));
  const visibleVoice = (tab==="all" || tab==="note") ? voiceNotes.filter(i=>{
    if (deletedDeviceAudio.includes(i.id)) return false;
    const entry = voiceEntries.get(i.id);
    return (!topic || entry?.topic===topic) &&
      (!q || [i.summary,i.transcript,entry?.topic,...(i.todos || [])].join(" ").toLowerCase().includes(q.toLowerCase()));
  }) : [];
  const shownCount = otherRows.length + visibleVoice.length;
  function filter(t) {
    group("");
    select(t);
    search("");
    show(null);
  }
  async function submit() {
    if (!text.trim() || busy) return;
    lock(true);
    warn("");
    try {
      if (
        kind === "create_reminder" &&
        (!when || Date.parse(when) <= Date.now())
      )
        throw Error("请选择未来的提醒时间");
      const draft = {
        kind,
        text,
        ...(kind === "create_reminder"
          ? { when: new Date(when).toISOString() }
          : {}),
      };
      if (
        !retry.current ||
        retry.current.text !== text ||
        retry.current.kind !== kind ||
        retry.current.when !== draft.when
      )
        retry.current = { ...draft, id: requestId() };
      const result = await api("run", "POST", retry.current);
      await refresh();
      retry.current = null;
      edit("");
      choose("note");
      schedule("");
      filter(result.tool === "get_todos" ? "get_todos" : "all");
      if (result.tool === "search_notes") search(result.body);
      show(result);
    } catch (e) {
      warn(e.message);
    } finally {
      lock(false);
    }
  }
  async function toggle(i) {
    try {
      await api("items/" + i.id, "PUT", { done: !i.done });
      await refresh();
      show(null);
    } catch (e) {
      warn(e.message);
    }
  }
  return (
    <main>
      {account && <div className="pilot-user"><span>{account.display_name}{plan && <b className="pilot-plan" data-pro={plan==="pro"}>{plan==="pro" ? "Pro" : "Free"}</b>}</span><button onClick={logout}>退出登录</button></div>}
      <header>
        <AudioLines size={31} />
        <strong>回响笔记</strong>
        <small>ECHO DESK</small>
        <span />
        <button type="button" aria-haspopup={account ? "dialog" : undefined} onClick={() => {
          if (account) { setDeviceOpen(true); return; }
          const device = document.getElementById("echo-device");
          if (device) { device.open = true; device.scrollIntoView({ behavior: "smooth", block: "center" }); device.querySelector("summary")?.focus({ preventScroll: true }); }
        }} className={account ? "pilot-device-trigger" : undefined}>设备{account && <small aria-live="polite" data-online={deviceStatus?.connection === "connected"}>{linkLabel(deviceStatus)}</small>}</button>
        <button
          onClick={() => {
            filter("get_todos");
            document
              .querySelector("nav")
              .scrollIntoView({ behavior: "smooth" });
          }}
        >
          <CircleCheck size={17} />
          待完成{" "}
          {
            data.entries.filter((i) => i.tool === "create_todo" && !i.done)
              .length
          }
        </button>
      </header>
      {due.length > 0 && (
        <button className="alert" onClick={() => filter("create_reminder")}>
          到点了 · {due[0].body}（共 {due.length} 条）
        </button>
      )}
      <section>
        <div className="wave" aria-hidden>
          {Array.from({ length: 94 }, (_, i) => (
            <i
              key={i}
              style={{
                height:
                  5 +
                  Math.pow(Math.sin(i * 0.12), 2) *
                    (28 + 55 * Math.sin(i * 0.055) ** 2) *
                    (0.32 + 0.68 * Math.sin(i * 7.74) ** 2),
              }}
            />
          ))}
        </div>
        <small>
          今日手记　/　
          {new Date(now).toLocaleDateString("zh-CN", {
            month: "long",
            day: "numeric",
            weekday: "long",
          })}
        </small>
        <h1>此刻，想记点什么？</h1>
        <article>
          <div className="modes">
            {Object.entries(icons).map(([key, Icon]) => (
              <button
                key={key}
                aria-pressed={kind === key}
                disabled={busy}
                onClick={() => {
                  choose(key);
                  warn("");
                  show(null);
                  field.current.focus();
                }}
              >
                <Icon size={16} />
                {names[key]}
              </button>
            ))}
          </div>
          {kind === "create_reminder" && (
            <label className="time">
              提醒时间
              <input
                type="datetime-local"
                value={when}
                onChange={(e) => schedule(e.target.value)}
              />
            </label>
          )}
          <textarea
            ref={field}
            maxLength={16000}
            value={text}
            onChange={(e) => edit(e.target.value)}
            disabled={busy}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submit();
            }}
            placeholder={
              kind === "note"
                ? "写下灵感、会议重点或一段想法…"
                : kind === "create_todo"
                  ? "接下来要做什么？"
                  : "想提醒自己做什么？"
            }
          />
          <footer>
            <small>⌘ + Enter 保存</small>
            <span />
            {data.left !== "—" && (
              <span className="usage" aria-live="polite">
                <b>AI 整理 · {data.left === null ? "不限次数" : `今天还能用 ${data.left} 次`}</b>
              </span>
            )}
            <button
              className="send"
              disabled={busy || !text.trim()}
              onClick={submit}
            >
              {busy
                ? "保存中…"
                : kind === "note"
                  ? "保存笔记"
                  : kind === "create_todo"
                    ? "添加待办"
                    : "设置提醒"}
              <ArrowUpRight size={18} />
            </button>
          </footer>
        </article>
        {!account && <Meeting
          entries={data.entries}
          remaining={data.left}
          openNote={open}
          onDeviceStatus={setDeviceStatus}
          {...{
            text,
            api,
            warn,
            edit,
            field,
            choose,
            show,
            busy,
            refresh,
            setRemaining,
          }}
        />}
        {account && <PilotVoice account={account} remaining={data.left} onSessionLost={onSessionLost} onChanged={voiceChanged}/>}
        {error && <p role="alert">{error}</p>}
        {trace && (
          <p role="status" className="saved">
            <Check size={16} />
            {names[trace.tool]}已保存
          </p>
        )}
      </section>
      {account && deviceOpen && <PilotDeviceSetup status={deviceStatus} recordings={voiceNotes.filter(i => i.from_device && i.audio_available && !deletedDeviceAudio.includes(i.id))}
        date={date} close={() => setDeviceOpen(false)} onRefresh={() => { setDeviceStatus(null); setDeviceRecheck(n => n+1); }}
        account={account} onDelete={deleteDeviceRecording}/>}
      <details className="ask"><summary>✧　问问我的便签</summary><Knowledge key={account?.id ?? "local"} historyKey={account?.id ? "echo-pilot-ask-history:" + account.id : undefined}
        {...{api,refresh,open}} remaining={data.left} entries={data.entries}/></details>
      <h2>
        我的便签 <small>{shownCount} 条记录</small>
      </h2>
      <nav>
        {["all", ...Object.keys(icons)].map((k) => (
          <button
            key={k}
            className={tab === k ? "active" : ""}
            onClick={() => filter(k)}
          >
            {names[k]}
          </button>
        ))}
        <span />
        <label className="related-switch">
          相关推荐
          <input
            type="checkbox"
            role="switch"
            checked={relatedEnabled}
            onChange={(e) => changeRelated(e.target.checked)}
          />
        </label>
        <label className="record-search">
          <Search size={17} />
          <input
            type="search"
            ref={lookup}
            value={q}
            onChange={(e) => {
              search(e.target.value);
              show(null);
            }}
            placeholder="搜索记录　⌘ K"
          />
        </label>
      </nav>
      {tab === "get_todos" && (
        <button onClick={() => filter("all")}>仅看未完成待办 ×</button>
      )}
      <div className="topics">
        {Array.from(
          new Set(data.entries.map((i) => i.topic).filter(Boolean)),
        ).map((t) => (
          <button
            key={t}
            aria-pressed={topic === t}
            onClick={() => {
              select("note");
              group(topic === t ? "" : t);
            }}
          >
            # {t}
          </button>
        ))}
      </div>
      <div className="board">
        {[
          ...visibleVoice.map(item => ({item, timestamp:item.captured, pinned:voiceEntries.get(item.id)?.pinned})),
          ...otherRows.map(entry => ({entry, timestamp:entry.created, pinned:entry.pinned})),
        ].sort((a,b)=>Number(Boolean(b.pinned))-Number(Boolean(a.pinned)) || Date.parse(b.timestamp)-Date.parse(a.timestamp)).map(({item,entry:i}) => {
          if (item) return <VoiceCard key={item.id} entry={voiceEntries.get(item.id)}
            enabled={relatedEnabled} {...{item,change,date,open}}/>;
          const Icon = icons[i.tool],
            note = i.tool === "note";
          return (
            <div
              className={
                "row " + (note ? "note-card " : "") + (i.done ? "done " : "") + (i.pinned ? "pinned" : "")
              }
              key={i.id}
            >
              {note && <CardOpen label={i.body} open={() => open(i.voice?.id && voiceNotes.some(v=>v.id===i.voice.id) ? i.voice.id : i.id)}/>}
              <div className="meta">
                <Icon size={16} />
                {note ? (i.voice ? "语音便签" : "便签") : names[i.tool]}
                {i.topic && <span className="note-topic">{i.topic}</span>}
                <span className="meta-spacer" />
                {note ? (
                  <PinButton note={i} change={change} />
                ) : (
                  <button onClick={() => toggle(i)}>
                    {i.done ? <Check /> : <Square size={18} />}
                    {i.done ? "已完成" : "完成"}
                  </button>
                )}
              </div>
              {note ? (
                <p className="excerpt">{i.body}</p>
              ) : (
                <div>{i.body}</div>
              )}
              {i.due && <b>提醒时间 · {date(i.due)}</b>}
              {relatedEnabled && i.suggestion && (
                <button
                  className="hint card-action"
                  onClick={() => change(i, { topic: i.suggestion })}
                >
                  <span>✧　建议归入「{i.suggestion}」 ＋</span>
                </button>
              )}
              <small>{date(i.created)}</small>
            </div>
          );
        })}
      </div>
      {(current || currentVoice) && (
        <Sheet
          remaining={data.left}
          key={selected}
          voiceItem={currentVoice}
          voiceChanged={voiceChanged}
          account={account}
          note={current}
          entries={data.entries}
          enabled={relatedEnabled}
          close={() => open(null)}
          {...{ change, api, merge, date,open,refresh }}
        />
      )}
      {!shownCount && (
        <aside>
          <NotebookPen />
          <h3>
            {q
              ? "没有找到匹配的记录"
              : tab === "all"
                ? "还没有记录"
                : "暂无" + names[tab]}
          </h3>
          {q ? "换个关键词试试" : "写点想法，或录下这次讨论"}
        </aside>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")).render(<PilotAccess Workspace={App} />);
