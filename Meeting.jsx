import React, { useEffect, useState, useRef } from "react";
import { Mic, FolderOpen, NotebookPen } from "lucide-react";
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
    if (!confirm("永久删除这段录音？")) return;
    const tx = (await db).transaction(["parts", "clips"], "readwrite");
    tx.objectStore("parts").delete(range(clip.id));
    tx.objectStore("clips").delete(clip.id);
    await tx.done;
    reload();
  }
  return (
    <div className="clip">
      <div className="cliptitle">
        {clip.name || "录音"}
        <small>
          {new Date(clip.time).toLocaleString("zh-CN")}
          {!clip.complete && " · 未完成的录音"}
        </small>
      </div>
      {url ? (
        <>
          <audio controls src={url} />
          <a
            href={url}
            download={
              clip.name ||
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
        转成文字
      </button>
      <button onClick={remove}>删除</button>
    </div>
  );
}
export default function Meeting({
  busy,
  text,
  api,
  warn,
  edit,
  field,
  choose,
  show,
}) {
  const [clips, list] = useState([]),
    [rec, setRec] = useState(null),
    [paused, pause] = useState(false),
    [loading, load] = useState(false),
    [minutes, result] = useState(null),
    [task, track] = useState(localStorage.echoTask || "");
  const picker = useRef(null);
  const [elapsed, tick] = useState(0),
    [transcribing, trans] = useState(false);
  useEffect(() => {
    if (!rec || paused) return;
    const timer = setInterval(() => tick((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [rec, paused]);
  async function importAudio(file) {
    if (!file) return;
    warn("");
    show(null);
    if (!/\.(mp3|m4a|wav|ogg|aac|flac|webm)$/i.test(file.name) || !file.size)
      return warn("请选择可以播放的音频文件");
    if (file.size > 104857600)
      return warn("音频太大，请选择 100 MB 以内的文件");
    try {
      const id = crypto.randomUUID(),
        tx = (await db).transaction(["clips", "parts"], "readwrite");
      tx.objectStore("clips").put(
        {
          id,
          time: Date.now(),
          type: file.type,
          name: file.name,
          complete: true,
        },
        id,
      );
      tx.objectStore("parts").put(file, [id, 0]);
      await tx.done;
      await reload();
    } catch {
      warn("导入失败，请检查可用空间后重试");
    }
  }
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
          warn("录音保存失败，请检查剩余空间");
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
          warn("未保存全部录音，请导出已保存的部分");
        } finally {
          setRec(null);
          pause(false);
          reload();
        }
      };
      r.start(2000);
      tick(0);
      setRec(r);
    } catch {
      stream?.getTracks().forEach((t) => t.stop());
      warn("无法录音，请检查浏览器麦克风权限");
    }
  }
  async function organize(clip, resume = false) {
    if (
      !clip &&
      !resume &&
      !confirm(
        "只将这段文字发送给阿里云，生成摘要和待办。可能产生费用，继续吗？",
      )
    )
      return;
    trans(!!clip);
    show(null);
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
      } else
        out = await api("organize", "POST", {
          text: text.trim(),
          text_only: true,
        });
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
      trans(false);
      load(false);
    }
  }
  function fill(value, kind = "note") {
    if (field.current.value.trim() && !confirm("替换还没保存的内容？")) return;
    choose(kind);
    edit(value);
    field.current.focus();
  }
  return (
    <>
      <div className="actions">
        {rec ? (
          <>
            <b className="count">
              {paused ? "已暂停" : "录音中"}　
              {String(Math.floor(elapsed / 60)).padStart(2, "0")}:
              {String(elapsed % 60).padStart(2, "0")}
            </b>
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
          <>
            <button className="record" onClick={record}>
              <Mic size={18} />
              开始录音
            </button>
            <input
              type="file"
              ref={picker}
              hidden
              accept=".mp3,.wav,.m4a,.aac,.flac,.ogg,.webm"
              onChange={(e) => {
                importAudio(e.target.files[0]);
                e.target.value = "";
              }}
            />
            <button onClick={() => picker.current.click()}>
              <FolderOpen size={18} />
              导入音频
            </button>
          </>
        )}
        <button
          disabled={busy || loading || (!task && !text.trim())}
          onClick={() => organize(null, !!task)}
        >
          <NotebookPen size={17} />
          {loading
            ? transcribing
              ? "正在转成文字…"
              : "正在整理…"
            : task
              ? "继续查询"
              : "整理摘要与待办"}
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
          <summary>我的录音 · {clips.length}</summary>
          {clips.map((c) => (
            <Clip
              key={c.id}
              clip={c}
              reload={reload}
              organize={organize}
              loading={busy || loading || !!task}
            />
          ))}
        </details>
      )}
      {minutes && (
        <details open>
          <summary>会议摘要</summary>
          <p>{minutes.summary}</p>
          <button disabled={busy} onClick={() => fill(minutes.summary)}>编辑摘要</button>
          {minutes.todos.map((t, i) => (
            <button disabled={busy} key={i} onClick={() => fill(t, "create_todo")}>
              ＋ {t}
            </button>
          ))}
        </details>
      )}
    </>
  );
}
