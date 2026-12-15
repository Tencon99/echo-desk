import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Activity, ChevronRight, Layers3, LockKeyhole, LogOut, Radio } from "lucide-react";
import AgentRunDetails, {duration} from "./AgentRunDetails";
import "./agent-admin.css";

const states={running:"运行中",done:"已完成",failed:"失败",expired:"已超时"};
const fmt=new Intl.DateTimeFormat("zh-CN",{month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false,timeZone:"Asia/Shanghai"});
const clock=value=>value?fmt.format(new Date(value)):"—";
const adminHeaders=(key,account)=>({Authorization:"Bearer "+key,...(account?{"X-Echo-Account":account}:{})});
async function get(key,suffix="",signal,account="") {
  const reply=await fetch("/api/admin/agent-runs"+suffix,{headers:adminHeaders(key,account),cache:"no-store",signal});
  const data=await reply.json();
  if(!reply.ok)throw Error(data.detail||"暂时无法读取记录");
  return data;
}
function Quota({token,account,label,plan,onPlanChanged}){
  const [q,show]=useState(null),[reason,note]=useState(""),[amount,units]=useState("5"),
    [pending,setPending]=useState(null),[err,fail]=useState(""),[saving,setSaving]=useState(false),[planBusy,setPlanBusy]=useState(false);
  async function api(body,signal){
    const res=await fetch("/api/admin/agent-quota",{
      method:body?"POST":"GET",headers:{...adminHeaders(token,account),...(body?{"Content-Type":"application/json"}:{})},
      body:body?JSON.stringify(body):undefined,cache:"no-store",signal});
    const data=await res.json();
    if(!res.ok)throw Error(typeof data.detail==="string"?data.detail:"额度操作失败，请检查输入");
    return data;
  }
  async function changePlan(next) {
    if (!account || planBusy || saving || pending || !next || next===plan) return;
    setPlanBusy(true); fail("");
    try {
      const res=await fetch("/api/admin/pilot-plan",{method:"POST",cache:"no-store",
        headers:{...adminHeaders(token,account),"Content-Type":"application/json"},
        body:JSON.stringify({plan:next})});
      const data=await res.json();
      if (!res.ok) throw Error(typeof data.detail==="string"?data.detail:"暂时无法更新方案");
      onPlanChanged(next);
      show(await api());
    } catch(e) { fail(e.message); }
    finally { setPlanBusy(false); }
  }
  function refresh(){
    api().then(data=>{show(data);fail("");}).catch(e=>fail(e.message));
  }
  useEffect(()=>{
    const ctrl=new AbortController();
    api(undefined,ctrl.signal).then(show).catch(e=>{if(!ctrl.signal.aborted)fail(e.message);});
    return()=>ctrl.abort();
  },[token,account]);
  function confirm(action){
    if(!reason.trim()||saving)return;
    if(action==="grant"&&(!Number.isInteger(+amount)||+amount<1||+amount>25))return fail("补发次数须为 1–25 的整数");
    fail("");
    setPending({id:crypto.randomUUID(),action,reason:reason.trim(),...(action==="grant"?{amount:+amount}:{})});
  }
  async function submit(){
    if(!pending||saving)return;
    setSaving(true);fail("");
    try{show(await api(pending));setPending(null);note("");}
    catch(e){fail(e.message);}
    finally{setSaving(false);}
  }
  return <section className="obs-quota" aria-labelledby="quota-title">
    <div className="obs-quota-heading"><div><h2 id="quota-title">AI 处理额度</h2><small>{label || "单一演示账号"} · {q?.day||"今天"}（北京时间）</small></div>
      <button type="button" onClick={refresh} disabled={saving}>刷新</button></div>
    {err&&<p role="alert" className="obs-alert">{err}</p>}
    {q&&<>
      {account && plan && <label className="obs-plan">用户方案
        <select value={plan} disabled={planBusy||saving||!!pending} onChange={e=>void changePlan(e.target.value)}>
          <option value="free">Free</option><option value="pro">Pro</option>
        </select>
      </label>}
      <dl className="obs-quota-metrics">{[["可用",q.remaining],["已用",q.used],["处理中",q.reserved],["补发",q.granted]].map(([label,value])=>
        <div key={label}><dt>{label}</dt><dd>{value === null && label==="可用" ? "不限" : value}</dd></div>)}</dl>
      {q.remaining !== null && <div className="obs-quota-controls">
        <label>调整原因<input maxLength={150} value={reason} disabled={!!pending} onChange={e=>note(e.target.value)} placeholder="请勿填写敏感信息"/></label>
        <label>补发次数<input type="number" min="1" max="25" value={amount} disabled={!!pending} onChange={e=>units(e.target.value)}/></label>
        <button type="button" disabled={!reason.trim()||!!pending} onClick={()=>confirm("grant")}>补发</button>
        <button type="button" disabled={!reason.trim()||!!pending} onClick={()=>confirm("reset")}>恢复今日默认</button>
      </div>}
      {pending&&<div className="obs-quota-confirm" role="group" aria-label="确认额度调整">
        <span>{pending.action==="grant"?`为今天补发 ${pending.amount} 次？`:`恢复基础 ${q.base} 次，清零今日已用和补发次数；运行历史与处理中请求保留。确认？`}</span>
        <button type="button" disabled={saving} onClick={()=>setPending(null)}>取消</button>
        <button type="button" disabled={saving} onClick={submit}>{saving?"正在应用…":"确认调整"}</button>
      </div>}
      {q.history.length>0&&<details className="obs-quota-history"><summary>今日调整记录 · {q.history.length}</summary>
        <ul>{q.history.map(row=><li key={row.id}><time dateTime={row.occurred_at}>{clock(row.occurred_at)}</time> · {row.action==="grant"?`补发 ${row.amount} 次`:"恢复默认"} · {row.reason}</li>)}</ul>
      </details>}
    </>}
  </section>;
}

function App(){
  const [input,setInput]=useState(""),[key,unlock]=useState(""),[runs,setRuns]=useState([]),
    [selected,select]=useState(""),[run,setRun]=useState(null),[error,fail]=useState(""),[loading,busy]=useState(false);
  const [pilot,setPilot]=useState(false),[accounts,setAccounts]=useState([]),[account,setAccount]=useState("");
  const accountName=accounts.find(a=>a.id===account)?.display_name;
  async function enter(e){
    e.preventDefault(); if(!input.trim()||loading)return;
    busy(true);fail("");
    try{
      const token=input.trim();
      const response=await fetch("/api/admin/accounts",{headers:adminHeaders(token),cache:"no-store"});
      const data=await response.json();
      if(!response.ok)throw Error(data.detail||"无法验证管理员身份");
      setPilot(data.pilot);setAccounts(data.accounts);setAccount("");unlock(token);setInput("");
    }catch(e){fail(e.message);}finally{busy(false);}
  }
  useEffect(()=>{
    if(!key||(pilot&&!account))return;
    const controller=new AbortController();
    let inFlight=false;
    async function refresh(){
      if(inFlight)return;
      inFlight=true;
      try{
        const list=await get(key,"",controller.signal,account);
        if(controller.signal.aborted)return;
        setRuns(list.runs);
        if(!selected&&list.runs[0]){select(list.runs[0].id);return;}
        if(selected){
          const item=await get(key,"/"+selected,controller.signal,account);
          if(!controller.signal.aborted)setRun({...item,id:selected});
        }
        if(!controller.signal.aborted)fail("");
      }catch(e){if(!controller.signal.aborted)fail(e.message);}
      finally{inFlight=false;}
    }
    refresh();const timer=setInterval(refresh,2500);
    return()=>{controller.abort();clearInterval(timer);};
  },[key,selected,pilot,account]);
  const indicator=state=><span className="run-status" data-state={state}><i/>{states[state]||"未知"}</span>;
  return <div className="obs-shell">
    <header className="obs-top">
      <div className="obs-brand"><span><Activity size={21}/></span><div><b>Echo Desk</b><small>执行后台</small></div></div>
      {key&&<div className="obs-actions"><span><Radio size={15}/>本机 · 管理员</span>
        <button onClick={()=>{unlock("");fail("");setRuns([]);select("");setRun(null);setAccount("");setAccounts([]);}}><LogOut size={16}/>退出</button></div>}
    </header>
    {error&&<p role="alert" className="obs-alert">{error}</p>}
    {!key?<main className="obs-login"><form onSubmit={enter}>
      <div className="login-icon"><LockKeyhole size={22}/></div><h1>执行后台</h1>
      <label htmlFor="admin-key">后台访问口令</label>
      <input id="admin-key" type="password" autoComplete="off" value={input} onChange={e=>setInput(e.target.value)}/>
      <button disabled={loading||!input.trim()}>{loading?"正在验证…":"进入后台"}</button>
    </form></main>:<main className="obs-layout">
      {pilot&&<section className="obs-account"><label>选择用户
        <select value={account} onChange={e=>{setAccount(e.target.value);setRuns([]);select("");setRun(null);fail("");}}>
          <option value="">请选择用户</option>
          {accounts.map(a=><option key={a.id} value={a.id}>{a.display_name} · {a.id.slice(0,8)}</option>)}
        </select></label>
        {!accounts.length&&<small>还没有试点用户</small>}
      </section>}
      <nav className="obs-runs" aria-label="最近运行">
        <div className="obs-nav-head"><Layers3 size={18}/><h2>最近运行</h2><span>{runs.length}</span></div>
        {runs.length===0&&<p className="trace-empty">暂无运行记录</p>}
        <div className="obs-run-list">{runs.map(row=><button key={row.id} aria-pressed={row.id===selected}
          onClick={()=>{if(selected!==row.id){select(row.id);setRun(null);}}}>
          <span className="run-id"><code>{row.id.slice(0,8)}</code><ChevronRight size={15}/></span>
          <time dateTime={row.updated_at??undefined}>{clock(row.updated_at)}</time>
          <span className="run-foot">{indicator(row.state)}<span>{duration(row.metrics?.duration_ms)}</span></span>
        </button>)}</div>
      </nav>
      <section className="obs-main">
        {(!pilot||account)&&<Quota key={account||"demo"} token={key} account={account} label={accountName}
          plan={accounts.find(a=>a.id===account)?.plan}
          onPlanChanged={plan=>setAccounts(list=>list.map(a=>a.id===account?{...a,plan}:a))}/>}
        <div className="obs-title"><div><small>OBSERVABILITY / AGENT</small><h1>运行追踪</h1>{selected&&<code>{selected}</code>}</div>
          {run?.id===selected&&indicator(run.state)}</div>
        {selected&&run?.id===selected?<AgentRunDetails key={selected} run={run}/>:
          <p className="trace-empty">{selected?"正在读取记录…":"选择一条运行记录查看执行过程"}</p>}
      </section>
    </main>}
  </div>;
}
createRoot(document.getElementById("root")).render(<App/>);
