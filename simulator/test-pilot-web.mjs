import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {once} from "node:events";
import assert from "node:assert/strict";
import {chromium} from "playwright-core";
const local = createServer(async (req,res) => {
  if (req.url === "/api/agent/quota/events") {
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.flushHeaders();
    const id=setTimeout(() => res.write('data: {"remaining":9}\n\n'), 200);
    res.on("close",() => clearTimeout(id));
    return;
  }
  const name={"/":"index.html","/ui.js":"ui.js","/ui.css":"ui.css"}[req.url];
  if (!name) { res.writeHead(404).end(); return; }
  res.setHeader("content-type", {"index.html":"text/html","ui.js":"text/javascript","ui.css":"text/css"}[name]);
  res.end(await readFile(new URL("../dist/"+name, import.meta.url)));
}).listen(0,"127.0.0.1");
await once(local,"listening");
const server = "http://127.0.0.1:"+local.address().port;
const browser=await chromium.launch({channel:"chrome",headless:true,args:["--use-fake-ui-for-media-stream","--use-fake-device-for-media-stream"]});
try {
  let auth=false, demo=false, requestedState=0, voice=null, charge=0;
  const page = await browser.newPage();
  await page.route("**/api/**", async route => {
    const req=route.request(), p=new URL(req.url()).pathname;
    const account={id:"account-a",display_name:"验收用户"};
    if (p==="/api/agent/quota/events") return route.continue();
    switch (p) {
      case "/api/pilot/me": return route.fulfill({status:demo ? 404 : auth ? 200:401,json:auth?account:{}});
      case "/api/pilot/redeem":
        assert.deepEqual(req.postDataJSON(),{display_name:"验收用户",code:"test-invite"});
        auth=true; return route.fulfill({json:{...account,recovery_key:"test-recovery-key"}});
      case "/api/pilot/login":
        assert.deepEqual(req.postDataJSON(),{recovery_key:"test-recovery-key"});
        auth=true; return route.fulfill({json:account});
      case "/api/pilot/logout": auth=false; return route.fulfill({json:{ok:true}});
      case "/api/state":
        assert(auth || demo,"account state was fetched before authentication");
        requestedState++;
        return route.fulfill({json:{left:10,entries:[]}});
      case "/api/agent/quota": return route.fulfill({json:{remaining:10}});
      case "/api/device/status": return route.fulfill({json:{enabled:true,state:"ready",connection:"connected",capture:"mac"}});
      case "/api/voice-notes": return route.fulfill({json:voice?[voice]:[]});
      case "/api/audio": return route.fulfill({json:{transcript:"这是测试录音"}});
      case "/api/agent/execute":
        assert.equal(req.postDataJSON().id,voice.id);
        assert.equal(req.postDataJSON().text,voice.transcript); charge++;
        voice.summary="测试摘要";
        return route.fulfill({json:{remaining:9}});
      default:
        if (/^\/api\/recordings\/[^/]+$/.test(p) && req.method()==="PUT") {
          assert.equal(req.headers()["x-echo-account"],account.id);
          assert(req.postDataBuffer().length>40);
          const id=p.split("/").pop(), captured=new URL(req.url()).searchParams.get("captured");
          voice={id,captured,stage:"saved",audio_available:true};
          return route.fulfill({json:{synced:true}});
        }
        if (p.endsWith("/transcript") && req.method()==="PUT") {
          assert.equal(p.split("/").at(-2),voice.id);
          voice.transcript=req.postDataJSON().text;
          return route.fulfill({json:{synced:true}});
        }
        return route.fulfill({status:404});
    }
  });
  await page.goto(server);
  await page.getByRole("heading",{name:"把灵感留在回响"}).waitFor();
  assert.equal(requestedState,0);
  await page.getByLabel("称呼").fill("验收用户");
  await page.getByLabel("邀请码").fill("test-invite");
  await page.getByRole("button",{name:"开通回响"}).click();
  await page.getByLabel("登录密钥").waitFor();
  assert.equal(await page.getByLabel("登录密钥").inputValue(),"test-recovery-key");
  assert.equal(requestedState,0);
  await page.getByRole("button",{name:"我已保存，进入回响"}).click();
  await page.getByText("验收用户 · 试用账号").waitFor();
  await page.getByText("录音设备已连接").waitFor();
  assert.equal(await page.locator("#echo-device").count(),0);
  await page.getByText(/今天还能用 9 次/).waitFor();
  const wav=Buffer.alloc(1644);
  wav.write("RIFF",0); wav.writeUInt32LE(1636,4); wav.write("WAVEfmt ",8);
  wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(16000,24); wav.writeUInt32LE(32000,28);
  wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34); wav.write("data",36); wav.writeUInt32LE(1600,40);
  await page.locator('input[type="file"]').setInputFiles({name:"pilot.wav",mimeType:"audio/wav",buffer:wav});
  await page.getByLabel("同时转写并整理摘要与待办", {exact:false}).check();
  await page.getByRole("button",{name:"保存语音便签"}).click();
  await page.getByText("语音便签已保存并整理。").waitFor();
  await page.getByText("测试摘要", {exact:true}).first().waitFor();
  assert.equal(charge,1);
  await page.getByRole("button",{name:"开始录音"}).click();
  await page.getByText("录音中",{exact:true}).waitFor();
  await page.getByRole("button",{name:"结束录音"}).click();
  await page.getByText("录音已就绪",{exact:false}).waitFor();
  await page.getByRole("button",{name:"保存语音便签"}).click();
  await page.getByText("录音已保存，可在便签中回放。").waitFor();
  assert.equal(charge,1,"saving only audio must not call the Agent");
  await page.getByRole("button",{name:"退出登录"}).click();
  await page.getByRole("heading",{name:"欢迎回来"}).waitFor();
  assert.equal(await page.getByText("验收用户 · 试用账号").count(),0);
  await page.getByLabel("登录密钥").fill("test-recovery-key");
  await page.getByRole("button",{name:"登录",exact:true}).click();
  await page.getByText("验收用户 · 试用账号").waitFor();
  demo=true; auth=false; await page.reload();
  await page.getByRole("button",{name:"保存笔记"}).waitFor();
  await page.locator("#echo-device").waitFor();
  assert.equal(await page.getByRole("button",{name:"退出登录"}).count(),0);
  console.log("PASS: auth gate, one-time key, logout, login, server device, explicit-consent import, browser microphone audio-only save, isolated legacy recording");
} finally { await browser.close(); local.closeAllConnections(); local.close(); }
