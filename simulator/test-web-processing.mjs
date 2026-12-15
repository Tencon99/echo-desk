import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { once } from "node:events";
const assets = new URL("../dist/", import.meta.url);
const uploads = new Map(), jobs = new Map();
let quota = 2, launchCount = 0, canUpload = true;
const launches = [];
const server = createServer(async (req,res) => {
  const path = req.url.split("?")[0], json = (n,x) => res.writeHead(n,{"Content-Type":"application/json"}).end(JSON.stringify(x));
  if (path === "/api/pilot/me") return json(200,{id:"fixture",display_name:"验收",plan:"free"});
  if (path === "/api/state") return json(200,{left:quota,entries:[]});
  if (path === "/api/agent/quota") return json(200,{plan:"free",remaining:quota});
  if (path === "/api/voice-notes") return json(200,[...uploads.values()].map(v=>({...v,...jobs.get(v.id)})));
  const upload = path.match(/^\/api\/recordings\/([^/]+)$/);
  if (req.method==="PUT" && upload) {
    for await (const chunk of req) void chunk;
    if (!canUpload) return json(503,{detail:"暂时无法同步"});
    uploads.set(upload[1],{id:upload[1],stage:"saved",audio_available:true,from_device:false,captured:new Date().toISOString()});
    return json(200,{synced:true});
  }
  const processing = path.match(/^\/api\/recordings\/([^/]+)\/processing$/);
  if (req.method==="GET" && processing) {
    const id=processing[1], job=jobs.get(id);
    return job ? json(200,{id,status:job.stage,remaining:quota,retryable:true,error:"summary_unavailable"}) : json(404,{});
  }
  if (req.method==="POST" && processing) {
    const id=processing[1];
    assert(uploads.has(id),"audio needs to be saved prior to queueing");
    const existing=jobs.get(id);
    let body="";
    for await (const chunk of req) body+=chunk;
    assert.deepEqual(JSON.parse(body),existing?.stage === "failed"?{retry:true}:{});
    if (!existing || existing.stage==="failed") {
      jobs.set(id,{stage:"queued"});
      launchCount++;
    }
    launches.push(id);
    return json(202,{id,status:"queued",remaining:quota,error:null});
  }
  const file=path==="/"?"index.html":path.slice(1);
  if (!["index.html","ui.css","ui.js"].includes(file)) return json(404,{});
  res.writeHead(200,{"Content-Type":file.endsWith("js")?"text/javascript":file.endsWith("css")?"text/css":"text/html"})
    .end(await readFile(new URL(file,assets)));
});
server.listen(0,"127.0.0.1");
await once(server,"listening");
const browser=await chromium.launch({channel:"chrome",headless:true});
try {
  const page=await browser.newPage(), url="http://127.0.0.1:"+server.address().port;
  const composer=page.getByRole("region",{name:"新建语音便签"});
  const wav={name:"fixture.wav",mimeType:"audio/wav",buffer:Buffer.from("synthetic WAV fixture")};
  await page.goto(url);
  await page.getByText(/今天还能用 2 次/).waitFor();
  const longAudio = Buffer.alloc(44 + 121*8000);
  longAudio.write("RIFF",0); longAudio.writeUInt32LE(longAudio.length-8,4);
  longAudio.write("WAVEfmt ",8); longAudio.writeUInt32LE(16,16); longAudio.writeUInt16LE(1,20);
  longAudio.writeUInt16LE(1,22); longAudio.writeUInt32LE(8000,24); longAudio.writeUInt32LE(8000,28);
  longAudio.writeUInt16LE(1,32); longAudio.writeUInt16LE(8,34); longAudio.write("data",36);
  longAudio.writeUInt32LE(longAudio.length-44,40);
  await composer.locator("input[type=file]").setInputFiles({name:"long.wav",mimeType:"audio/wav",buffer:longAudio});
  await composer.getByRole("alert").getByText(/单条录音最多 2 分钟/).waitFor();
  assert.equal(uploads.size,0,"too-long imports should be blocked before saving");
  await composer.locator("input[type=file]").setInputFiles(wav);
  await composer.getByRole("button",{name:"保存语音便签"}).click();
  await composer.getByText(/可在便签中查看整理进度/).waitFor();
  const [id]=launches;
  const card=page.locator(`[data-voice-id="${id}"]`);
  await card.getByText("等待处理").waitFor();
  await page.reload();
  await card.getByText("等待处理").waitFor();
  assert.equal(launches.length,1,"reload must not resubmit");
  jobs.set(id,{stage:"transcribing"});
  await card.getByText("正在转写").waitFor();
  jobs.set(id,{stage:"summarizing"});
  await card.getByText("正在整理").waitFor();
  jobs.set(id,{stage:"failed"});
  await card.getByText("处理未完成").waitFor();
  await card.getByRole("button").first().click();
  const submitted = page.waitForResponse(res=>res.request().method()==="POST" && res.url().endsWith("/processing"));
  await page.getByRole("button",{name:"重试整理"}).click();
  await submitted;
  assert.deepEqual(launches,[id,id],"retry must reuse recording identity");
  jobs.set(id,{stage:"saved",summary:"已整理的便签",transcript:"录音文字",todos:["安排回访"]});
  quota=1;
  const sheet=page.getByRole("dialog",{name:"语音便签"});
  await sheet.getByText("已整理的便签",{exact:true}).waitFor();
  await sheet.getByText("安排回访",{exact:true}).waitFor();
  await page.getByText(/今天还能用 1 次/).waitFor({timeout:18000});
  assert.equal(launchCount,2);
  await page.reload();
  await composer.locator("input[type=file]").setInputFiles(wav);
  await composer.getByRole("checkbox",{name:"转写并整理"}).uncheck();
  await composer.getByRole("button",{name:"保存语音便签"}).click();
  await composer.getByText(/录音已保存/).waitFor();
  assert.equal(launches.length,2,"original-only save must not queue");
  assert.equal(uploads.size,2);
  const capture=await browser.newPage();
  await capture.clock.install();
  await capture.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => ({getTracks:()=>[{stop(){}}]});
    window.MediaRecorder = class {
      constructor(){this.state="inactive";this.mimeType="audio/wav";}
      start(){this.state="recording";}
      stop(){
        this.state="inactive";
        this.ondataavailable?.({data:new Blob(["fixture audio"],{type:this.mimeType})});
        this.onstop?.();
      }
    };
  });
  await capture.goto(url);
  const captureArea=capture.getByRole("region",{name:"新建语音便签"});
  await captureArea.getByRole("button",{name:"开始录音"}).click();
  await captureArea.getByRole("button",{name:"结束录音"}).waitFor();
  await capture.clock.fastForward(120100);
  await captureArea.getByText(/已录满 2 分钟.*录音已保存/).waitFor();
  assert.equal(uploads.size,3,"auto-stopped clip must upload without another click");
  canUpload=false;
  await captureArea.getByRole("button",{name:"开始录音"}).click();
  await captureArea.getByRole("button",{name:"结束录音"}).waitFor();
  await capture.clock.fastForward(120100);
  await captureArea.getByRole("alert").getByText(/录音已保存到本机/).waitFor();
  await capture.reload();
  await captureArea.getByText("恢复了一条尚未同步的录音。").waitFor();
  canUpload=true;
  await captureArea.getByRole("button",{name:"保存语音便签"}).click();
  await captureArea.getByText(/已录满 2 分钟.*录音已保存/).waitFor();
  assert.equal(uploads.size,4,"network failure followed by reload must retain capped original");
  assert.equal(launches.length,2);
  console.log("PASS 网页处理：入队、刷新续看、转写/整理状态、同 ID 重试、结果和额度、仅保存；超长导入拦截，2 分钟自动停录并自动保存");
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
