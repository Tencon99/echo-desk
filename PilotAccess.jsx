import React, { useCallback, useEffect, useRef, useState } from "react";

async function endpoint(path, payload) {
  return fetch("/api/pilot/" + path, {
    cache: "no-store",
    ...(payload === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
}
function accountOf(data) {
  const a = data?.account || data;
  if (!a?.id || typeof a.display_name !== "string") throw Error("无法确认账号身份");
  return a;
}

export function PilotAccess({ Workspace }) {
  const [view, change] = useState({ kind: "loading" });
  const [form, setForm] = useState("redeem");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ticket = useRef(0);
  const action = useRef(false);
  const channel = useRef(null);
  const check = useCallback(async () => {
    if (action.current) return;
    const own = ++ticket.current;
    try {
      const response = await endpoint("me");
      const next = response.status === 404 ? { kind: "demo" }
        : response.status === 401 ? { kind: "invite" }
        : response.ok ? { kind: "account", account: accountOf(await response.json()) }
        : { kind: "error" };
      if (ticket.current === own) change(current => current.kind === "recovery" && next.account?.id === current.account?.id ? current : next);
    } catch {
      if (ticket.current === own) change({ kind: "error" });
    }
  }, []);
  useEffect(() => { void check(); return () => { ticket.current++; }; }, [check]);
  useEffect(() => {
    if (typeof BroadcastChannel !== "function") return;
    const bus = new BroadcastChannel("echo-pilot-session");
    channel.current = bus;
    bus.onmessage = () => { if (!action.current) { change({kind:"loading"}); void check(); } };
    return () => { bus.close(); channel.current = null; };
  }, [check]);
  useEffect(() => {
    if (view.kind !== "account") return;
    const recheck = () => {
      if (!document.hidden && !action.current) {
        void check();
      }
    };
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, [view.kind, check]);

  async function submit(e) {
    e.preventDefault();
    if (action.current) return;
    const fields = new FormData(e.currentTarget);
    const payload = form === "redeem"
      ? {code: String(fields.get("code") || "").trim(), display_name: String(fields.get("display_name") || "").trim()}
      : {recovery_key: String(fields.get("recovery_key") || "").trim()};
    action.current = true; ticket.current++;
    setBusy(true); setError("");
    try {
      const response = await endpoint(form, payload);
      if (!response.ok) throw Error(form === "redeem" ? "邀请码无效或已使用，请联系发起人。" : "登录密钥无效，请核对后重试。");
      const data = await response.json();
      const account = accountOf(data);
      channel.current?.postMessage("session-changed");
      change(form === "redeem" && typeof data.recovery_key === "string"
        ? {kind:"recovery", account, key:data.recovery_key}
        : {kind:"account", account});
    } catch (e) { setError(e.message || "暂时无法连接，请重试。"); }
    finally { action.current = false; setBusy(false); }
  }
  async function logout() {
    if (action.current) return;
    action.current = true; ticket.current++;
    change({kind:"loading"}); setError("");
    try {
      const response = await endpoint("logout", {});
      if (!response.ok && response.status !== 401) throw Error();
      setForm("login"); change({kind:"invite"});
      channel.current?.postMessage("session-changed");
    } catch {
      change({kind:"logoutError"});
    } finally { action.current = false; }
  }

  if (view.kind === "demo") return <Workspace />;
  if (view.kind === "account") return <Workspace key={view.account.id} account={view.account} logout={logout} onSessionLost={check} />;
  if (view.kind === "recovery") return <main className="pilot-access"><section>
    <p className="pilot-kicker">回响笔记 · 试用</p>
    <h1>保存你的登录密钥</h1>
    <p>换电脑或浏览器时，用它登录同一个账号。密钥只显示这一次，不要发给别人。</p>
    <label>登录密钥<input readOnly value={view.key} autoComplete="off" onFocus={e => e.target.select()} /></label>
    <button type="button" onClick={() => change({kind:"account", account:view.account})}>我已保存，进入回响</button>
  </section></main>;
  if (view.kind === "invite") return <main className="pilot-access"><section>
    <p className="pilot-kicker">回响笔记 · 试用</p>
    <h1>{form === "redeem" ? "把灵感留在回响" : "欢迎回来"}</h1>
    <p>{form === "redeem" ? "使用邀请码创建你的私人便签空间。" : "使用开通时保存的登录密钥，在这台设备继续使用。"}</p>
    <form onSubmit={submit} key={form}>
      {form === "redeem" ? <>
        <label>称呼<input name="display_name" required maxLength={60} autoComplete="nickname" /></label>
        <label>邀请码<input name="code" required maxLength={256} type="password" autoComplete="off" /></label>
      </> : <label>登录密钥<input name="recovery_key" required maxLength={256} type="password" autoComplete="current-password" /></label>}
      {error && <p role="alert">{error}</p>}
      <button type="submit" disabled={busy}>{busy ? "请稍候…" : form === "redeem" ? "开通回响" : "登录"}</button>
    </form>
    <button className="pilot-switch" type="button" disabled={busy} onClick={() => { setError(""); setForm(form === "redeem" ? "login" : "redeem"); }}>
      {form === "redeem" ? "已有账号？用登录密钥登录" : "还没开通？使用邀请码"}
    </button>
  </section></main>;
  return <main className="pilot-access"><section>
    <p className="pilot-kicker">回响笔记 · 试用</p>
    {view.kind === "loading" ? <p role="status">正在确认登录状态…</p> : view.kind === "logoutError" ? <>
      <p role="alert">暂时无法退出，笔记已隐藏。</p><button onClick={logout}>重试退出</button>
    </> : <><p role="alert">暂时无法确认登录状态。</p><button onClick={check}>重试</button></>}
  </section></main>;
}

// 试用账号订阅服务端设备，不挂载老版共享的浏览器录音缓存。
export function usePilotDevice(account, setStatus, recheck = 0) {
  useEffect(() => {
    if (!account) return;
    const controller = new AbortController();
    const poll = () => fetch("/api/device/status", {cache:"no-store", signal:controller.signal})
      .then(r => r.ok ? r.json() : null).then(s => { if (!controller.signal.aborted) setStatus(s?.enabled ? s : {unavailable:true}); })
      .catch(() => { if (!controller.signal.aborted) setStatus({unavailable:true}); });
    void poll();
    const stream = typeof EventSource === "function" ? new EventSource("/api/device/events") : null;
    let timer;
    const fallback = () => { stream?.close(); if (!timer) timer = setInterval(poll, 2000); };
    if (stream) {
      stream.onmessage = e => { if (!controller.signal.aborted) try { setStatus(JSON.parse(e.data)); } catch {} };
      stream.onerror = fallback;
    } else fallback();
    return () => { controller.abort(); stream?.close(); clearInterval(timer); };
  }, [account?.id, setStatus, recheck]);
}

// 账号切换会同时关闭事件流与在途轮询；迟到的事件不再更新旧账号的界面。
export function usePilotQuota(account, update) {
  const latest = useRef(update);
  latest.current = update;
  useEffect(() => {
    if (!account) return;
    const controller = new AbortController();
    let stream, timer, reading = false;
    const apply = data => {
      if (!controller.signal.aborted && ((Number.isInteger(data?.remaining) && data.remaining >= 0) || (data?.plan === "pro" && data.remaining === null)))
        latest.current(data);
    };
    const read = async () => {
      if (controller.signal.aborted || reading) return;
      reading = true;
      try {
        const response = await fetch("/api/agent/quota", {cache:"no-store", signal:controller.signal});
        if (response.ok) apply(await response.json());
      } catch {} finally { reading = false; }
    };
    const startPolling = () => {
      if (controller.signal.aborted || timer) return;
      timer = setInterval(read, 3000);
      void read();
    };
    const stopPolling = () => { clearInterval(timer); timer = undefined; };
    void read();
    if (typeof EventSource === "function") {
      stream = new EventSource("/api/agent/quota/events");
      stream.onmessage = event => {
        try { apply(JSON.parse(event.data)); stopPolling(); } catch {}
      };
      // 保留 EventSource 的自动重连，同时用低频读取补齐断开期间的变化。
      stream.onerror = startPolling;
    } else startPolling();
    return () => { controller.abort(); stream?.close(); stopPolling(); };
  }, [account?.id]);
}
