import {enqueueVoiceProcessing} from './voice-processing.mjs';
import {randomUUID} from 'node:crypto';
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const frame = new RegExp('^ECHO/1 AUDIO (BEGIN|END)(?: ('+uuid+'))?$');
// ACK is allowed only after the chosen upload/processing contract has succeeded.
export function boardAudio({origin,report,summarize=true,ack=()=>{},deviceHeaders={}, defer=false,acceptClip}) {
  let current, legacy, holding=false, chain=Promise.resolve();
  const processing=new Set();
  const req=async(path,method,body,mime)=>{
    const r=await fetch(origin+path,{method,body,headers:{'X-Echo-Upload':'1','Content-Type':mime,...deviceHeaders},signal:AbortSignal.timeout(240000)});
    if(!r.ok)throw Object.assign(Error(path+': '+r.status),{status:r.status,response:r});return r;
  };
  async function upload({id,captured,chunks,persistent}) {
    const status=state=>report(state,{recording_id:id,captured});
    try {
      const wav=Buffer.concat(chunks);
      if(wav.length<44||wav.toString('ascii',0,4)!=='RIFF'||wav.toString('ascii',8,12)!=='WAVE')throw Error('板端未返回有效音频');
      if(acceptClip){
        if(!persistent)throw Error('App 中继需要支持持久录音 ID 的板端固件');
        await acceptClip({id,captured,wav});
        ack(id);
        return;
      }
      const row='/api/recordings/'+id;
      await status('saving');
      await req(row+'?captured='+encodeURIComponent(captured),'PUT',wav,'audio/wav');
      let end='saved';
      if(summarize){
        if(await enqueueVoiceProcessing(req,row)){
          if(persistent)ack(id);
          if(!holding)await report('ready').catch(()=>{});
          return; // Worker status is exposed by the server; bytes are durable.
        }
        await status('transcribing');
        const {transcript}=await (await req('/api/audio','POST',wav,'audio/wav')).json();
        await req(row+'/transcript','PUT',JSON.stringify({text:transcript}),'application/json');
        const quota=await (await req('/api/agent/quota','GET',undefined,'application/json')).json();
        if(quota.remaining===0)end='quota_exhausted';
        else{
          await status('summarizing');
          try {await req('/api/agent/execute','POST',JSON.stringify({id,text:transcript}),'application/json');}
          catch(error){if(error.status===429)end='quota_exhausted';else throw error;}
        }
      }
      if(persistent)ack(id);
      await status(end);
    }catch(error){console.error(error.message);await status('error').catch(()=>{});}
  }
  const capture = async line=>{
    if(line==='ECHO/1 STORAGE ERROR'){await report('error');return;}
    if(line==='ECHO/1 START'){holding=true;legacy={id:randomUUID(),captured:new Date().toISOString()};await report('recording');}
    if(line==='ECHO/1 STOP'){holding=false;await report('saving');}
    const marker=frame.exec(line);
    if(marker?.[1]==='BEGIN'){
      const id=marker[2]||legacy?.id;
      current=id&&!processing.has(id)?{id,persistent:!!marker[2],captured:legacy?.captured||new Date().toISOString(),chunks:[],len:0}:null;
    } else if(current&&line.startsWith('ECHO/1 PCM ')){
      const part=Buffer.from(line.slice(11),'base64');current.len+=part.length;
      if(current.len>2*1024*1024){current=null;return;}
      current.chunks.push(part);
    } else if(marker?.[1]==='END'&&current){
      const clip=current;current=null;
      if((marker[2]??null)!==(clip.persistent?clip.id:null))return;
      processing.add(clip.id);
      chain=chain.then(()=>upload(clip)).finally(()=>processing.delete(clip.id));
      if(!defer)await chain;
    }
  };
  capture.drain=()=>chain;
  return capture;
}
