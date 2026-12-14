import Meeting from "./Meeting";
import React, { useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  AudioLines,
  Mic,
  ArrowUpRight,
  Search,
  Check,
  Bell,
  NotebookPen,
  CircleCheck,
  Square,
  HardDrive,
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
const examples = [
  "记录 今天的讨论重点是",
  "添加待办 确认会议时间",
  "明天上午9点提醒我发方案",
  "查看待办",
];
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
  const [data, set] = useState({ entries: [], left: "—" }),
    [tab, select] = useState("all"),
    [q, search] = useState(""),
    [text, edit] = useState(""),
    [trace, show] = useState(null),
    [error, warn] = useState(""),
    [busy, lock] = useState(false),
    [now, tick] = useState(Date.now()),
    [mic, listen] = useState(null);
  const field = useRef(),
    retry = useRef();
  async function refresh() {
    set(await api("state"));
  }
  useEffect(() => {
    refresh().catch(() => warn("无法连接本地服务，请刷新重试"));
    const id = setInterval(() => tick(Date.now()), 5000);
    return () => clearInterval(id);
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
      if (retry.current?.text !== text)
        retry.current = { text, id: crypto.randomUUID() };
      const result = await api("run", "POST", retry.current);
      await refresh();
      retry.current = null;
      edit("");
      filter(result.tool === "get_todos" ? "get_todos" : "all");
      if (result.tool === "search_notes") search(result.body);
      show(result);
    } catch (e) {
      warn(e.message);
    } finally {
      lock(false);
    }
  }
  function voice() {
    if (mic) {
      mic.stop();
      return;
    }
    const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Speech) return warn("浏览器不支持语音输入，请用 Chrome 或键盘输入");
    if (!confirm("浏览器可能将语音发送到其识别服务。是否启用语音输入？"))
      return;
    const r = new Speech();
    r.lang = "zh-CN";
    r.onresult = (e) => edit((s) => s + e.results[0][0].transcript);
    r.onerror = () => warn("语音识别失败，请检查麦克风权限和网络");
    r.onend = () => listen(null);
    warn("");
    r.start();
    listen(r);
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
        <HardDrive size={16} />
        本机存储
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
          <textarea
            ref={field}
            maxLength={16000}
            value={text}
            onChange={(e) => edit(e.target.value)}
            disabled={busy}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submit();
            }}
            placeholder="输入想法、会议原文，或粘贴 HTTPS 音频链接…"
          />
          <footer>
            <button onClick={voice} disabled={busy}>
              <Mic size={17} />
              {mic ? "停止录音" : "语音输入"}
            </button>
            <span />
            今日还可写入 {data.left} 次
            <button
              className="send"
              disabled={!!mic || busy || !text.trim()}
              onClick={submit}
            >
              {busy ? "处理中" : "执行"}
              <ArrowUpRight size={18} />
            </button>
          </footer>
        </article>
        <div className="examples">
          试一试
          {examples.map((v, i) => (
            <button
              key={v}
              onClick={() => {
                edit(v);
                field.current.focus();
              }}
            >
              {["记笔记", "加待办", "设提醒", "查待办"][i]}
            </button>
          ))}
        </div>
        <Meeting {...{ text, api, warn, edit, field }} />
        {error && <p role="alert">{error}</p>}
        {trace && (
          <details open>
            <summary>
              已执行 · {names[trace.tool]}　{trace.ids.length} 条
            </summary>
            <code>{trace.tool}</code>　{trace.body} →{" "}
            {["get_todos", "search_notes"].includes(trace.tool)
              ? "查询完成"
              : "已保存"}
          </details>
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
            value={q}
            onChange={(e) => {
              search(e.target.value);
              show(null);
            }}
            placeholder="搜索记录"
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
                ? "从第一条手记开始"
                : "暂无" + names[tab]}
          </h3>
          {q ? "换个关键词试试" : "在上方输入内容，按 ⌘ + Enter 执行"}
        </aside>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")).render(<App />);
