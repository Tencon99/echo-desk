import Meeting from "./Meeting";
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
    throw Error(
      typeof data.detail === "string" ? data.detail : "请检查输入内容",
    );
  return data;
}
function App() {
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
  async function refresh() {
    set(await api("state"));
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
  const rows = data.entries.filter(
    (i) =>
      (tab === "all" ||
        i.tool === tab ||
        (tab === "get_todos" && i.tool === "create_todo" && !i.done)) &&
      i.original.toLowerCase().includes(q.toLowerCase()),
  );
  function filter(t) {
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
        retry.current = { ...draft, id: crypto.randomUUID() };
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
      <header>
        <AudioLines size={31} />
        <strong>回响笔记</strong>
        <small>ECHO DESK</small>
        <span />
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
            {data.left <= 2 && "今天还能保存 " + data.left + " 条"}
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
        <Meeting {...{ text, api, warn, edit, field, choose, show, busy }} />
        {error && <p role="alert">{error}</p>}
        {trace && (
          <p role="status" className="saved">
            <Check size={16} />
            {names[trace.tool]}已保存
          </p>
        )}
      </section>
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
        <label>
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
      {rows.map((i) => {
        const Icon = icons[i.tool];
        return (
          <div className={"row " + (i.done ? "done" : "")} key={i.id}>
            <Icon size={20} />
            <div>
              <small>
                {names[i.tool]}　{date(i.created)}
              </small>
              <div>{i.body}</div>
              {i.due && <b>提醒时间 · {date(i.due)}</b>}
            </div>
            <span />
            {i.tool !== "note" && (
              <button onClick={() => toggle(i)}>
                {i.done ? <Check /> : <Square size={18} />}
                {i.done ? "已完成" : "完成"}
              </button>
            )}
          </div>
        );
      })}
      {!rows.length && (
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
createRoot(document.getElementById("root")).render(<App />);
