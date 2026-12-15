import { createServer, request } from "node:http";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
const ip = execFileSync("/usr/sbin/ipconfig", ["getifaddr", "en0"], {encoding:"utf8"}).trim();
const mask = execFileSync("/usr/sbin/ipconfig", ["getoption", "en0", "subnet_mask"], {encoding:"utf8"}).trim();
const n = x => x.split(".").reduce((a,b)=>(a<<8)|Number(b),0);
const port = 18778;
const mode = readFileSync(new URL("./mode", import.meta.url),"utf8").trim();
const upstreamPort = {mac:18783, board:18785}[mode];
if (!isIPv4(ip) || !isIPv4(mask) || n(mask)===0 || !/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(ip) || ![18783,18785].includes(upstreamPort)) throw Error("需要可信内网及有效验收模式");
const authority = ip+":"+port;
const origin = "http://"+authority;
const readOnlyPath=/^\/(?:index\.html|ui\.(?:js|css)|(?:assets|icons)\/[\w./-]+|favicon\.[\w]+|manifest\.webmanifest)?$/;
const viewPath=/^\/api\/(?:state|agent\/quota|device\/(?:status|events)|voice-notes|recordings(?:\/[0-9a-f-]{36}\/audio)?|related\/confirmed\/[0-9a-f-]{36})$/i;
async function noteBody(req) {
  const pieces=[];
  let length=0;
  for await (const chunk of req) {
    length+=chunk.length;
    if (length>100000) throw Object.assign(Error("笔记内容太长"),{status:413});
    pieces.push(chunk);
  }
  let b;
  try { b=JSON.parse(Buffer.concat(pieces).toString("utf8")); } catch { throw Object.assign(Error("无法读取笔记内容"),{status:400}); }
  if (!b || b.kind!=="note" || b.when!=null || typeof b.text!=="string" || !b.text.trim() || [...b.text].length>16000 || typeof b.id!=="string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(b.id))
    throw Object.assign(Error("此内网验收入口仅支持保存普通文字笔记"),{status:422});
  return Buffer.from(JSON.stringify({kind:"note",id:b.id,text:b.text}),"utf8");
}
const server=createServer(async(req,res)=>{
  const deny=(status,detail="此操作未通过内网验收入口开放")=>{
    req.resume();
    res.writeHead(status,{"Cache-Control":"no-store","Content-Type":"application/json; charset=utf-8"});
    res.end(JSON.stringify({detail}));
  };
  const raw=req.url || "";
  const path=raw.split("?")[0];
  if (!isIPv4(req.socket.remoteAddress || "") || (n(req.socket.remoteAddress)&n(mask))!==(n(ip)&n(mask)) || req.headers.host!==authority || req.headers["sec-fetch-site"]==="cross-site" || (req.headers.origin && req.headers.origin!==origin)) return deny(403);
  if (!path.startsWith("/") || /[\\%]/.test(path) || path.includes("..")) return deny(404);
  let body;
  if (req.method==="POST" && raw==="/api/run") {
    // 仅放行同源浏览器的直接保存，不允许借原接口调用规划器或整理模型。
    if (req.headers.origin!==origin || !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"]||"")) return deny(403);
    const length=Number(req.headers["content-length"]);
    if (!Number.isSafeInteger(length)||length<1||length>100000) return deny(413,"笔记请求大小不合规");
    try { body=await noteBody(req); } catch(e) { return deny(e.status||400,e.message); }
  } else if (!["GET","HEAD"].includes(req.method)) return deny(405);
  else if (!readOnlyPath.test(path) && !viewPath.test(path)) return deny(404);
  const headers={host:"127.0.0.1:"+upstreamPort};
  for(const k of ["accept","range","if-none-match","if-modified-since","last-event-id","x-echo-upload"]) if(req.headers[k]) headers[k]=req.headers[k];
  if(body){headers["content-type"]="application/json";headers["content-length"]=body.length;}
  const upstream=request({host:"127.0.0.1",port:upstreamPort,path:raw,method:req.method,headers}, answer=>{
    const safe={...answer.headers,"x-content-type-options":"nosniff","cache-control":"no-store"};
    delete safe["set-cookie"];
    res.writeHead(answer.statusCode,safe);
    answer.on("error",()=>res.destroy());
    answer.pipe(res);
  });
  upstream.setTimeout(path==="/api/device/events"?35000:15000,()=>upstream.destroy());
  upstream.on("error",()=>res.headersSent?res.destroy():deny(502,"回响联调服务暂不可用"));
  res.on("close",()=>upstream.destroy());
  upstream.end(body);
});
server.maxConnections=50;
server.listen(port,ip,()=>console.log("Echo Desk LAN "+mode+" listening on "+authority));
