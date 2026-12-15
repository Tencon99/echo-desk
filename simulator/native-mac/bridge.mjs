import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// 接收本机后端地址、私有工作目录与状态回调；返回按键事件及生命周期处理器。
export async function nativeBridge({ origin, work, report, fixture, summarize, deviceHeaders = {} }) {
  const dir=join(work,'native');
  await mkdir(dir,{mode:0o700});
  const clip=join(dir,'clip.wav');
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
    if(!r.ok) throw Object.assign(Error(path+': '+r.status),{status:r.status});
    return r;
  }
  let active, timer, job, closed=false, stage='mic_required';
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
    if(closed||active||job) return;
    const current=fixture?'ready':await status();
    if(['ready','saved'].includes(current)){
      if(stage==='mic_required'||stage==='disconnected') await publish('ready');
    } else if(stage!=='mic_required') await publish('mic_required');
  };
  // 接到松手或超时时只建立一个处理任务；同一录音 ID 贯穿原音、转写和整理。
  const stop=()=>{
    if(!active||job||closed) return;
    clearTimeout(timer);
    const meta=active;
    active=null;
    job=(async()=>{
      try {
        if(!fixture)await command('STOP');
        await publish('saving',meta);
        if(!fixture&&!await wait('saved',45)) throw Error('Mac 未完成录音保存');
        const wav=await readFile(fixture||clip);
        if(wav.length<3200 || wav.toString('ascii',0,4)!=='RIFF' || wav.toString('ascii',8,12)!=='WAVE')
          throw Error('录音为空或太短，请按住设备片刻后再松手');
        const row='/api/recordings/'+meta.recording_id;
        await request(row+'?captured='+encodeURIComponent(meta.captured),'PUT',wav,'audio/wav');
        // 服务端接受原音后才移除原生助手的临时副本。
        if(!fixture)await unlink(clip);
        await publish('transcribing',meta);
        const {transcript}=await (await request('/api/audio','POST',wav,'audio/wav')).json();
        if(!transcript?.trim())throw Error('没有识别出可整理的文字，原音已保留');
        await request(row+'/transcript','PUT',JSON.stringify({text:transcript}),'application/json');
        if(summarize){
          await publish('summarizing',meta);
          await request('/api/agent/execute','POST',JSON.stringify({id:meta.recording_id,text:transcript}),'application/json');
        }
        await publish('saved',meta);
        console.log('Mac 原生录音已同步',meta.recording_id);
      } catch(e) {
        if(!closed) {
          console.error(e.message);
          await publish(e.status===429?'quota_exhausted':'error',meta).catch(()=>{});
        }
      } finally {job=null;}
    })();
    return job;
  };
  return {
    ready,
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
      timer=setTimeout(()=>void stop(),26000);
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
      aborter.abort();
      if(!fixture)await command('QUIT');
    },
  };
}
