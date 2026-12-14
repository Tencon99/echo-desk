import { chromium } from 'playwright-core';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const mode = process.argv[2] || '--demo';
if (!['--demo','--serial'].includes(mode)) throw Error('用法：node run.mjs --demo | --serial [输入 WAV]');
const work = mkdtempSync(join(tmpdir(), 'echo-simulator-'));
const evidence = join(root, 'simulator/.generated');
mkdirSync(evidence, {recursive:true});
const transcript = '今天产品评审通过。请小王明天下午三点前确认样机，并把测试结果发给团队。';
const verify = process.env.ECHO_VERIFY === '1';
const summarize = process.env.ECHO_SUMMARY === '1';
if(summarize && process.argv[3]) throw Error('自动整理仅允许使用内置合成语音');
const wav = join(work, 'fixture.wav');
if (process.argv[3]) {
  execFileSync('ffmpeg',['-v','error','-i',process.argv[3],'-t','25','-ac','1','-ar','48000','-c:a','pcm_s16le',wav],{stdio:'inherit'});
} else {
  const aiff = join(work, 'fixture.aiff');
  execFileSync('say',['-v','Tingting','-o',aiff,transcript]);
  execFileSync('ffmpeg',['-v','error','-i',aiff,'-ac','1','-ar','48000','-c:a','pcm_s16le',wav],{stdio:'inherit'});
}
const web = spawn(join(root,'.venv/bin/python'),[join(root,'simulator/serve.py')],{
  cwd:root, env:{...process.env,ECHO_DATA:join(work,'db')}, stdio:['ignore','pipe','inherit'],
});
let webDead = false;
web.on('exit',()=>webDead=true);
let browser, serial, closing=false;
const shutdown = async () => {
  if(closing) return; closing=true;
  serial?.kill();
  try {await browser?.close();} finally { web.kill(); }
};
for(const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>shutdown());
try {
  const addr = createInterface({input:web.stdout});
  let assigned;
  try {
    const first = await Promise.race([addr[Symbol.asyncIterator]().next(), sleep(30000,null,{ref:false})]);
    if (!first?.value || !/^\d{1,5}$/.test(first.value)) throw Error('隔离服务未返回本机端口');
    assigned = Number(first.value);
  } finally { addr.close(); }
  const origin = 'http://127.0.0.1:' + assigned;
  for(let i=0;i<300;i++){
    if(webDead) throw Error('隔离服务启动失败');
    const state = await fetch(origin+'/api/state').catch(()=>null);
    if(state?.ok){ if((await state.json()).entries.length) throw Error('预期空白隔离库'); break; }
    if(i===299) throw Error('隔离服务未就绪');
    await sleep(150);
  }
  browser = await chromium.launch({channel:'chrome',headless:mode==='--demo' && !process.env.ECHO_SHOW,args:[
    '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-file-for-fake-audio-capture='+wav
  ]});
  const ctx=await browser.newContext({permissions:['microphone']});
  await ctx.route('**/*',r=> new URL(r.request().url()).origin===origin ? r.continue() : r.abort());
  const page=await ctx.newPage();
  page.setDefaultTimeout(30000);
  await page.goto(origin);
  console.log("录音页已就绪",origin);
  const audioCount=()=>page.getByRole('button',{name:'回放与导出',exact:true}).count();
  let recording=false, start=0;
  async function event(line) {
    if(line.trim()==='ECHO/1 READY'){
      if(recording) await event('ECHO/1 STOP');
      return;
    }
    if(line.trim()==='ECHO/1 START' && !recording){
      await page.getByRole('button',{name:'开始录音',exact:true}).click();
      await page.getByRole('button',{name:'结束并保存',exact:true}).waitFor();
      recording=true; start=Date.now(); console.log('START → Echo Desk 录音中');
    } else if(line.trim()==='ECHO/1 STOP' && recording) {
      await sleep(Math.max(0,(mode==='--demo'||verify?8200:3500)-(Date.now()-start)));
      const before=await audioCount();
      await page.getByRole('button',{name:'结束并保存',exact:true}).click();
      await page.getByRole('button',{name:'回放与导出',exact:true}).nth(before).waitFor();
      recording=false; console.log('STOP → 音频已保存到 Echo Desk');
    }
  }
  async function checkRecording(){
    await page.reload();
    await page.getByRole('button',{name:'回放与导出',exact:true}).click();
    await page.waitForFunction(()=> document.querySelector('audio')?.duration > 2 && Number.isFinite(document.querySelector('audio')?.duration),null,{timeout:5000}).catch(async()=>{
      await page.waitForFunction(()=>document.querySelector('audio')?.readyState>=2);
    });
    const audio = page.locator('audio');
    if(!await audio.evaluate(a=>a.readyState>=2 && !a.error)) throw Error('录音不可回放');
    const click = name => page.getByRole('button',{name,exact:true}).first().click();
    await click('转成文字');
    await page.waitForFunction(()=>document.querySelector('textarea').value.trim().length>3,null,{timeout:240000});
    const text=await page.locator('textarea').inputValue();
    if (!process.argv[3] && !/产品|评审|测试|团队/.test(text)) throw Error('转写结果与合成音频不符');
    if(!process.argv[3])console.log('实际转写',text);
    await click('保存笔记');
    await page.getByText(text,{exact:true}).first().waitFor();
    if(summarize){
      page.on('dialog',d=>d.accept());
      await page.locator('textarea').fill(text);
      await click('整理摘要与待办');
      await page.getByText('编辑摘要',{exact:true}).waitFor({timeout:100000});
      await click('编辑摘要');
      const summary=await page.locator('textarea').inputValue();
      await click('保存笔记');
      await page.locator('.row').getByText(summary,{exact:true}).first().waitFor();
      const todo=page.getByRole('button',{name:/^＋/}).first();
      await todo.click();
      const action=await page.locator('textarea').inputValue();
      await click('添加待办');
      await page.locator('.row').getByText(action,{exact:true}).first().waitFor();
      console.log('摘要',summary,'待办',action);
    }
    await page.reload();
    await page.getByText(text,{exact:true}).first().waitFor();
    if(summarize)await page.getByRole('button',{name:'完成',exact:true}).first().waitFor();
    await page.screenshot({path:join(evidence,'echo-desk-demo.png'),fullPage:true});
    console.log('PASS：回放、实际转写、保存与刷新验证通过');
    if(verify && process.env.ECHO_HOLD==='1'){await page.waitForFunction(()=>document.querySelector('.row.done'),null,{timeout:600000}); console.log('PASS：手机完成待办后网页已同步');}
  }
  if(mode==='--demo'){
    await event('ECHO/1 READY');
    await event('ECHO/1 START');
    await event('ECHO/1 STOP');
    await checkRecording();
  } else {
    serial=spawn(process.env.ECHO_PYSERIAL || join(process.env.HOME, 'Library/Caches/EchoDesk/simulator-python/bin/python'),[join(root,'simulator/serial_bridge.py')],{stdio:['ignore','pipe','inherit']});
    const lines=createInterface({input:serial.stdout});
    try { for await(const line of lines) {
      const wasRecording=recording;
      await event(line);
      if(verify&&wasRecording&&line.trim()==='ECHO/1 STOP'){await checkRecording();closing=true;break;}
    } }
    finally { lines.close(); }
    if(closing){closing=false;await shutdown();} else throw Error('Wokwi 串口已断开，请重启仿真和桥接');
  }
} finally { await shutdown(); }
