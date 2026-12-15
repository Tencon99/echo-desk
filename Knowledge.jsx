import React, { useEffect, useState, useRef } from "react";
import { Sparkles } from "lucide-react";
const HISTORY_LIMIT = 5;

function readHistory(key) {
  try {
    const entries = key && JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(entries)
      ? entries.filter((item) => typeof item === "string" && item.length <= 500 && item.trim()).slice(0, HISTORY_LIMIT)
      : [];
  } catch {
    return [];
  }
}

export default function Knowledge({ api, open, entries, refresh, pair, remaining, historyKey }) {
  const [q, edit] = useState(""),
    [out, result] = useState(null),
    [busy, wait] = useState(false),
    [error, warn] = useState(""),
    [semantic, setSemantic] = useState(false);
  const retry = useRef();
  const field = useRef();
  const [questions, setQuestions] = useState(() => readHistory(historyKey));
  useEffect(() => {
    if (!historyKey) return;
    const sync = (event) => {
      if (event.key === historyKey || event.key === null) setQuestions(readHistory(historyKey));
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [historyKey]);
  function remember(question) {
    if (!historyKey || !question) return;
    const next = [question, ...readHistory(historyKey).filter((item) => item !== question)].slice(0, HISTORY_LIMIT);
    try { localStorage.setItem(historyKey, JSON.stringify(next)); } catch {}
    setQuestions(next);
  }
  function clearHistory() {
    try { localStorage.removeItem(historyKey); } catch {}
    setQuestions([]);
    field.current?.focus();
  }
  function changeQuestion(question) {
    edit(question);
    retry.current = null;
    result(null);
    warn("");
  }
  const existing =
    pair && entries.find((e) => pair.every((id) => e.source_ids?.includes(id)));
  if (existing)
    return (
      <button className="hint" onClick={() => open(existing.id)}>
        查看已融合的便签 →
      </button>
    );
  async function run() {
    if (remaining === 0 && !out) return;
    wait(true);
    warn("");
    try {
      if (pair && out) {
        const data = await api("notes/save-fusion/" + out.id, "POST", {});
        await refresh();
        open(data.id);
        return;
      }
      retry.current ??= crypto.randomUUID();
      const response = await api("agent/execute", "POST", {
        id: retry.current,
        mode: pair ? "fuse" : "ask",
        text: pair ? "融合去重" : q.trim(),
        consent: true,
        ...(!pair && semantic ? {semantic:true} : {}),
        pair,
      });
      result(response);
      if (!pair) remember(q.trim());
      await refresh();
    } catch (e) {
      if (!pair && e.status === 404) remember(q.trim());
      warn(e.message);
    } finally {
      wait(false);
    }
  }
  return (
    <div className="knowledge">
      {!pair && (
        <input
          disabled={busy}
          value={q}
          maxLength={500}
          ref={field}
          onChange={(e) => changeQuestion(e.target.value)}
          placeholder="上次评审定了什么？"
          aria-label="输入你的问题"
        />
      )}
      {!pair && !out && <label className="knowledge-semantic" title="使用语义查找时，问题和相关便签文字会发送给查找服务，不发送录音。">
        <input type="checkbox" checked={semantic} disabled={busy} onChange={e => {
          setSemantic(e.target.checked); retry.current = null; warn("");
        }} />
        按意思找
      </label>}
      {pair && !out && <small>融合后可先预览，原便签会保留。</small>}
      {out && (
        <>
          <p>{out.summary}</p>
          <h3>{pair ? "原始便签" : "引用原文 · 点击查看"}</h3>
          {out.refs.map((r, i) => (
            <button
              key={i}
              onClick={() => open(r.id)}
              disabled={!entries.some((e) => e.id === r.id)}
            >
              [{i + 1}]　{r.quote}
            </button>
          ))}
        </>
      )}
      {remaining === 0 && !out && <small>今日智能整理次数已用完，仍可查看原有便签。</small>}
      {error && <p role="alert">{error}</p>}
      {(!out || pair) && (
        <button
          className="send"
          onClick={run}
          disabled={busy || (remaining === 0 && !out) || (!pair && !q.trim())}
        >
          <Sparkles size={16} />
          {busy
            ? "处理中…"
            : pair
              ? out
                ? "保存为新便签"
                : "智能融合去重"
              : "查找答案"}
        </button>
      )}
      {!pair && questions.length > 0 && (
        <section className="knowledge-history" aria-label="最近提问">
          <div className="knowledge-history-head">
            <h3>最近提问</h3>
            <button type="button" onClick={clearHistory} disabled={busy} aria-label="清空最近提问">清空</button>
          </div>
          <ul>
            {questions.map((question) => (
              <li key={question}>
                <button type="button" disabled={busy} onClick={() => {
                  changeQuestion(question);
                  field.current?.focus();
                }}>{question}</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
