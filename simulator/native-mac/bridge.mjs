import {enqueueVoiceProcessing} from '../voice-processing.mjs';
import { mkdir, readFile, writeFile, rename, unlink, lstat, readdir, open } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { join, isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const ID = /^[a-f0-9-]{36}$/;
const MAX_RECORD_MS = 120_000;
const MAX_WAV = 4 * 1024 * 1024;

async function openSpool(dir, origin, deviceHeaders) {
  if(!isAbsolute(dir))throw Error('本机录音队列必须配置绝对路径');
  await mkdir(dir,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
  const info=await lstat(dir);
  if(!info.isDirectory()||info.uid!==process.getuid()||(info.mode&0o077))throw Error('本机录音队列必须为当前用户的私有目录');
  // 账号/device key 更换不得把旧音频重传到新目标；文件名只包含单向摘要。
  const prefix=createHash('sha256').update(origin+'\n'+(deviceHeaders['X-Echo-Device-Key']||'')).digest('hex').slice(0,32)+'-';
  const file=id=>join(dir,prefix+id+'.json');
  async function sync() {
    const fd=await open(dir,'r');
    try{await fd.sync();}finally{await fd.close();}
  }
  return {
    async save(entry) {
      const tmp=join(dir,'.partial-'+randomUUID());
      try {
        const fd=await open(tmp,'wx',0o600);
        try{await fd.writeFile(JSON.stringify(entry));await fd.sync();}finally{await fd.close();}
        await rename(tmp,file(entry.recording_id));await sync();
      }finally{await unlink(tmp).catch(()=>{});}
    },
    async entries(){
      const names=(await readdir(dir)).filter(n=>n.startsWith(prefix)&&n.endsWith('.json')&&ID.test(n.slice(prefix.length,-5))).sort();
      const out=[];
      for(const n of names){
        try{
          const fd=await open(join(dir,n),'r');
          try{
            if((await fd.stat()).size>MAX_WAV*2)continue;
            const entry=JSON.parse(await fd.readFile('utf8'));
            if(entry.recording_id!==n.slice(prefix.length,-5)||typeof entry.wav!=='string')continue;
            out.push(entry);
          }finally{await fd.close();}
        }catch(e){if(e.code!=='ENOENT')console.warn('有一条本机录音暂不能读取，原文件保留。');}
      }
      return out.sort((a,b)=>String(a.captured).localeCompare(String(b.captured)));
    },
    async remove(id){await unlink(file(id));await sync();},
  };
}

// 接收本机后端地址、私有工作目录与状态回调；返回按键事件及生命周期处理器。
export async function nativeBridge({ origin, work, report, fixture, summarize, deviceHeaders = {}, spoolDir, retryBaseMs=1000 }) {
  const dir=join(work,'native');
  await mkdir(dir,{mode:0o700});
  const clip=join(dir,'clip.wav');
  const spool=spoolDir?await openSpool(spoolDir,origin,deviceHeaders):null;
  const bundle=join(process.env.HOME,'Library/Application Support/EchoDesk/Echo Desk Recorder.app');
  const status=async()=>readFile(join(dir,'status'),'utf8').catch(()=> 'permission');
  // 命令先写临时文件再改名，避免 Swift 读到写了一半的 START/STOP。
  const command=async (value)=>{
    const temp=join(dir,randomUUID());
    await writeFile(temp,value,{mode:0o600}); await rename(temp,join(dir,'command'));
  };
  if(!fixture) execFileSync('open',['-n','-a',bundle,'--args',dir],{stdio:'inherit'});
  const aborter=new AbortController();
  // HTTP 请求只发往当前后端；关桥时可取消，单次请求也有超时保护。
  async function request(path,method,body,mime) {
    const r=await fetch(origin+path,{method,body,headers:{'X-Echo-Upload':'1','Content-Type':mime,...deviceHeaders},redirect:'error',
      signal:AbortSignal.any([aborter.signal,AbortSignal.timeout(240000)])});
    if(!r.ok) throw Object.assign(Error(path+': '+r.status),{status:r.status,response:r});
    return r;
  }
  let active, timer, job, uploadJob, retryTimer, closed=false, stage='mic_required';
  const retries=new Map();
  const publish=async(state,id)=>{
    stage=state;
    await report(state,id);
  };
  // 等待录音助手确认目标状态；授权、退出或错误立即返回失败。
  const wait=async (target,tries=20)=>{
    for(let i=0;i<tries&&!closed;i++){
      const s=await status();
      if(s===target)return true;
      if(['error','denied','permission','closed'].includes(s))return false;
      await sleep(40);
    }
    return false;
  };
  // 空闲时才同步权限状态，不覆盖正在录音或处理中的状态。
  const ready=async()=>{
    if(closed||active||job||uploadJob) return;
    const current=fixture?'ready':await status();
    if(['ready','saved'].includes(current)){
      if(stage==='mic_required'||stage==='disconnected') await publish('ready');
    } else if(stage!=='mic_required') await publish('mic_required');
  };
  function retry(entry,error){
    const temporary=error.name==='TimeoutError'||error instanceof TypeError||[408,425,502,503,504].includes(error.status)||
      (Number.isInteger(error.status)&&error.status>=500);
    const previous=retries.get(entry.recording_id)?.attempts||0;
    const attempts=temporary?previous+1:4;
    retries.set(entry.recording_id,{attempts,at:Date.now()+retryBaseMs*2**Math.min(previous,2)});
  }
  async function deliver(entry,wav) {
    const meta={recording_id:entry.recording_id,captured:entry.captured};
    try {
      const row='/api/recordings/'+entry.recording_id;
      await publish('saving',meta);
      await request(row+'?captured='+encodeURIComponent(entry.captured),'PUT',wav,'audio/wav');
      if(entry.summarize&&!entry.transcript&&await enqueueVoiceProcessing(request,row)){
        if(spool)await spool.remove(entry.recording_id);
        retries.delete(entry.recording_id);
        if(!active)await publish('ready').catch(()=>{});
        return; // The accepted server job owns further processing and retries.
      }
      await publish('transcribing',meta);
      if(!entry.transcript){
        const {transcript}=await (await request('/api/audio','POST',wav,'audio/wav')).json();
        if(!transcript?.trim())throw Error('没有识别出可整理的文字，原音已保留');
        entry.transcript=transcript;
        if(spool)await spool.save(entry);
      }
      await request(row+'/transcript','PUT',JSON.stringify({text:entry.transcript}),'application/json');
      let result='saved';
      if(entry.summarize){
        await publish('summarizing',meta);
        try{await request('/api/agent/execute','POST',JSON.stringify({id:entry.recording_id,text:entry.transcript}),'application/json');}
        catch(e){if(e.status!==429)throw e;result='quota_exhausted';}
      }
      await publish(result,meta);
      if(spool)await spool.remove(entry.recording_id);
      retries.delete(entry.recording_id);
      console.log('Mac 原生录音已同步',entry.recording_id);
    }catch(e){
      if(!closed){
        retry(entry,e);
        console.error(e.message);
        await publish(e.status===429?'quota_exhausted':'error',meta).catch(()=>{});
      }
    }
  }
  // 停止后先耐久落盘，再尝试联系服务端。恢复时同一编号、时间、转写和授权不变。
  const stop=()=>{
    if(!active||job||closed) return;
    clearTimeout(timer);
    const meta=active;
    active=null;
    job=(async()=>{
      try {
        if(!fixture)await command('STOP');
        if(!fixture&&!await wait('saved',45)) throw Error('Mac 未完成录音保存');
        const wav=await readFile(fixture||clip);
        if(wav.length<3200 || wav.length>MAX_WAV || wav.toString('ascii',0,4)!=='RIFF' || wav.toString('ascii',8,12)!=='WAVE')
          throw Error('录音为空或太短，请按住设备片刻后再松手');
        const entry={...meta,summarize:!!summarize};
        if(spool){
          entry.wav=wav.toString('base64');
          await spool.save(entry);
          if(!fixture)await unlink(clip);
          await publish('saving',meta).catch(()=>{});
        }else{
          await deliver(entry,wav);
          if(!fixture&&!retries.has(entry.recording_id))await unlink(clip);
        }
      }catch(e){
        if(!closed){console.error(e.message);await publish('error',meta).catch(()=>{});}
      }finally{job=null;if(spool&&!closed)void resume();}
    })();
    return job;
  };
  const resume=async()=>{
    if(!spool||closed||active||job)return;
    if(uploadJob)return uploadJob;
    uploadJob=(async()=>{
      for(const entry of await spool.entries()){
        const state=retries.get(entry.recording_id);
        if(closed||active)break;
        if(state&&(state.at>Date.now()||state.attempts>=4))continue;
        const wav=Buffer.from(entry.wav,'base64');
        if(wav.length>=3200&&wav.length<=MAX_WAV&&wav.toString('ascii',0,4)==='RIFF'&&wav.toString('ascii',8,12)==='WAVE')
          await deliver(entry,wav);
        break; // 每轮至多一条，不长时间独占录音入口。
      }
    })().catch(()=>console.warn('本机录音队列暂不可用，已保留原文件。')).finally(()=>{uploadJob=null;});
    return uploadJob;
  };
  if(spool){retryTimer=setInterval(()=>void resume(),retryBaseMs);retryTimer.unref();}
  return {
    ready, resume,
    // 输入是板端的 START/STOP 行；真音从 Mac 收，不是从这条串口消息取得。
    async event(line){
      if(closed)return;
      if(line==='ECHO/1 STOP')return stop();
      if(line!=='ECHO/1 START'||active||job)return;
      const current=fixture?'ready':await status();
      if(!['ready','saved'].includes(current)){
        await publish('mic_required');
        console.log('请在 Mac 录音助手中点击「启用麦克风」并挂起窗口');
        return;
      }
      const captured=new Date().toISOString();
      if(!fixture)await command('START');
      if(!fixture&&!await wait('recording')){
        await command('CANCEL'); await publish('error'); return;
      }
      active={recording_id:randomUUID(),captured};
      await publish('recording');
      timer=setTimeout(()=>void stop(),MAX_RECORD_MS);
    },
    // 断线取消尚未结束的录音；已经开始同步的任务可以继续。
    async disconnect(){
      clearTimeout(timer);
      if(active){
        active=null;
        if(!fixture)await command('CANCEL');
      }
      if(!job)stage='disconnected';
    },
    // 终止时停止计时、取消在途请求，并要求本机助手退出。
    async close(){
      closed=true;
      clearTimeout(timer);
      clearInterval(retryTimer);
      aborter.abort();
      await job?.catch(()=>{});
      await uploadJob?.catch(()=>{});
      if(!fixture)await command('QUIT');
    },
  };
}
