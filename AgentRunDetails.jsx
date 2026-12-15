import React, {useEffect,useState} from "react";
import { ArrowDownRight, Bot, CircleAlert, Database, UserRound, Wrench } from "lucide-react";
import "./AgentRunDetails.css";

const names={create_note:"保存便签",complete_todo:"完成待办",create_todo:"创建待办",
  create_reminder:"设置提醒",search_notes:"查询历史",get_todos:"查看待办"};
const kinds={
  user:["用户请求",UserRound], model:["LLM",Bot], tool:["工具执行",Wrench], system:["系统保存",Database],
};
const states={ok:"成功",failed:"失败",error:"失败",running:"进行中",rejected:"已拒绝",skipped:"已跳过",received:"已提交"};
const errors={model_request:"模型请求未完成；未保存整理结果",tool_error:"工具执行或参数校验失败；未保存整理结果",
  save_error:"保存事务未完成；未保存整理结果",empty_answer:"模型未返回可用文本",
  unsupported_claim:"模型声称执行了未验证的操作",tool_limit:"模型请求的工具数量超过上限"};

const finite=n=>typeof n==="number"&&Number.isFinite(n)&&n>=0;
const count=n=>finite(n)?n.toLocaleString("zh-CN"):"—";
export const duration=n=>!finite(n)?"—":n<1000?`${Math.round(n)} ms`:`${(n/1000).toFixed(2)} s`;
function Field({title,value}){
  if(value===undefined||value===null)return null;
  return <div className="inspect-field"><h4>{title}</h4><pre>{typeof value==="string"?value:JSON.stringify(value,null,2)}</pre></div>;
}
function entry(event,index,lastModel,run){
  const kind=kinds[event.category]?event.category:"system";
  const final=kind==="model"&&index===lastModel&&run.state==="done"&&event.decision!=="tools";
  const requested=event.requested_tools?.map(name=>names[name]||name).join("、");
  const titles={user:"提交整理请求",model:`模型第 ${event.round??"—"} 轮`,tool:names[event.tool]||event.tool||"工具调用",system:"保存到笔记与待办"};
  const summary={user:event.preview, model:event.decision==="tools"?(requested?`请求调用 ${requested}`:"返回工具调用请求"):final?"返回最终答复":null,
    tool:typeof event.result==="string"?event.result:undefined,system:event.output?.saved_items===undefined?null:`已保存 ${event.output.saved_items} 条记录`};
  return {...event,key:kind==="user"?"user":String(event.step??index+1),kind,title:titles[kind],caption:errors[event.error_code]||summary[kind],final};
}
const tabs=[["overview","概览"],["params","参数"],["output","结果"],["timing","计时"]];
export default function AgentRunDetails({run}){
  const sourceEvents=Array.isArray(run.events)?run.events:[];
  const lastModel=sourceEvents.findLastIndex(e=>e.category==="model");
  const events=[entry({category:"user",status:"received",offset_ms:0,...run.request},-1,lastModel,run),
    ...sourceEvents.map((e,i)=>entry(e,i,lastModel,run))];
  const [filter,setFilter]=useState("all"),[step,setStep]=useState("user"),[tab,setTab]=useState("overview");
  const visible=events.filter(e=>filter==="all"||e.kind===filter);
  const active=visible.find(e=>e.key===step)??visible[0];
  useEffect(()=>{if(active&&step!==active.key){setStep(active.key);setTab("overview");}},[active?.key,step]);
  const m=run.metrics||{};
  const total=finite(m.duration_ms)?m.duration_ms:
    Math.max(0,...events.filter(e=>finite(e.offset_ms)&&finite(e.duration_ms)).map(e=>e.offset_ms+e.duration_ms));
  const timing=events.some(e=>e.kind!=="user"&&finite(e.offset_ms)&&finite(e.duration_ms));
  const statusFor=e=>{
    if(e.status==="running"&&run.state==="expired")return "已超时";
    if(e.staged&&!e.output?.committed)return run.state==="running"?"待写入":"未写入";
    return states[e.status]||"已记录";
  };
  return <>
    <div className="trace-metrics" aria-label="运行指标">
      <div><span>总耗时</span><b>{duration(m.duration_ms)}</b></div>
      <div><span>模型调用</span><b>{count(m.model_calls)}</b></div>
      <div><span>工具调用</span><b>{count(m.tool_calls)}</b></div>
      <div><span>输入 / 输出 Token</span><b>{count(m.input_tokens)} <i>/</i> {count(m.output_tokens)}</b></div>
    </div>
    <div className="trace-grid">
      <section className="trace-flow" aria-label="执行时间线">
        <div className="trace-heading"><div><small>TRACE</small><h2>执行时间线</h2></div><span>{sourceEvents.length} 个执行步骤</span></div>
        <div className="trace-filters" aria-label="筛选来源">
          {[["all","全部"],...Object.entries(kinds).map(([k,[n]])=>[k,n])].map(([k,n])=>
            <button key={k} aria-pressed={filter===k} onClick={()=>{setFilter(k);setTab("overview");}}>{n}</button>)}
        </div>
        {timing&&<div className="trace-scale"><span>相对开始</span><span>{finite(m.duration_ms)?duration(total):`已记录至 ${duration(total)}`}</span></div>}
        <ol className="trace-timeline">
          {visible.map(e=>{
            const [label,Icon]=kinds[e.kind];
            const timed=timing&&e.kind!=="user"&&finite(e.offset_ms)&&finite(e.duration_ms);
            const start=timed?Math.min(100,e.offset_ms/Math.max(1,total)*100):0;
            const width=timed?Math.max(0,Math.min(100-start,e.duration_ms/Math.max(1,total)*100)):0;
            return <li key={e.key} data-kind={e.kind}><button className="trace-row" aria-pressed={active?.key===e.key}
              onClick={()=>{setStep(e.key);setTab("overview");}}>
              <span className="trace-icon"><Icon size={16}/></span>
              <span className="trace-row-body"><span className="trace-row-top"><span className="trace-kind">{label}</span>
                <span className="trace-state" data-state={e.status}>{statusFor(e)}</span></span>
                <strong>{e.title}</strong>{e.caption&&<span className="trace-caption">{e.caption}</span>}
                {timed&&<svg className="trace-bar" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true">
                    <rect width="100" height="4" rx="0.65" className="rail"/>
                    {width>0.45?<rect x={start} width={width} height="4" rx="0.65"/>:
                      <line x1={Math.min(start,99.7)} x2={Math.min(start,99.7)} y1="0" y2="4"/>}
                  </svg>}
              </span><time>{e.kind==="user"?"起点":duration(e.duration_ms)}</time>
            </button></li>;
          })}
        </ol>
        {visible.length===0&&<p className="trace-empty">此运行没有这类事件</p>}
      </section>
      <aside className="trace-inspector" aria-label="步骤详情">
        <div className="trace-heading"><div><small>INSPECTOR</small><h2>步骤详情</h2></div><ArrowDownRight size={17}/></div>
        {active?<div className="inspect-content" data-kind={active.kind}>
          <div className="inspect-title"><span className="trace-kind">{kinds[active.kind][0]}</span><h3>{active.title}</h3></div>
          <div className="inspect-tabs" aria-label="详情分类">{tabs.map(([k,n])=><button key={k} aria-pressed={tab===k} onClick={()=>setTab(k)}>{n}</button>)}</div>
          <div className="inspect-panel">
            {tab==="overview"&&<>
              <dl><div><dt>来源</dt><dd>{kinds[active.kind][0]}</dd></div><div><dt>状态</dt><dd className="trace-state" data-state={active.status}>{statusFor(active)}</dd></div>
              {active.round!=null&&<div><dt>模型轮次</dt><dd>第 {active.round} 轮</dd></div>}
              {active.tool&&<div><dt>工具</dt><dd><code>{active.tool}</code></dd></div>}</dl>
              {active.caption&&active.kind!=="user"&&<Field title="说明" value={active.caption}/>}
              {active.kind==="user"&&<Field title="用户输入预览" value={active.preview??"此运行未保存输入预览"}/>}
              {active.final&&<Field title="最终答复" value={run.summary}/>}
            </>}
            {tab==="params"&&(
              active.kind==="tool"?<><Field title="工具参数" value={active.params??"未记录"}/><Field title="参数定义" value={active.schema}/></>:
              active.kind==="user"?<><Field title="用户输入预览" value={active.preview??"未记录"}/>
                {finite(active.length)&&<p className="trace-muted">原输入 {active.length} 字符，预览最多 500 字符</p>}</>:
              <p className="trace-empty">{active.kind==="model"?"不记录模型提示词或隐藏推理":"无工具参数"}</p>)}
            {tab==="output"&&(
              active.kind==="tool"||active.kind==="system"?<Field title="返回结果" value={active.output??active.result??active.caption??"未记录"}/>:
              active.kind==="model"?<Field title={active.final?"最终答复":"模型返回"} value={active.final?run.summary??"历史运行未记录最终答复":active.requested_tools??active.caption??"此轮未记录返回内容"}/>:
              <p className="trace-empty">用户请求本身没有返回结果</p>)}
            {tab==="timing"&&<dl><div><dt>相对开始</dt><dd>{duration(active.offset_ms)}</dd></div>
              <div><dt>步骤耗时</dt><dd>{duration(active.duration_ms)}</dd></div>
              {active.kind==="model"&&<><div><dt>输入 Token</dt><dd>{count(active.usage?.prompt_tokens)}</dd></div><div><dt>输出 Token</dt><dd>{count(active.usage?.completion_tokens)}</dd></div></>}</dl>}
          </div>
        </div>:<p className="trace-empty"><CircleAlert size={15}/> 没有可检查的步骤</p>}
      </aside>
    </div>
  </>;
}
