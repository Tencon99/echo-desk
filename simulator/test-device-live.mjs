// Dedicated local board-preview acceptance; only pass a generated synthetic WAV.
import { chromium } from 'playwright-core';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const [origin, audioPath] = process.argv.slice(2);
const token = process.env.ECHO_BRIDGE_TOKEN;
if (!origin?.match(/^http:\/\/127\.0\.0\.1:\d+$/) || !token || !audioPath)
  throw Error('用法：ECHO_BRIDGE_TOKEN=… node simulator/test-device-live.mjs 本机地址 合成音频.wav');
const headers = {'X-Echo-Upload':'1'};
const id = randomUUID();
const voice = await readFile(audioPath);
async function req(path, method, body, extra = {}) {
  const r = await fetch(origin + path, {method,body,headers:{...headers,...extra}});
  if(!r.ok) throw Error(path + ': ' + r.status);
  return r;
}
const board = async (state, link='connected') => req('/api/device/status','POST',JSON.stringify({state,link}),{
  'Content-Type':'application/json','X-Echo-Bridge':token,
});
const browser = await chromium.launch({channel:'chrome',headless:true});
try {
  const page = await browser.newPage({viewport:{width:390,height:844}});
  const before=(await (await req('/api/agent/quota','GET')).json()).remaining;
  let reads=0, stream=false;
  page.on('request',r=>{if(r.url()===origin+'/api/device/status') reads++;});
  page.on('response',r=>{if(r.url()===origin+'/api/device/events' && r.headers()['content-type']?.startsWith('text/event-stream')) stream=true;});
  await board('disconnected','disconnected');
  await page.goto(origin);
  await page.getByRole('button',{name:'设备',exact:true}).click();
  await page.getByText('等待 Wokwi 连接',{exact:true}).waitFor({timeout:10000});
  if(await page.getByRole('button',{name:'启用 Mac 麦克风',exact:true}).count())
    throw Error('板端模式不应请求麦克风权限');
  for(const [state,label] of [['ready','待录音'],['recording','录音中'],['saving','正在保存']]){
    await board(state);
    await page.getByText(label,{exact:true}).last().waitFor({timeout:3000});
  }
  await req('/api/recordings/'+id+'?captured='+encodeURIComponent(new Date().toISOString()),'PUT',voice,{'Content-Type':'audio/wav'});
  await board('transcribing','stale');
  await page.getByText('Wokwi 心跳中断',{exact:true}).waitFor({timeout:3000});
  await page.getByText('已上传 · 正在转写',{exact:true}).waitFor({timeout:3000});
  await page.locator('.clip').first().getByRole('button',{name:'回放与导出',exact:true}).click();
  await page.locator('audio').evaluate(a=>a.play());
  await page.waitForFunction(()=>document.querySelector('audio')?.currentTime>.2);
  const {transcript} = await (await req('/api/audio','POST',voice,{'Content-Type':'audio/wav'})).json();
  await req('/api/recordings/'+id+'/transcript','PUT',JSON.stringify({text:transcript}),{'Content-Type':'application/json'});
  await board('summarizing','stale');
  await page.getByText('正在生成摘要',{exact:true}).waitFor({timeout:3000});
  await req('/api/agent/execute','POST',JSON.stringify({id,text:transcript}),{'Content-Type':'application/json'});
  await board('saved');
  await page.getByText('会议摘要',{exact:true}).first().waitFor({timeout:10000});
  await page.getByText('今日智能整理剩 '+(before-1)+' 次',{exact:true}).waitFor({timeout:10000});
  if(!stream || reads>2)throw Error('未持续使用状态事件推送，状态请求次数：'+reads);
  if(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth))throw Error('窄屏页面溢出');
  await board('disconnected','disconnected');
  await page.getByText('等待 Wokwi 连接',{exact:true}).waitFor({timeout:3000});
  await page.locator('audio').waitFor({timeout:3000});
  console.log('PASS：真实 SSE 推送；已连接、心跳中断、录音、上传、转写、摘要；窄屏回放，额度减一次；断开后仍可回放。');
} finally {await browser.close();}
