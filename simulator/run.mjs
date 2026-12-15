import {startBoardAppRelay} from './board-app-relay.mjs';
import { boardAudio } from './board-audio.mjs';
import { startDeviceMqtt } from './device-mqtt.mjs';
import { nativeBridge } from './native-mac/bridge.mjs';
import { chromium } from 'playwright-core';
import { randomBytes } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const mode = process.argv[2] || '--demo';
if (!['--demo','--serial'].includes(mode)) throw Error('用法：node run.mjs --demo | --serial [输入 WAV]');
const transcript = process.env.ECHO_HOLD === '1' ? '今天蓝鲸样机评审通过。请创建一条待办：核对蓝鲸样机的录音。' : '今天产品评审通过。请小王明天下午三点前确认样机，并把测试结果发给团队。';
const verify = process.env.ECHO_VERIFY === '1';
const summarize = process.env.ECHO_SUMMARY === '1';
const liveMic = process.env.ECHO_MIC === '1';
const board = process.env.ECHO_BOARD_AUDIO === "1";
const relayMode = process.env.ECHO_BOARD_APP_RELAY === "1";
if(relayMode && (!board || mode !== "--serial"))throw Error("App 中继仅用于板端串口演示");
const mqttEnabled = process.env.ECHO_DEVICE_MQTT === "1";
if (mqttEnabled && (!board || mode !== "--serial")) throw Error("设备 MQTT 只用于板端串口演示");
const native = process.env.ECHO_NATIVE_MAC === '1';
const nativeFixture = native && mode === '--demo';
const nativePersistent = process.env.ECHO_NATIVE_PERSIST === "1";
const pilotTarget = process.env.ECHO_NATIVE_PILOT_ORIGIN || "";
const pilotKey = process.env.ECHO_NATIVE_PILOT_DEVICE_KEY || "";
let pilotOrigin = "", pilotHeaders = {};
if (pilotTarget || pilotKey) {
  const u = new URL(pilotTarget);
  const loopback = ["localhost","127.0.0.1","[::1]"].includes(u.hostname);
  if (!native || nativeFixture || !liveMic || !/^[a-zA-Z0-9_-]{32,150}$/.test(pilotKey) ||
      !(u.protocol==="https:" || (u.protocol==="http:" && loopback)) ||
      u.username || u.password || u.pathname!=="/" || u.search || u.hash)
    throw Error("试点桥接必须用已绑定设备的 HTTPS 地址，本机隔离验收除外");
  pilotOrigin = u.origin;
  pilotHeaders = {"X-Echo-Device-Key":pilotKey};
}

if (nativePersistent && (!pilotOrigin.startsWith("https://") || nativeFixture || !native || mode !== "--serial"))
  throw Error("常驻桥接仅开放给已绑定的本机试用设备");

if(native && !nativeFixture && !liveMic) throw Error('Mac 原生麦克风需要 ECHO_MIC=1');
const micAuto = liveMic && process.env.ECHO_MIC_AUTO === '1';
if(native && board) throw Error('Choose Mac microphone or board fixture, not both');
const bridgeToken = mode === '--serial' || nativeFixture ? randomBytes(32).toString('hex') : '';
let report = async () => {};
const offline = process.env.ECHO_OFFLINE === '1';
if(offline && mode!=='--demo') throw Error('浏览器断网验收仅用于 --demo 模式');
if(liveMic && (mode !== '--serial' || verify || summarize || process.argv[3])) {
  throw Error('真麦克风仅用于手动串口演示，不可和 WAV、自动验收或自动整理同用');
}
const work = mkdtempSync(join(tmpdir(), 'echo-simulator-'));
let boardDb;
if (!relayMode && process.env.ECHO_BOARD_RESUME_DATA) {
  if (!board || mode !== '--serial') throw Error('只有板端验收模式可以复用验收库');
  boardDb = realpathSync(process.env.ECHO_BOARD_RESUME_DATA);
  const folder = dirname(boardDb);
  if (dirname(folder) !== realpathSync(tmpdir()) || !/^echo-simulator-[A-Za-z0-9]+$/.test(basename(folder)) || basename(boardDb) !== 'db') {
    throw Error('只允许复用这台 Mac 的隔离验收数据目录');
  }
}
// 真麦重启复用本机原验收库；合成回归仍始终创建空库。
let nativeDb;
if (process.env.ECHO_NATIVE_RESUME_DATA) {
  if (!native || nativeFixture || mode !== '--serial') throw Error('只有真麦验收可以复用真麦库');
  nativeDb = realpathSync(process.env.ECHO_NATIVE_RESUME_DATA);
  const folder = dirname(nativeDb);
  if (dirname(folder) !== realpathSync(tmpdir()) || !/^echo-simulator-[A-Za-z0-9]+$/.test(basename(folder)) || basename(nativeDb) !== 'db') {
    throw Error('只允许复用这台 Mac 的隔离真麦目录');
  }
}
const evidence = join(root, 'simulator/.generated');
mkdirSync(evidence, {recursive:true});
if(summarize && process.argv[3]) throw Error('自动整理仅允许使用内置合成语音');
const wav = join(work, 'fixture.wav');
if (!liveMic && !board && process.argv[3]) {
  execFileSync('ffmpeg',['-v','error','-i',process.argv[3],'-t','25','-ac','1','-ar','48000','-c:a','pcm_s16le',wav],{stdio:'inherit'});
} else if (!liveMic && !board) {
  const aiff = join(work, 'fixture.aiff');
  execFileSync('say',['-v','Tingting','-o',aiff,transcript]);
  execFileSync('ffmpeg',['-v','error','-i',aiff,'-ac','1','-ar','48000','-c:a','pcm_s16le',wav],{stdio:'inherit'});
}
const web = nativePersistent || relayMode ? null : spawn(join(root,'.venv/bin/python'),[join(root,'simulator/serve.py')],{
  cwd:root, env:{...process.env,ECHO_DATA:boardDb || nativeDb || join(work,'db'), ECHO_BRIDGE_TOKEN:bridgeToken}, stdio:['ignore','pipe','inherit'],
});
let webDead = false;
web?.on('exit',()=>webDead=true);
let browser, serial, nativeCapture, deviceMqtt, appRelay, closing=false;
const shutdown = async () => {
  if(closing) return; closing=true;
  serial?.kill();
  await nativeCapture?.close().catch(()=>{});
  await report("disconnected").catch(() => {});
  await deviceMqtt?.close().catch(() => {});
  try {await browser?.close();} finally { web?.kill(); }
};
for(const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>shutdown());
try { runner: {
  let origin = pilotOrigin;
  if (web) {
    const addr = createInterface({input:web.stdout});
    try {
      const first = await Promise.race([addr[Symbol.asyncIterator]().next(), sleep(30000,null,{ref:false})]);
      if (!first?.value || !/^\d{1,5}$/.test(first.value)) throw Error('隔离服务未返回本机端口');
      origin = 'http://127.0.0.1:' + Number(first.value);
    } finally { addr.close(); }
  }
  let deviceState = 'disconnected', lastBeat = 0, lastBoardLink, lastCapture = null;
  const statusToBackend = async payload => {
    const res = await fetch((pilotOrigin || origin) + '/api/device/status', {
      method:'POST', redirect:'error', headers:pilotOrigin?{'Content-Type':'application/json',...pilotHeaders}:{'Content-Type':'application/json','X-Echo-Bridge':bridgeToken},
      body:JSON.stringify(payload), signal:AbortSignal.timeout(1500),
    });
    if (!res.ok) throw Error('设备状态写入失败 (HTTP ' + res.status + ')');
  };
  if (mqttEnabled && !relayMode) {
    deviceMqtt = await startDeviceMqtt(statusToBackend, error => console.error('MQTT 状态转发失败:', error.message));
    console.log('设备状态使用本机 MQTT（仅回环）；录音文件仍走 HTTP');
  }
  let lastReportError = 0;
  report = async (state = deviceState, capture) => {
    if (!bridgeToken || relayMode) return;
    if (capture !== undefined || state !== deviceState) lastCapture = capture || null;
    deviceState = state;
    const payload = {state, ...(lastCapture || {}), ...(board || native ? {link:state === 'disconnected' ? 'disconnected' : lastBeat && Date.now()-lastBeat<6500 ? 'connected' : 'stale'} : {})};
    if (deviceMqtt) await deviceMqtt.publish(payload);
    else {
      try { await statusToBackend(payload); lastReportError = 0; }
      catch (error) {
        // 试用服务瞬时不可达不应结束串口进程；后续真实心跳会重新上报。
        if (!nativePersistent) throw error;
        if (!closing && Date.now() - lastReportError > 30000) {
          lastReportError = Date.now();
          console.warn("设备状态暂未同步，恢复后自动重试。");
        }
      }
    }
  };
  if (web) for(let i=0;i<300;i++){
    if(webDead) throw Error('隔离服务启动失败');
    const state = await fetch(origin+'/api/state').catch(()=>null);
    if(state?.ok){ if(!boardDb && !nativeDb && (await state.json()).entries.length) throw Error('预期空白隔离库'); break; }
    if(i===299) throw Error('隔离服务未就绪');
    await sleep(150);
  }
  if (board) {
    if (mode !== '--serial') throw Error('板端音频仅接收仿真串口');
    const duration = Math.min(14*3600, Math.max(300, Number(process.env.ECHO_BOARD_KEEPALIVE_SECONDS) || 1200));
    const cap = relayMode ? null : setTimeout(() => void shutdown(), duration*1000);
    if(relayMode){
      appRelay=await startBoardAppRelay({dir:process.env.ECHO_BOARD_RELAY_DIR||join(process.env.HOME,'.echo-board-relay'),
        token:process.env.ECHO_BOARD_RELAY_TOKEN||'',port:Number(process.env.ECHO_BOARD_RELAY_PORT||18792)});
      console.log('App 录音中继 http://127.0.0.1:'+appRelay.port+'（不直传云端）');
    } else console.log('Wokwi 板端音频查看页',origin,'（浏览器和 Mac 均不收音）');
    const pulse = setInterval(() => {
      const alive = Boolean(lastBeat && Date.now()-lastBeat<6500);
      if (alive || lastBoardLink !== alive) void report().catch(() => {});
      lastBoardLink = alive;
    }, 1400);
    try {
      while(!closing && !webDead) {
        lastBeat=0;
        serial = spawn(process.env.ECHO_PYSERIAL || join(process.env.HOME,'Library/Caches/EchoDesk/simulator-python/bin/python'),
          [join(root,'simulator/micropython/load.py'),'--follow'],{stdio:['pipe','pipe','inherit'],env:{...process.env,ECHO_BOARD_ACK_STDIN:'1'}});
        const link=serial;
        link.stdin.on('error',()=>{});
        const stream=createInterface({input:link.stdout});
        let armed=false;
        const capture=boardAudio({origin,report,summarize:!relayMode,defer:true,acceptClip:appRelay?.accept,ack:id=>{
          if(link.stdin.writable)link.stdin.write('ECHO/1 ACK '+id+'\n');
        }});
        stream.on('line',() => {lastBeat=Date.now();});
        try {
          for await (const raw of stream) {
            const line=raw.trim();
            if(line==='ECHO/1 READY') {
              armed=true;
              await report('ready');
              console.log('Wokwi ESP32 READY');
              continue;
            }
            if(armed) await capture(line);
          }
        } finally { stream.close(); }
        lastBeat=0;
        if(!closing && !webDead) {
          await report('disconnected').catch(() => {});
          console.log('Wokwi 串口断开；网页和已有录音继续可用，桥接将重连。');
          await sleep(1500);
        }
      }
    } finally {clearTimeout(cap);clearInterval(pulse);}
    await shutdown();
    break runner;
  }
  if(native){
    nativeCapture=await nativeBridge({origin:pilotOrigin||origin,work,report,fixture:nativeFixture?wav:null,summarize:micAuto||summarize,deviceHeaders:pilotHeaders,spoolDir:process.env.ECHO_NATIVE_SPOOL_DIR});
    console.log('录音查看页',pilotOrigin||origin,'（浏览器不负责录音）');
    if(nativeFixture){
      lastBeat=Date.now();
      await nativeCapture.event('ECHO/1 START');
      await nativeCapture.event('ECHO/1 STOP');
      const list=await fetch(origin+'/api/recordings',{headers:{'X-Echo-Upload':'1'}}).then(r=>r.json());
      if(list.length!==1||summarize&&(!list[0].summary||!list[0].transcript))throw Error('原生桥接验收未收到录音/整理');
      const bytes=await fetch(origin+'/api/recordings/'+list[0].id+'/audio',{headers:{'X-Echo-Upload':'1'}}).then(r=>r.arrayBuffer());
      if(bytes.byteLength<44)throw Error('服务端回读音频失败');
      const quota=await fetch(origin+'/api/agent/quota').then(r=>r.json());
      if(quota.remaining!==(summarize?9:10))throw Error('整理额度不符');
      console.log('PASS：原生桥接接口验证（测试音频，不使用 Mac 麦克风）');
    }else{
      const nativeKeepalive = Math.min(7200, Math.max(300, Number(process.env.ECHO_NATIVE_KEEPALIVE_SECONDS) || 1200));
      // 单次演示仍有退出上限；用户的常驻试用桥由 LaunchAgent 管理。
      const cap=nativePersistent ? null : setTimeout(()=>void shutdown(),nativeKeepalive*1000);
      let armed=false, polling=false;
      const pulse=setInterval(async()=>{
        if(polling||closing||!armed) return;
        polling=true;
        try {
          const alive=Boolean(lastBeat && Date.now()-lastBeat<4200);
          if(!alive && lastBoardLink!==false) {
            await nativeCapture.disconnect();
            if(!lastCapture) await report('disconnected');
          }
          if(alive) await nativeCapture.ready();
          if(alive || lastBoardLink!==alive) await report();
          lastBoardLink=alive;
        }catch(e){ if(!closing) console.error(e.message); }
        finally{polling=false;}
      },650);
      try {
        while(!closing&&!webDead){
          armed=false; lastBeat=0;
          serial=spawn(process.env.ECHO_PYSERIAL || join(process.env.HOME,'Library/Caches/EchoDesk/simulator-python/bin/python'),
            [join(root,'simulator/micropython/load.py'),'--follow'],{stdio:['ignore','pipe','inherit']});
          const stream=createInterface({input:serial.stdout});
          stream.on('line',()=>{lastBeat=Date.now();});
          try {
            for await(const raw of stream){
              const line=raw.trim();
              if(line==='ECHO/1 READY'){
                armed=true; lastBoardLink=true;
                await report('mic_required');
                await nativeCapture.ready();
                console.log('Wokwi ESP32 READY (Mac microphone demo)');
                continue;
              }
              if(!armed)continue;
              if(line==='ECHO/1 PING'){
                if(lastBoardLink===false&&!lastCapture) await report('mic_required');
                continue;
              }
              if(!lastBeat||Date.now()-lastBeat>=4200)continue;
              if(line==='ECHO/1 START') await nativeCapture.event(line);
              if(line==='ECHO/1 STOP') void nativeCapture.event(line);
            }
          }finally{
            stream.close(); armed=false; lastBeat=0; lastBoardLink=false;
            await nativeCapture.disconnect();
          }
          if(!closing&&!webDead){
            if(!lastCapture)await report('disconnected').catch(()=>{});
            await sleep(1200);
          }
        }
      }finally{clearTimeout(cap);clearInterval(pulse);}
    }
    await shutdown();
    process.exitCode=0;
    break runner;
  }
  let lines, live, serialReady;
  if (mode === '--serial') {
    serial=spawn(process.env.ECHO_PYSERIAL || join(process.env.HOME, 'Library/Caches/EchoDesk/simulator-python/bin/python'),process.env.ECHO_MICROPYTHON==='1' ? [join(root,'simulator/micropython/load.py'),'--follow'] : [join(root,'simulator/serial_bridge.py')],{stdio:['ignore','pipe','inherit']});
    lines = createInterface({input:serial.stdout});
    serialReady = new Promise((resolve,reject) => {
      serial.once('exit', () => reject(Error('Wokwi 串口没有进入 READY，请重启仿真')));
      lines.on('line', line => {
        lastBeat = Date.now();
        if (line.trim() === 'ECHO/1 READY') resolve();
      });
    });
    serialReady = serialReady.then(async () => {
      await report('ready');
      console.log('Wokwi ESP32 READY');
      live = setInterval(() => {
        const alive = lastBeat && Date.now()-lastBeat<6500;
        if (alive || (board && lastBoardLink !== alive)) void report().catch(() => {});
        lastBoardLink = alive;
      }, 1400);
      live.unref();
    });
    if (liveMic || board) serialReady.catch(() => {}); else await serialReady;
  }
  browser = await chromium.launch({channel:'chrome',headless:!liveMic && !process.env.ECHO_SHOW && (mode==='--demo' || verify),args:liveMic?[]:[
    '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-file-for-fake-audio-capture='+wav
  ]});
  const ctx=await browser.newContext(liveMic?{}:{permissions:['microphone'],viewport:{width:1380,height:930}});
  await ctx.route('**/*',r=> new URL(r.request().url()).origin===origin ? r.continue() : r.abort());
  // Real microphones and arbitrary files never opt in to cloud processing from this harness.
  await ctx.addInitScript(enabled => {
    localStorage.setItem("echo-record-auto", enabled ? "on" : "off");
  }, (summarize && !offline) || micAuto);
  const page=await ctx.newPage();
  page.setDefaultTimeout(30000);
  page.on('response',r=>{
    if (/\/api\/(audio|agent\/execute)$/.test(r.url()))
      console.log(new URL(r.url()).pathname, r.status());
  });
  page.on('pageerror',e=>console.error('浏览器错误',e.message));
  await page.goto(origin);
  console.log("录音页已就绪",origin,liveMic?"真麦克风：先点启用 Mac 麦克风，再按 Wokwi 蓝键":"测试 WAV");
  const audioCount=()=>page.getByRole('button',{name:'回放与导出',exact:true}).count();
  let recording=false, stopping=false, start=0, recordingCap;
  async function event(line) {
    if(line.trim()==='ECHO/1 PING'){ await report(); return; }
    if(line.trim()==='ECHO/1 READY'){
      console.log('Wokwi ESP32 READY');
      if(recording) await event('ECHO/1 STOP');
      await report('ready');
      return;
    }
    if (/^ECHO\/1 (START|STOP)$/.test(line.trim())) console.log('Wokwi 串口收到:', line.trim());
    if(line.trim()==='ECHO/1 START' && !recording){
      if (liveMic) {
        const mic = page.getByRole('button',{name:'启用 Mac 麦克风',exact:true});
        if (await mic.getAttribute('data-mic-ready',{timeout:5000}).catch(() => 'no') !== 'yes') {
          await report('mic_required');
          console.log('跳过按键：等待用户在录音页授权 Mac 麦克风');
          return;
        }
      }
      await report('waiting');
      await page.getByRole('button',{name:'开始录音',exact:true}).click({timeout:6500});
      try {
        await page.getByRole('button',{name:'结束并保存',exact:true}).waitFor({timeout:liveMic?20000:30000});
      } catch (err) {
        if(!liveMic) throw err;
        // Navigate away from the old recorder to cancel a late permission response,
        // but keep the Chrome window and service available for a safe retry.
        await page.reload({waitUntil:'domcontentloaded'});
        await report('mic_required');
        console.error('麦克风未开始录音，请先在录音页重新启用。');
        return;
      }
      await report('recording');
      recording=true; start=Date.now(); console.log('START → Echo Desk 录音中');
      if (liveMic) {
        recordingCap = setTimeout(() => { void event('ECHO/1 STOP').catch(() => shutdown()); }, 26000);
        recordingCap.unref();
      }
    } else if(line.trim()==='ECHO/1 STOP' && recording && !stopping) {
      stopping=true; clearTimeout(recordingCap);
      try {
      if(!liveMic) await sleep(Math.max(0,(mode==='--demo'||verify?8200:3500)-(Date.now()-start)));
      const stop=page.getByRole('button',{name:'结束并保存',exact:true});
      if(liveMic && !await stop.isVisible()){recording=false; return;}
      await report('saving');
      const before=await audioCount();
      await page.getByRole('button',{name:'结束并保存',exact:true}).click();
      await page.getByRole('button',{name:'回放与导出',exact:true}).nth(before).waitFor();
      await report('saved');
      recording=false; console.log('STOP → 音频已保存到 Echo Desk');
      } finally { stopping=false; }
    }
  }
  async function checkRecording(){
    if(summarize) await page.locator('.cliptitle small').filter({hasText:'已整理'}).waitFor({timeout:240000});
    await page.reload();
    await page.getByRole('button',{name:'回放与导出',exact:true}).click();
    await page.waitForFunction(()=> document.querySelector('audio')?.duration > 2 && Number.isFinite(document.querySelector('audio')?.duration),null,{timeout:5000}).catch(async()=>{
      await page.waitForFunction(()=>document.querySelector('audio')?.readyState>=2);
    });
    const audio = page.locator('audio');
    if(!await audio.evaluate(a=>a.readyState>=2 && !a.error)) throw Error('录音不可回放');
    const click = name => page.getByRole('button',{name,exact:true}).first().click();
    let output, action;
    if(!summarize){
      await click('转成文字');
      await page.waitForFunction(()=>document.querySelector('textarea').value.trim().length>3,null,{timeout:240000});
      const text=await page.locator('textarea').inputValue();
      if (!process.argv[3] && !/产品|评审|测试|团队/.test(text)) throw Error('转写结果与合成音频不符');
      if(!process.argv[3])console.log('实际转写',text);
      await click('保存笔记');
      await page.getByText(text,{exact:true}).first().waitFor();
    } else {
      await page.locator('.cliptitle small').filter({hasText:'已整理'}).waitFor({timeout:240000});
      await page.getByText('今日智能整理剩 9 次',{exact:true}).waitFor();
      output=await fetch(origin+'/api/state').then(r=>r.json()).then(state=>{
        const row=state.entries.find(e=>e.tool==='note');
        const todos=state.entries.filter(e=>e.tool==='create_todo');
        if(!row)throw Error("未保存摘要");
        return {summary:row.body,todos:todos.map(t=>t.body),ids:todos.map(t=>t.id), original:row.original, count:state.entries.length};
      });
      output.id=await page.evaluate(async ()=>{
        const request=indexedDB.open("echo-desk",1);
        const db=await new Promise((ok,no)=>{request.onsuccess=()=>ok(request.result);request.onerror=no});
        const all=db.transaction('clips').objectStore('clips').getAll();
        const rows=await new Promise((ok,no)=>{all.onsuccess=()=>ok(all.result);all.onerror=no});
        db.close();
        const clip=rows.find(c=>c.job?.state==='done');
        if(!clip)throw Error("录音未标记已完成");
        return clip.id;
      });
      const replay=await fetch(origin+'/api/agent/execute',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({id:output.id,text:output.original}),
      });
      const stateAfterReplay=await fetch(origin+'/api/state').then(r=>r.json());
      if(!replay.ok || (await replay.json()).remaining!==9 || stateAfterReplay.entries.length!==output.count)
        throw Error("同一次录音重放产生额外扣额或记录");
      console.log("PASS：录音整理完成，页面额度 10 → 9；原请求重放保持 9 次、没有重复记录");
      if (["trace","events","metrics"].some(k=>k in output)) throw Error("用户接口暴露后台轨迹");
      if (!output.todos?.length) throw Error("样本没有创建待办");
      await page.locator('.row').getByText(output.summary,{exact:true}).first().waitFor({timeout:30000});
      action=output.todos[0];
      await page.locator('.row').getByText(action,{exact:true}).first().waitFor();
      console.log('摘要',output.summary,'Agent 待办',action);
      const state=await fetch(origin+'/api/state').then(r=>r.json());
      const generated=state.entries.find(e=>e.tool==='create_todo'&&output.ids.includes(e.id)&&e.body===action);
      if (!generated) throw Error("待办没有写入数据库");
      output.todoId=generated.id;
      if(process.env.ECHO_ADMIN_TOKEN) {
        const panel=await ctx.newPage();
        await panel.goto(origin+'/admin/agent');
        await panel.getByLabel('后台访问口令').fill(process.env.ECHO_ADMIN_TOKEN);
        await panel.getByRole('button',{name:'进入后台'}).click();
        await panel.getByRole('navigation',{name:'最近运行'}).getByRole('button',{
          name:new RegExp(output.id.slice(0,8))
        }).click();
        await panel.locator('.trace-row').filter({hasText:'已创建待办'}).first().click();
        const inspector=panel.getByRole('complementary',{name:'步骤详情'});
        await inspector.getByRole('button',{name:'结果',exact:true}).click();
        await inspector.locator('pre').getByText(/committed.*true/).waitFor();
        await panel.screenshot({path:join(evidence,'闭环-后台.png'),fullPage:true});
      }
    }
    await page.reload();
    if(!summarize)await page.locator('.row').first().waitFor();
    if(summarize){
      await page.getByRole('button',{name:'完成',exact:true}).first().waitFor();
      await page.locator('.clip').getByText(output.summary,{exact:true}).first().waitFor();
      const freshContext = await browser.newContext();
      try {
        const fresh = await freshContext.newPage();
        await fresh.goto(origin);
        const card = fresh.locator('.clip').filter({hasText:'已同步'});
        await card.getByText(output.summary,{exact:true}).waitFor();
        await card.getByText('转写原文',{exact:true}).click();
        await card.getByText(output.original,{exact:true}).waitFor();
        await card.getByRole('button',{name:'回放与导出',exact:true}).click();
        await fresh.waitForFunction(() => document.querySelector('.clip audio')?.readyState >= 2);
        await card.locator('audio').evaluate(audio => audio.play());
        await fresh.waitForFunction(() => document.querySelector('.clip audio')?.currentTime > 0.5);
        console.log('PASS：全新 Chrome 会话从本机服务端加载同一段录音、原文和摘要，原音可播放');
      } finally { await freshContext.close(); }
    }
    await page.screenshot({path:join(evidence,'echo-desk-demo.png'),fullPage:true});
    console.log('PASS：回放、实际转写、保存与刷新验证通过');
    if(verify && process.env.ECHO_HOLD==='1'){
      if(!output?.todoId)throw Error("未找到待回写的验收待办");
      console.log('等待模拟器完成合成待办',output.todoId);
      let synced=false;
      const deadline=Date.now()+480000;
      while(!synced&&Date.now()<deadline){
        const state=await fetch(origin+"/api/state").then(r=>r.json());
        synced=state.entries.some(e=>e.id===output.todoId&&e.done===true);
        if(!synced)await sleep(1000);
      }
      if(!synced)throw Error("未收到手机对同一待办的完成回写");
      await page.reload();
      const confirmed = page.locator('.row.done').filter({hasText:action});
      await confirmed.waitFor();
      await page.screenshot({path:join(evidence,'闭环-网页.png'),fullPage:true});
      console.log('PASS：同一待办在手机完成后，真实数据库和网页均已同步');
    }
  }
  if(mode==='--demo'){
    await event('ECHO/1 READY');
    await event('ECHO/1 START');
    if(offline) {
      await ctx.setOffline(true);
      if(await page.evaluate(()=>navigator.onLine)) throw Error('浏览器断网未生效');
      console.log('Chrome 已断网，继续录制合成音频');
    }
    await event('ECHO/1 STOP');
    if(offline) {
      await page.getByRole('button',{name:'回放与导出',exact:true}).click();
      await page.waitForFunction(()=>document.querySelector('audio')?.readyState>=2);
      await page.locator('audio').evaluate(a=>a.play());
      await page.waitForFunction(()=>document.querySelector('audio')?.currentTime>1);
      await page.screenshot({path:join(evidence,'网页离线回放.png'),fullPage:true});
      const initial=await fetch(origin+'/api/agent/quota').then(r=>r.json());
      if(initial.remaining!==10)throw Error("离线保存不应该扣额度");
      if(summarize){
        page.once('dialog',d=>d.accept());
        await page.getByRole('button',{name:'生成摘要',exact:true}).click();
        await page.getByText('取消自动整理',{exact:true}).waitFor();
        console.log('PASS：离线保存不扣额度，逐条确认后加入队列');
      }
      await ctx.setOffline(false);
      console.log('PASS：断网继续录音、保存并离线回放；复网验证转写');
    }
    await checkRecording();
  } else {

    let closeTimeout;
    if(liveMic){
      closeTimeout = setTimeout(() => { void shutdown(); }, 20*60*1000);
      closeTimeout.unref();
    }
    if (liveMic) await serialReady;
    console.log('等待 Wokwi 蓝色按键…');
    try { for await(const line of lines) {
      const wasRecording=recording;
      await event(line);
      if(!liveMic&&verify&&wasRecording&&line.trim()==='ECHO/1 STOP'){await checkRecording();closing=true;break;}
    } }
    finally { clearInterval(live); clearTimeout(closeTimeout); clearTimeout(recordingCap); lines.close(); }
    if(closing){closing=false;await shutdown();} else throw Error('Wokwi 串口已断开，请重启仿真和桥接');
  }
}} finally { await shutdown(); }
