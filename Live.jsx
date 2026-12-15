import React, { useState, useEffect } from "react";
export default function Live({ rec, paused }) {
  const [bars, levels] = useState(Array(42).fill(0)),
    [words, show] = useState(""),
    [status, set] = useState("正在聆听…");
  useEffect(() => {
    let closed = false,
      busy = false,
      count = 0,
      pcm = new Int16Array(64000),
      ctx,
      node,
      src;
    const abort = new AbortController();
    async function send() {
      const chunk = pcm.slice(0, count);
      count = 0;
      busy = true;
      try {
        const res = await fetch("/api/live", {
          method: "POST",
          headers: { "X-Echo-Upload": "1" },
          body: chunk,
          signal: abort.signal,
        });
        if (!res.ok) throw Error();
        const { transcript } = await res.json();
        if (!closed) {
          show((prev) => (prev + transcript).slice(-220));
          set(transcript ? "边录边转" : "等待语音…");
        }
      } catch {
        if (!closed) set("实时转写暂不可用，录音仍在继续");
      } finally {
        busy = false;
      }
    }
    async function start() {
      ctx = new AudioContext({ sampleRate: 16000 });
      const url = URL.createObjectURL(
        new Blob(
          [
            `
    class Tap extends AudioWorkletProcessor {
      a=new Float32Array(1280); n=0
      process(inputs){
        for(const v of inputs[0][0]||[]){
          this.a[this.n++]=v
          if(this.n===1280){this.port.postMessage(this.a);this.n=0}
        }
        return true
      }
    }
    registerProcessor('tap',Tap)
  `,
          ],
          { type: "text/javascript" },
        ),
      );
      try {
        await ctx.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      if (closed) return;
      node = new AudioWorkletNode(ctx, "tap");
      node.port.onmessage = ({ data }) => {
        if (closed || rec.state !== "recording") return;
        let sum = 0;
        for (const v of data) {
          sum += v * v;
          if (count < pcm.length)
            pcm[count++] = Math.max(
              -32768,
              Math.min(32767, Math.round(v * 32768)),
            );
        }
        levels((old) => [
          ...old.slice(1),
          Math.min(1, Math.sqrt(sum / data.length) * 7),
        ]);
        if (count === pcm.length && !busy) send();
      };
      src = ctx.createMediaStreamSource(rec.stream);
      src.connect(node).connect(ctx.destination);
      await ctx.resume();
    }
    start().catch(() => set("当前浏览器暂不支持实时预览，录音仍在继续"));
    return () => {
      closed = true;
      abort.abort();
      src?.disconnect();
      node?.disconnect();
      ctx?.close();
    };
  }, [rec]);
  return (
    <div className="live">
      <div className="listening" aria-hidden>
        {bars.map((v, i) => (
          <i
            key={i}
            style={{
              animation: "none",
              height: 3 + v * 62,
              background: paused ? "#8698b9" : undefined,
            }}
          />
        ))}
      </div>
      <small>{paused ? "已暂停" : status}</small>
      <div aria-live="polite">{words}</div>
    </div>
  );
}
