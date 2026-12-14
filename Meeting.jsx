import React, { useEffect, useState } from "react";
import { AudioLines, NotebookPen } from "lucide-react";
import { openDB } from "idb";
const db = openDB("echo-desk", 1, {
  upgrade(d) {
    d.createObjectStore("clips");
    d.createObjectStore("parts");
  },
});
const range = (id) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
async function read(clip) {
  return new Blob(await (await db).getAll("parts", range(clip.id)), {
    type: clip.type,
  });
}

function Clip({ clip, reload, organize, loading }) {
  const [url, set] = useState("");
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );
  async function remove() {
    if (!confirm("永久删除这段本机录音？")) return;
    const tx = (await db).transaction(["parts", "clips"], "readwrite");
    tx.objectStore("parts").delete(range(clip.id));
    tx.objectStore("clips").delete(clip.id);
    await tx.done;
    reload();
  }
  return (
    <div className="clip">
      {new Date(clip.time).toLocaleString("zh-CN")} ·{" "}
      {clip.complete ? "已保存" : "中断草稿"}
      {url ? (
        <>
          <audio controls src={url} />
          <a
            href={url}
            download={
              "回响-" +
              clip.time +
              (clip.type.includes("mp4") ? ".m4a" : ".webm")
            }
          >
            导出
          </a>
        </>
      ) : (
        <button
          onClick={async () => set(URL.createObjectURL(await read(clip)))}
        >
          回放与导出
        </button>
      )}
      <button disabled={loading} onClick={() => organize(clip)}>
        本机转写
      </button>
      <button onClick={remove}>删除</button>
    </div>
  );
}
export default function Meeting({ text, api, warn, edit, field }) {
  const [clips, list] = useState([]),
    [rec, setRec] = useState(null),
    [paused, pause] = useState(false),
    [loading, load] = useState(false),
    [minutes, result] = useState(null),
    [task, track] = useState(localStorage.echoTask || "");
  async function reload() {
    list((await (await db).getAll("clips")).sort((a, b) => b.time - a.time));
  }
  useEffect(() => {
    reload().catch(() => warn("浏览器无法保存录音，请检查存储权限"));
  }, []);
  async function record() {
    let stream;
    try {
      warn("");
      await db;
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const r = new MediaRecorder(stream),
        clip = { id: crypto.randomUUID(), time: Date.now(), type: r.mimeType };
      let index = 0,
        writes = Promise.resolve();
      r.ondataavailable = (e) => {
        if (!e.data.size) return;
        writes = writes.then(async () => {
          clip.type = e.data.type;
          const tx = (await db).transaction(["clips", "parts"], "readwrite");
          tx.objectStore("clips").put(clip, clip.id);
          tx.objectStore("parts").put(e.data, [clip.id, index++]);
          await tx.done;
        });
        writes.catch(() => {
          if (r.state !== "inactive") r.stop();
          warn("本机存储失败，请检查可用空间");
        });
      };
      r.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        try {
          await writes;
          if (index)
            await (await db).put("clips", { ...clip, complete: true }, clip.id);
          else warn("未收到音频");
        } catch {
          warn("未保存全部录音，请导出已有分片");
        } finally {
          setRec(null);
          pause(false);
          reload();
        }
      };
      r.start(2000);
      setRec(r);
    } catch {
      stream?.getTracks().forEach((t) => t.stop());
      warn("无法录音，请检查浏览器麦克风权限");
    }
  }
  async function organize(clip, resume = false) {
    if (
      !resume &&
      !confirm(
        clip
          ? "由本机转写录音，结果会填入编辑框，原录音仍保留在浏览器。继续？"
          : "将输入内容提交给阿里云整理，可能产生费用。继续？",
      )
    )
      return;
    load(true);
    warn("");
    result(null);
    try {
      let out;
      if (resume) out = { task };
      else if (clip) {
        const resp = await fetch("/api/audio", {
          method: "POST",
          headers: { "X-Echo-Upload": "1" },
          body: await read(clip),
        });
        out = await resp.json();
        if (!resp.ok) throw Error(out.detail);
        fill(out.transcript);
        return;
      } else out = await api("organize", "POST", { text: text.trim() });
      for (let n = 0; out.task; n++) {
        track(out.task);
        localStorage.echoTask = out.task;
        if (n >= 120) throw Error("任务仍在处理，可稍后继续查询");
        if (!resume || n) await new Promise((r) => setTimeout(r, 5000));
        out = await api("organize/" + out.task);
      }
      delete localStorage.echoTask;
      track("");
      result(out);
    } catch (e) {
      warn(e.message);
    } finally {
      load(false);
    }
  }
  function fill(value) {
    edit(value);
    field.current.focus();
  }
  return (
    <>
      <div className="actions">
        {rec ? (
          <>
            <button
              onClick={() => {
                paused ? rec.resume() : rec.pause();
                pause(!paused);
              }}
            >
              {paused ? "继续录音" : "暂停录音"}
            </button>
            <button className="alert" onClick={() => rec.stop()}>
              结束并保存
            </button>
          </>
        ) : (
          <button onClick={record}>
            <AudioLines size={18} />
            离线录音
          </button>
        )}
        <button
          disabled={loading || (!task && !text.trim())}
          onClick={() => organize(null, !!task)}
        >
          <NotebookPen size={17} />
          {loading ? "正在整理…" : task ? "继续查询" : "整理摘要与待办"}
        </button>
        {task && !loading && (
          <button
            onClick={() => {
              track("");
              delete localStorage.echoTask;
            }}
          >
            放弃查询
          </button>
        )}
      </div>
      {!!clips.length && (
        <details open>
          <summary>本机录音 · {clips.length}　仅保存在此浏览器</summary>
          {clips.map((c) => (
            <Clip
              key={c.id}
              clip={c}
              reload={reload}
              organize={organize}
              loading={loading || !!task}
            />
          ))}
        </details>
      )}
      {minutes && (
        <details open>
          <summary>会议摘要 · 点击填入后执行保存</summary>
          <p>{minutes.summary}</p>
          <button onClick={() => fill("记录 " + minutes.summary)}>
            填入摘要
          </button>
          {minutes.todos.map((t, i) => (
            <button key={i} onClick={() => fill("添加待办 " + t)}>
              ＋ {t}
            </button>
          ))}
        </details>
      )}
    </>
  );
}
