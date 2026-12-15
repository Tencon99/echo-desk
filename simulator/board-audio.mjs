import { randomUUID } from 'node:crypto';
// 创建一条串口消息处理函数；输入单行协议，向后端上传音频并报告处理阶段。
export function boardAudio({origin,report,summarize=true}) {
  let captured, chunks, id, len=0;
  const status = (stage) => report(stage, id && captured ? {recording_id:id, captured} : null);
  // 保存临时录音、转写和整理都走本机 HTTP；超时或错误交给同一条便签显示。
  const req=async(path,method,body,mime)=>{
    const r=await fetch(origin+path,{method,body,headers:{'X-Echo-Upload':'1','Content-Type':mime},signal:AbortSignal.timeout(240000)});
    if(!r.ok)throw Error(path+': '+r.status);return r;
  };
  return async line=>{
    // 一次长按录音只分配一个 ID，后续上传、转写和整理都更新这条便签。
    if(line==='ECHO/1 START'){id=randomUUID();captured=new Date().toISOString();await report('recording');}
    if(line==='ECHO/1 STOP' && id)await status('saving');
    // 模拟板通过串口分片发送 Base64；桥接只重组字节，不调用 Mac 麦克风。
    if(line==='ECHO/1 AUDIO BEGIN'){chunks=[];len=0;}
    if(chunks&&line.startsWith('ECHO/1 PCM ')){
      const part=Buffer.from(line.slice(11),'base64');len+=part.length;
      if(len>2*1024*1024){chunks=null;await status('error');return;}
      chunks.push(part);
    }
    if(line==='ECHO/1 AUDIO END'&&chunks){
      const wav=Buffer.concat(chunks);chunks=null;
      try {
        if(!id||!captured||wav.length<44||wav.toString('ascii',0,4)!=='RIFF'||wav.toString('ascii',8,12)!=='WAVE')throw Error('板端未返回有效音频');
        // 原音先通过 HTTP 保存；之后即使转写失败或额度不足，仍有原音可回放。
        const row='/api/recordings/'+id;
        await req(row+'?captured='+encodeURIComponent(captured),'PUT',wav,'audio/wav');
        if(summarize){
          await status('transcribing');
          const {transcript}=await (await req('/api/audio','POST',wav,'audio/wav')).json();
          await req(row+'/transcript','PUT',JSON.stringify({text:transcript}),'application/json');
          const quota = await (await req('/api/agent/quota','GET',undefined,'application/json')).json();
          if (quota.remaining === 0) {
            console.log('板端音频和转写已保存；今日摘要额度已用完',wav.length);
            await status('quota_exhausted');
            return;
          }
          await status('summarizing');
          await req('/api/agent/execute','POST',JSON.stringify({id,text:transcript}),'application/json');
        }
        console.log('板端通过串口传入音频，已同步并回读',wav.length);
        await status('saved');
      }catch(e){console.error(e.message);await status('error');}
    }
  };
}
