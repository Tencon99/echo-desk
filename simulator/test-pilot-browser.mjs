import {createServer} from "node:net";
import {spawn} from "node:child_process";
import {mkdtemp,rm} from "node:fs/promises";
import {once} from "node:events";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
import {chromium} from "playwright-core";
const root=fileURLToPath(new URL("../",import.meta.url));
const socket=createServer().listen(0,"127.0.0.1");
await once(socket,"listening");
const port=socket.address().port; await new Promise(done=>socket.close(done));
const origin="http://127.0.0.1:"+port, work=await mkdtemp(join(tmpdir(),"echo-pilot-chrome-"));
const token="test-"+randomUUID();
const admin={"Authorization":"Bearer "+token,"Content-Type":"application/json","Origin":origin};
let browser;
const svc=spawn(join(root,".venv/bin/python"),["-m","uvicorn","app:app","--host","127.0.0.1","--port",String(port),"--no-access-log"],{
 cwd:root,env:{...process.env,ECHO_PILOT:"1",ECHO_PILOT_LOCAL_HTTP:"1",ECHO_ADMIN_TOKEN:token,ECHO_DATA:join(work,"db")},
 stdio:["ignore","ignore","inherit"],
});
const done=once(svc,"exit");
const nap=ms=>new Promise(r=>setTimeout(r,ms));
const post=async (path,data,h={})=>{
 const r=await fetch(origin+path,{method:"POST",headers:{...admin,...h},body:JSON.stringify(data),signal:AbortSignal.timeout(5000)});
 assert(r.ok,`${r.status}: ${path}`);
 return await r.json();
};
try {
 let ready=false;
 for(let i=0;i<80;i++){
   try {if((await fetch(origin+"/api/pilot/me",{signal:AbortSignal.timeout(500)})).status===401){ready=true;break}}catch{}
   await nap(125);
 }
 assert(ready,"isolated pilot did not start");
 browser=await chromium.launch({channel:"chrome",headless:true});
 const a=await browser.newPage(), b=await browser.newPage();
 for(const [page,name] of [[a,"甲验收"],[b,"乙验收"]]){
   const {code}=await post("/api/admin/pilot-invite",{label:name});
   await page.goto(origin);
   await page.getByLabel("称呼").fill(name);
   await page.getByLabel("邀请码").fill(code);
   await page.getByRole("button",{name:"开通回响"}).click();
   await page.getByRole("button",{name:"我已保存，进入回响"}).click();
   await page.getByText(/今天还能用 10 次/).waitFor({timeout:6000});
 }
 const accounts=await fetch(origin+"/api/admin/accounts",{headers:admin}).then(r=>r.json());
 const id=accounts.accounts.find(a=>a.display_name==="甲验收").id;
 await post("/api/admin/agent-quota",{id:randomUUID(),action:"grant",amount:5,reason:"浏览器测试"},{'X-Echo-Account':id});
 await a.getByText(/今天还能用 15 次/).waitFor({timeout:6000});
 assert.equal(await b.getByText(/今天还能用 10 次/).count(),1);
 await post("/api/admin/agent-quota",{id:randomUUID(),action:"reset",reason:"浏览器测试"},{'X-Echo-Account':id});
 await a.getByText(/今天还能用 10 次/).waitFor({timeout:6000});
 assert.equal(await b.getByText(/今天还能用 10 次/).count(),1);
 const ops=await browser.newPage();
 await ops.goto(origin+"/admin/agent");
 await ops.getByLabel("后台访问口令").fill(token);
 await ops.getByRole("button",{name:"进入后台"}).click();
 await ops.getByLabel("选择用户").selectOption(id);
 const membership=ops.getByLabel("用户方案");
 await membership.selectOption("pro");
 await a.getByText(/AI 整理 · 不限次数/).waitFor({timeout:6000});
 await a.locator(".pilot-plan").getByText("Pro",{exact:true}).waitFor();
 assert.equal(await b.locator(".pilot-plan").getByText("Free",{exact:true}).count(),1);
 assert.equal(await b.getByText(/今天还能用 10 次/).count(),1);
 await membership.selectOption("free");
 await a.getByText(/今天还能用 10 次/).waitFor({timeout:6000});
 await a.locator(".pilot-plan").getByText("Free",{exact:true}).waitFor();
 await a.locator("textarea").first().fill("甲的跨端验收便签");
 await a.getByRole("button",{name:"保存笔记",exact:true}).click();
 await a.getByText("笔记已保存",{exact:true}).waitFor({timeout:6000});
 await b.reload();
 await b.getByText(/今天还能用 10 次/).waitFor({timeout:6000});
 assert.equal(await b.getByText("甲的跨端验收便签",{exact:true}).count(),0);
 console.log("PASS: Chrome 双账号进入、手工便签隔离、补发和重置自动呈现，无刷新");
} finally {
 await browser?.close();
 svc.kill("SIGTERM");
 await Promise.race([done,nap(6000)]);
 if(svc.exitCode===null){svc.kill("SIGKILL");await done;}
 await rm(work,{force:true,recursive:true});
}
