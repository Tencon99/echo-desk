import {createRecorderLimit, maxVoiceMs, readVoiceDuration, voiceLimitMessage, voiceLimitReached} from "./VoiceLimit.mjs";
import Live from "./Live";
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
  if (clip.remoteOnly) {
    const resp = await requestRecording('/' + clip.id + '/audio');
    return await resp.blob();
  }
  return new Blob(await (await db).getAll("parts", range(clip.id)), {
    type: clip.type,
  });
}

async function requestRecording(path = "", options = {}) {
  const resp = await fetch("/api/recordings" + path, {
    ...options, headers: { "X-Echo-Upload": "1", ...options.headers },
  });
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({}));
    throw Error(typeof body.detail === "string" ? body.detail : "录音同步失败");
  }
  return resp;
}

const hasRecordingSync = async () =>
  (await fetch("/api/device/status", { cache: "no-store" })).status !== 404;
const stateLabels = {
  disconnected: "未连接", ready: "已连接 · 待录音", waiting: "已连接 · 等待麦克风",
  recording: "已连接 · 录音中", saving: "已连接 · 正在上传", saved: "已连接 · 已保存",
  error: "处理未完成", mic_required: "请先在此页启用麦克风",
  transcribing: "已上传 · 正在转写", summarizing: "正在整理",
  quota_exhausted: "已保存录音和原文 · 今日整理次数已用完",
};

function Clip({
  clip,
  reload,
  organize,
  summary,
  showSummary,
  noteId, openNote,
  sync,
  warn,
  loading,
  phase,
  quotaEmpty,
  summaryBusy,
}) {
  const [url, set] = useState("");
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );
  async function remove() {
    if (!confirm("永久删除这段录音？")) return;
    if (clip.synced || (clip.complete && navigator.onLine)) {
      try { if (await hasRecordingSync()) await requestRecording('/' + clip.id, { method: "DELETE" }); }
      catch (e) {
        warn("联网后才能确认并删除这段录音"); return;
      }
    }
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
          {clip.synced ? " · 已同步" : clip.complete && " · 待同步"}
          {phase && <span role="status"> · {phase}</span>}
          {!phase &&
            {
              queued: " · 等待联网整理",
              failed: " · 整理未完成",
              done: " · 已整理",
            }[clip.job?.state]}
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
          onClick={async () => { try { set(URL.createObjectURL(await read(clip))); } catch (e) { warn(e.message); } }}
        >
          回放与导出
        </button>
      )}
      {clip.transcript && <details><summary>转写原文</summary><p>{clip.transcript}</p></details>}
      {clip.job?.state === "done" && clip.job.result && (
        <details open className="minutes"><summary>会议摘要</summary><p>{clip.job.result.summary}</p>
          {!!clip.job.result.todos?.length && <ul>{clip.job.result.todos.map((todo,i) => <li key={i}>{todo}</li>)}</ul>}
        </details>
      )}
      {clip.job?.state === "done" && clip.job.result && <button onClick={() => showSummary(clip.job.result)}>查看摘要</button>}
      {noteId && <button className="hint" onClick={()=>openNote(noteId)}>打开便签与整理建议 →</button>}
      {clip.complete && !clip.synced && <button disabled={loading} onClick={sync}>同步录音</button>}
      {clip.complete && clip.job?.state !== "done" && (
        <button disabled={loading || summaryBusy || (quotaEmpty && clip.job?.state !== "queued")} onClick={() => summary(clip)}>
          {clip.job?.state === "failed"
            ? "重试整理"
            : clip.job?.state === "queued"
              ? "取消自动整理"
              : "生成摘要"}
        </button>
      )}
      <button disabled={loading} onClick={() => organize(clip)}>
        转成文字
      </button>
      <button disabled={loading} onClick={remove}>
        删除
      </button>
    </div>
  );
}
export default function Meeting({
  entries,
  remaining,
  openNote,
  onDeviceStatus,
  busy,
  refresh,
  text,
  api,
  warn,
  edit,
  field,
  choose,
  show,
  setRemaining,
}) {
  const [clips, list] = useState([]),
    [rec, setRec] = useState(null),
    [paused, pause] = useState(false),
    [loading, load] = useState(false),
    [minutes, result] = useState(null);
  const agentRequest = useRef(null);
  const summaryPanel = useRef(null);
  function openSummary(out) {
    result(out);
    requestAnimationFrame(() => {
      summaryPanel.current?.scrollIntoView({
        block: "nearest",
        behavior: "smooth",
      });
    });
  }
  const active = useRef(false);
  const [device, setDevice] = useState(null);
  const [nativeDevice, setNativeDevice] = useState(false);
  const [micReady, setMicReady] = useState(false);
  const [priming, setPriming] = useState(false);
  async function enableDeviceMic() {
    setPriming(true);
    warn("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({audio:true});
      const usable = stream.getAudioTracks().some(t => t.readyState === "live");
      stream.getTracks().forEach(t => t.stop());
      setMicReady(usable);
      if (!usable) warn("Mac 麦克风未就绪，请检查输入设备");
    } catch {
      warn("无法启用麦克风，请检查 Chrome 网站权限和 macOS 麦克风权限");
    } finally { setPriming(false); }
  }

  const [connection, setConnection] = useState("disconnected");
  const [deviceAvailable, setDeviceAvailable] = useState(false);
  const reloadRef = useRef(null);
  reloadRef.current = reload;
  useEffect(() => {
    let cancelled = false, timer, events, ticks = 0, lastRevision;
    // 将设备连接与录音阶段分别渲染；编号变化再刷新便签，不把心跳当作新录音。
    function apply(status, isPoll = false) {
      if (cancelled) return;
      onDeviceStatus?.(status);
      setDeviceAvailable(!!status.enabled);
      if (!status.enabled) return;
      setNativeDevice(status.capture || false);
      setDevice(status.state);
      setConnection(status.connection || (status.state === "disconnected" ? "disconnected" : "connected"));
      const changed = status.revision !== undefined && lastRevision !== status.revision;
      lastRevision = status.revision;
      if ((changed || (isPoll && ++ticks % 3 === 0)) && !recordingNow.current && !active.current) {
        void reloadRef.current().catch(() => {});
        if (["board", "mac"].includes(status.capture) && status.state === "saved") void refresh().catch(() => {});
      }
    }
    // SSE 不支持或出错时才定时取状态；组件卸载后不再调度。
    async function poll() {
      if (cancelled) return;
      try {
        const resp = await fetch("/api/device/status", { cache: "no-store" });
        if (resp.status === 404) return;
        if (!resp.ok) throw Error();
        const status = await resp.json();
        apply(status, true);
        if (!status.enabled) return;
      } catch { if (!cancelled) setConnection("stale"); }
      if (!cancelled) timer = setTimeout(poll, 1100);
    }
    fetch("/api/device/status", { cache: "no-store" }).then(r => r.ok ? r.json() : null).then(status => {
      if (cancelled || !status) return;
      apply(status);
      if (!status.enabled) return;
      if (!window.EventSource || status.revision === undefined) { void poll(); return; }
      // EventSource 发起持续打开的 GET；服务端用 data: 推送状态 JSON。
      events = new EventSource("/api/device/events");
      events.onmessage = e => { try { apply(JSON.parse(e.data)); } catch {} };
      events.onerror = () => {
        events.close();
        if (!cancelled) void poll();
      };
    }).catch(() => { if (!cancelled) void poll(); });
    return () => { cancelled = true; clearTimeout(timer); events?.close(); };
  }, []);
  const [phase, setPhase] = useState(null);
  const [auto, setAuto] = useState(
    () => localStorage.getItem("echo-record-auto") !== "off",
  );
  const autoNow = useRef(auto);
  function setAutomatic(value) {
    autoNow.current = value;
    setAuto(value);
    localStorage.setItem("echo-record-auto", value ? "on" : "off");
  }
  const recordingNow = useRef(false);
  const quotaRef = useRef(remaining);
  quotaRef.current = remaining;
  const quotaEmpty = remaining === 0;
  const [starting, setStarting] = useState(false);
  const startingNow = useRef(false);
  const recordingLimit = useRef(null), currentRecorder = useRef(null), fileChecking = useRef(false);
  const [checkingFile, setCheckingFile] = useState(false);
  const [cappedMessage, setCappedMessage] = useState("");
  useEffect(() => {
    const check = () => recordingLimit.current?.check();
    document.addEventListener("visibilitychange",check);
    return () => {
      document.removeEventListener("visibilitychange",check);
      recordingLimit.current?.dispose();
      if (currentRecorder.current && currentRecorder.current.state !== "inactive")
        currentRecorder.current.stop();
    };
  }, []);
  const picker = useRef(null);
  const [elapsed, tick] = useState(0),
    [transcribing, trans] = useState(false);
  useEffect(() => {
    if (!rec || paused) return;
    const timer = setInterval(() => tick((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [rec, paused]);
  async function importAudio(file) {
    if (!file || fileChecking.current || startingNow.current || recordingNow.current) return;
    warn("");
    show(null);
    if (!/\.(mp3|m4a|wav|ogg|aac|flac|webm)$/i.test(file.name) || !file.size)
      return warn("请选择可以播放的音频文件");
    if (file.size > 104857600)
      return warn("音频太大，请选择 100 MB 以内的文件");
    fileChecking.current = true; setCheckingFile(true);
    try {
      const duration = await readVoiceDuration(file);
      if (duration !== null && duration > maxVoiceMs) return warn(voiceLimitMessage + "请先裁剪音频。");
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
      void drain();
    } catch {
      warn("导入失败，请检查可用空间后重试");
    } finally { fileChecking.current=false; setCheckingFile(false); }
  }
  async function reload() {
    const local = await (await db).getAll("clips");
    const order = clips => clips.sort((a, b) => b.time - a.time);
    if (!navigator.onLine) { list(order([...local])); return; }
    const remote = await requestRecording().then(r => r.json()).catch(() => []);
    const merged = new Map((await (await db).getAll("clips")).map(c => [c.id, c]));
    for (const r of remote) {
      const previous = merged.get(r.id);
      merged.set(r.id, {
        id: r.id, type: r.mime, time: Date.parse(r.captured), complete: true, ...previous,
        synced: true, remoteOnly: !previous, transcript: r.transcript || previous?.transcript,
        job: r.summary ? { state: "done", result: { summary: r.summary, todos: r.todos, ids: r.ids } } : previous?.job,
      });
    }
    list(order([...merged.values()]));
  }
  useEffect(() => {
    reload().catch(() => warn("浏览器无法保存录音，请检查存储权限"));
  }, []);
  async function record() {
    if (startingNow.current || recordingNow.current || active.current || fileChecking.current) return;
    startingNow.current = true;
    setStarting(true);
    setCappedMessage("");
    let stream;
    try {
      warn("");
      await db;
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const r = new MediaRecorder(stream),
        clip = { id: crypto.randomUUID(), time: Date.now(), type: r.mimeType };
      let capped = false;
      const governor = createRecorderLimit(() => {
        if (r.state === "inactive") return;
        capped = true; r.stop();
      });
      recordingLimit.current = governor;
      currentRecorder.current = r;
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
        governor.dispose();
        recordingLimit.current = null; currentRecorder.current = null;
        const automatic = !capped && autoNow.current && quotaRef.current !== 0 && navigator.onLine;
        stream.getTracks().forEach((t) => t.stop());
        try {
          await writes;
          if (index) {
            await (
              await db
            ).put(
              "clips",
              {
                ...clip,
                complete: true,
                ...(automatic ? { job: { state: "queued" } } : {}),
              },
              clip.id,
            );
            if (capped) setCappedMessage(`${voiceLimitReached} 录音已保存。`);
          } else warn("未收到音频");
        } catch {
          warn("未保存全部录音，请导出已保存的部分");
        } finally {
          recordingNow.current = false;
          setRec(null);
          pause(false);
          void reload();
          void drain();
        }
      };
      r.start(2000);
      governor.resume();
      recordingNow.current = true;
      tick(0);
      setRec(r);
    } catch {
      recordingLimit.current?.dispose();
      stream?.getTracks().forEach((t) => t.stop());
      warn("无法录音，请检查浏览器麦克风权限");
    } finally {
      startingNow.current = false;
      setStarting(false);
    }
  }
  async function transcribe(clip) {
    const resp = await fetch("/api/audio", {
      method: "POST",
      headers: { "X-Echo-Upload": "1" },
      body: await read(clip),
    });
    const out = await resp.json();
    if (!resp.ok) throw Error(out.detail);
    return out.transcript;
  }
  async function drain() {
    if (active.current || recordingNow.current || !navigator.onLine) return;
    active.current = true;
    let current;
    try {
      const database = await db;
      const hasSync = await hasRecordingSync();
      for (const clip of hasSync ? await database.getAll("clips") : []) {
        if (!clip.complete || clip.synced || recordingNow.current || !navigator.onLine) continue;
        try {
          setPhase({ id: clip.id, label: "正在同步" });
          const audio = await read(clip);
          await requestRecording('/' + clip.id + '?captured=' + encodeURIComponent(new Date(clip.time).toISOString()), {
            method: "PUT", headers: { "Content-Type": audio.type || clip.type }, body: audio,
          });
          await database.put("clips", { ...clip, synced: true }, clip.id);
        } catch (e) { if (navigator.onLine) warn(e.message || "录音已保存在本机，稍后可重试同步"); }
      }
      const queued = (await database.getAll("clips")).filter(c => (c.synced || !hasSync) && c.job?.state === "queued");
      if (queued.length) {
        const quota = await api("agent/quota");
        if (quota.remaining === 0) { setRemaining(0); return; }
      }
      for (const candidate of queued) {
        if (recordingNow.current || !navigator.onLine) break;
        current = await database.get("clips", candidate.id);
        if (current?.job?.state !== "queued") continue;
        setPhase({ id: current.id, label: "正在转写" });
        const transcript =
          current.job.transcript || (await transcribe(current));
        current = { ...current, transcript, job: { state: "queued", transcript } };
        await database.put("clips", current, current.id);
        if (hasSync) await requestRecording('/' + current.id + '/transcript', {
          method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: transcript }),
        });
        setPhase({ id: current.id, label: "正在生成摘要" });
        const out = await api("agent/execute", "POST", {
          id: current.id,
          text: transcript,
        });
        await database.put(
          "clips",
          {
            ...current,
            job: {
              state: "done",
              result: { summary: out.summary, todos: out.todos, ids: out.ids },
            },
          },
          current.id,
        );
        current = null;
        setRemaining(out.remaining);
        await refresh().catch(() => {});
        if (out.remaining === 0) break;
      }
    } catch (e) {
      if (navigator.onLine && current?.job?.state === "queued") {
        await (
          await db
        ).put(
          "clips",
          { ...current, job: { ...current.job, state: "failed" } },
          current.id,
        );
        warn(e.message || "整理未完成，录音已保存");
      }
    } finally {
      active.current = false;
      setPhase(null);
      reload().catch(() => {});
    }
  }
  const drainRef = useRef(drain);
  drainRef.current = drain;
  useEffect(() => {
    const resume = () => void drainRef.current();
    window.addEventListener("online", resume);
    resume();
    return () => window.removeEventListener("online", resume);
  }, []);
  async function summarizeClip(clip) {
    if (active.current || recordingNow.current || loading) return;
    const queued = clip.job?.state === "queued";
    if (!queued && quotaEmpty) return;
    if (
      !queued &&
      !confirm(
        "整理时只发送转写文字，不发送录音。生成摘要成功后计 1 次，继续吗？",
      )
    )
      return;
    if (clip.remoteOnly) {
      load(true);
      warn("");
      try {
        setPhase({id:clip.id,label:"正在整理"});
        const transcript = clip.transcript || await transcribe(clip);
        if (!clip.transcript) await requestRecording('/' + clip.id + '/transcript', {
          method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({text:transcript}),
        });
        const out = await api("agent/execute", "POST", {id:clip.id,text:transcript});
        setRemaining(out.remaining);
        await reload();
        await refresh();
      } catch (e) { warn(e.message || "整理未完成，录音已保留"); }
      finally {load(false);setPhase(null);}
      return;
    }
    await (
      await db
    ).put(
      "clips",
      {
        ...clip,
        job: { ...clip.job, state: queued ? "disabled" : "queued" },
      },
      clip.id,
    );
    await reload();
    if (!queued) void drain();
  }
  async function organize(clip) {
    if (!clip && quotaEmpty) return;
    if (
      !clip &&
      !confirm(
        "整理时只发送文字，不发送录音。摘要与明确的待办会在整理后显示，继续吗？",
      )
    )
      return;
    trans(!!clip);
    show(null);
    load(true);
    warn("");
    result(null);
    try {
      if (clip) {
        fill(await transcribe(clip));
      } else {
        const value = text.trim();
        if (agentRequest.current?.text !== value)
          agentRequest.current = { id: crypto.randomUUID(), text: value };
        const out = await api("agent/execute", "POST", agentRequest.current);
        result(out);
        setRemaining(out.remaining);
        await refresh().catch(() => {});
      }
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
  const localClips = ["board", "mac"].includes(nativeDevice) ? clips.filter(c=>!c.synced) : clips;
  return (
    <>
      <div className="actions">
        {rec ? (
          <>
            <Live rec={rec} paused={paused}/>
            <b className="count">
              {paused ? "已暂停" : "录音中"}　
              {String(Math.floor(elapsed / 60)).padStart(2, "0")}:
              {String(elapsed % 60).padStart(2, "0")}
            </b>
            <button
              onClick={() => {
                if (paused && rec.state === "paused") { rec.resume(); recordingLimit.current?.resume(); pause(false); }
                else if (!paused && rec.state === "recording") { recordingLimit.current?.pause(); rec.pause(); pause(true); }
              }}
            >
              {paused ? "继续录音" : "暂停录音"}
            </button>
            <button className="alert" onClick={() => {if (rec.state !== "inactive") rec.stop();}}>
              结束并保存
            </button>
          </>
        ) : (
          <>
            {!nativeDevice && <button
              className="record"
              onClick={record}
              disabled={starting || !!phase || checkingFile}
            >
              <Mic size={18} />
              开始录音
            </button>}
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
            <button disabled={starting || checkingFile} onClick={() => picker.current.click()}>
              <FolderOpen size={18} />
              导入音频
            </button>
            <small>{checkingFile ? "正在读取音频…" : voiceLimitMessage}</small>
          </>
        )}
        <button
          disabled={busy || loading || !!phase || !text.trim() || quotaEmpty}
          onClick={() => organize(null)}
        >
          <NotebookPen size={17} />
          {loading
            ? transcribing
              ? "正在转成文字…"
              : "正在整理…"
            : "整理摘要与待办"}
        </button>
      </div>
      {cappedMessage && <small role="status">{cappedMessage}</small>}
      {quotaEmpty && <div className="record-auto quota-empty" role="status">
        <b>今日智能整理次数已用完</b>
        <small>仍可录音、保存、回放和转写。明天 00:00（北京时间）恢复，也可联系管理员补充次数。</small>
        <button type="button" onClick={() => void refresh().catch(() => warn("暂时无法刷新次数"))}>刷新次数</button>
      </div>}
      <details className="record-auto device-panel" id="echo-device">
        <summary>连接设备</summary>
        {deviceAvailable ? <>
          <p className="device-status" role="status">
            <span className={"device-dot " + connection} />
            <b>{connection === "connected" ? "设备已连接" :
              connection === "stale" ? "设备暂时离线" : "等待设备连接"}</b>
            {device && device !== "disconnected" && <span>{device === "mic_required" && nativeDevice === "mac" ? "请在 Mac 录音助手启用麦克风" : stateLabels[device]?.replace("已连接 · ", "")}</span>}
          </p>
          {connection !== "connected" && <small>打开模拟设备后，这里会自动连接。</small>}
          {nativeDevice === "board" && <small>模拟设备 · 按住按钮采集板载演示音源，松手后自动同步和整理。</small>}
          {nativeDevice === "mac" && <small>按住设备按钮对 Mac 说话，松手后录音会自动同步到这里。</small>}
          {!nativeDevice && <><button type="button" data-mic-ready={micReady ? "yes" : "no"} onClick={enableDeviceMic} disabled={priming || !!rec} aria-label="启用 Mac 麦克风">
            {priming ? "等待系统授权…" : micReady ? "Mac 麦克风已就绪" : "启用 Mac 麦克风"}
          </button><small>{micReady ? "回到 Wokwi 按蓝键开始录音" : "先授权，再用蓝键录音"}</small></>}
        </> : <small>当前没有可连接的设备。你也可以直接录音或导入音频。</small>}
      </details>
      {!nativeDevice && <label className="record-auto">
        <input
          type="checkbox"
          checked={auto}
          onChange={(e) => setAutomatic(e.target.checked)}
        />
        保存后自动整理
        <small>只发送转写文字，整理成功计 1 次</small>
      </label>}
      {!!localClips.length && (
        <details open>
          <summary>我的录音 · {localClips.length}</summary>
          {localClips.map((c) => (
            <Clip
              key={c.id}
              clip={c}
              reload={reload}
              organize={organize}
              summary={summarizeClip}
              quotaEmpty={quotaEmpty}
              summaryBusy={c.remoteOnly && ["saving","transcribing","summarizing"].includes(device)}
              showSummary={openSummary}
              noteId={entries.find(e=>e.tool==="note" && c.job?.result?.ids?.includes(e.id))?.id}
              openNote={openNote}
              sync={drain}
              warn={warn}
              phase={phase?.id === c.id ? phase.label : null}
              loading={busy || loading || !!phase}
            />
          ))}
        </details>
      )}
      {minutes && (
        <details open className="minutes" ref={summaryPanel}>
          <summary>会议摘要</summary>
          <small>已保存</small>
          {entries
            .filter((e) => e.tool === "note" && minutes.ids?.includes(e.id))
            .slice(0, 1)
            .map((e) => (
              <button
                className="hint"
                key={e.id}
                onClick={() => openNote(e.id)}
              >
                打开便签与整理建议 →
              </button>
            ))}
          <p>{minutes.summary}</p>
          {!!minutes.todos?.length && (
            <ul aria-label="已创建的待办">
              <strong>已创建的待办</strong>
              {minutes.todos.map((todo, index) => (
                <li key={index}>{todo}</li>
              ))}
            </ul>
          )}
        </details>
      )}
    </>
  );
}
