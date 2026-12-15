/** 试点专用 TLS 网关。缺少证书时不降级 HTTP，不代理管理接口。 */
import { createServer } from "node:https";
import { request } from "node:http";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
const env = process.env;
const opts = {key:readFileSync(env.ECHO_TLS_KEY), cert:readFileSync(env.ECHO_TLS_CERT)};
const loopback = env.ECHO_TLS_TEST_LOOPBACK === "1";
const iface = (arg, cmd="getoption") => execFileSync("/usr/sbin/ipconfig",cmd==="getifaddr" ? [cmd,"en0"]:[cmd,"en0",arg],{encoding:"utf8"}).trim();
const address = loopback ? "127.0.0.1" : iface("", "getifaddr");
const mask = loopback ? "255.0.0.0" : iface("subnet_mask");
const port = Number(env.ECHO_PILOT_LAN_PORT || 18778);
const backend = Number(env.ECHO_PILOT_BACKEND_PORT || 18878);
const n = ip => ip.split(".").reduce((v,o)=>(v<<8)|Number(o),0);
if (!isIPv4(address) || !isIPv4(mask) || n(mask)===0 || !Number.isInteger(port) || port<1024 ||
    !Number.isInteger(backend) || backend<1024 || port===backend ||
    !(loopback || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address))) throw Error("Invalid HTTPS pilot setup");
const authority = address + ":" + port;
const origin = "https://" + authority;
const clean = list => Object.fromEntries(list.filter(([,v])=>v!==undefined));
const publicPaths = /^\/(?:$|index\.html$|ui\.(?:css|js)$|api\/(?:pilot\/|agent\/|device\/|related\/|notes(?:\/|$)|recordings(?:\/|$)|items\/|voice-notes$|audio$|live$|state$|run$))/;
const server=createServer(opts,(req,res)=>{
  const reply=(status,detail)=>{
    req.resume();
    res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store"});
    res.end(JSON.stringify({detail}));
  };
  const peer=req.socket.remoteAddress || "";
  if (!isIPv4(peer) || (n(peer)&n(mask))!==(n(address)&n(mask)) || req.headers.host!==authority ||
      req.headers["sec-fetch-site"]==="cross-site" || (req.headers.origin&&req.headers.origin!==origin)) return reply(403,"仅限已授权的同一内网");
  const uri=req.url||"", path=uri.split("?")[0];
  if (path.includes("..") || /[\\%]/.test(path) || !publicPaths.test(path)) return reply(404,"未开放此入口");
  if (!["GET","HEAD","POST","PUT","DELETE"].includes(req.method)) return reply(405,"不支持此操作");
  if (["POST","PUT"].includes(req.method)){
    const size=Number(req.headers["content-length"]);
    if(!Number.isSafeInteger(size)||size<0||size>25*1024*1024) return reply(413,"录音或笔记大小超出试点上限");
  }
  const headers=clean(["accept","content-type","content-length","range","cookie","origin","sec-fetch-site","x-echo-upload","x-echo-related","x-echo-account","x-echo-device-key"].map(k=>[k,req.headers[k]]));
  Object.assign(headers,{host:authority,"x-forwarded-proto":"https","x-forwarded-for":peer});
  const up=request({hostname:"127.0.0.1",port:backend,path:uri,method:req.method,headers},r=>{
    res.writeHead(r.statusCode,{...r.headers,"cache-control":"private, no-store","x-content-type-options":"nosniff"});
    r.pipe(res);
    r.on("error",()=>res.destroy());
  });
  up.setTimeout(path.endsWith("/events")?35000:240000,()=>up.destroy());
  up.on("error",()=>res.headersSent?res.destroy():reply(502,"试点后端暂不可用"));
  res.on("close",()=>up.destroy());
  req.pipe(up);
});
server.maxConnections=160;
server.listen(port,address,()=>console.log("Echo Desk pilot HTTPS ready on "+origin));
