// 只在显式授权的合成数据验收中调用真实转写和整理服务，不接触试用数据库。
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {startBoardAppRelay} from './board-app-relay.mjs';
import {boardAudio} from './board-audio.mjs';

if(process.env.ECHO_TEST_CLOUD!=='1') throw Error('验收会用合成语音调用付费服务；请显式设置 ECHO_TEST_CLOUD=1');
const root=fileURLToPath(new URL('../',import.meta.url)), work=await mkdtemp(join(tmpdir(),'echo-cloud-relay-'));
const adminKey='fixture-'+randomUUID(), pairKey=randomUUID().replaceAll('-',''), id=randomUUID();
const captured=new Date().toISOString(), name='演示账户';
const queued=process.env.ECHO_TEST_QUEUED==='1';
let service, done, relay, worker, workerDone;
try{
  const original=join(work,'sample.aiff'), wavPath=join(work,'sample.wav');
  execFileSync('/usr/bin/say',['-v','Tingting','-o',original,'周五下午确认足贴库存。请帮我创建待办：联系供应商。']);
  execFileSync('ffmpeg',['-nostdin','-v','error','-i',original,'-ac','1','-ar','8000','-c:a','pcm_s16le',wavPath]);
  const expected=await readFile(wavPath);
  const socket=createServer().listen(0,'127.0.0.1');
  await once(socket,'listening');
  const port=socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  const origin='http://127.0.0.1:'+port;
  const env={...process.env,ECHO_ASR:'cloud',ECHO_DATA:join(work,'database'),
             ECHO_PILOT:'1',ECHO_PILOT_LOCAL_HTTP:'1',ECHO_ADMIN_TOKEN:adminKey};
  const python=join(root,'.venv/bin/python');
  service=spawn(python,['-m','uvicorn','app:app','--host','127.0.0.1','--port',String(port),'--no-access-log'],
    {cwd:root,env,stdio:'ignore'});
  done=once(service,'exit');
  for(let i=0;i<80;i++){
    if ((await fetch(origin+'/api/pilot/me',{signal:AbortSignal.timeout(500)}).catch(()=>null))?.status===401) break;
    await wait(125);
  }
  const invite=await fetch(origin+'/api/admin/pilot-invite',{method:'POST',headers:{Origin:origin,Authorization:'Bearer '+adminKey,'Content-Type':'application/json'},body:JSON.stringify({label:name})});
  assert.equal(invite.status,200,'create isolated invite');
  const redeem=await fetch(origin+'/api/pilot/redeem',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({display_name:name,code:(await invite.json()).code})});
  assert(redeem.ok,'redeem isolated invite');
  const sessionCookie=redeem.headers.get('set-cookie').split(';')[0];
  async function api(path,method='GET',body,media='application/json'){
    const response=await fetch(origin+path,{method,body:media==='application/json'&&body?JSON.stringify(body):body,
      headers:{Origin:origin,Cookie:sessionCookie,'X-Echo-Upload':'1','Content-Type':media},
      signal:AbortSignal.timeout(150000)});
    assert(response.ok,`${path}: ${response.status}`);
    return response;
  }
  const dir=join(work,'relay');
  relay=await startBoardAppRelay({dir,token:pairKey});
  const acked=[];
  const uart=boardAudio({acceptClip:relay.accept,report:async()=>{},ack:ack=>acked.push(ack)});
  await uart('ECHO/1 AUDIO BEGIN '+id);
  for(let start=0;start<expected.length;start+=768) await uart('ECHO/1 PCM '+expected.subarray(start,start+768).toString('base64'));
  await uart('ECHO/1 AUDIO END '+id);
  assert.deepEqual(acked,[id]);
  await relay.close();
  relay=await startBoardAppRelay({dir,token:pairKey});
  const local='http://127.0.0.1:'+relay.port+'/device/v1/recordings';
  const relayHeaders={Authorization:'Bearer '+pairKey};
  assert.deepEqual((await fetch(local,{headers:relayHeaders}).then(r=>r.json())).map(x=>x.id),[id]);
  const bytes=Buffer.from(await fetch(local+'/'+id,{headers:relayHeaders}).then(r=>r.arrayBuffer()));
  assert(bytes.equals(expected));
  const cached=join(work,id+'.wav');
  await writeFile(cached,bytes,{mode:0o600,flush:true});
  assert.equal((await fetch(local+'/'+id+'/ack',{method:'POST',headers:relayHeaders})).status,204);
  const path='/api/recordings/'+id;
  await api(path+'?source=simulator_relay&captured='+encodeURIComponent(captured),'PUT',await readFile(cached),'audio/wav');
  if(queued){
    // 入队时不启动 Worker：用实际 API 验证任务持久化及录音可播放。
    const jobPath=path+'/processing';
    const sent=await api(jobPath,'POST',{});
    assert.equal(sent.status,202);
    for(const job of [await sent.json(),await (await api(jobPath,'POST',{})).json()]){
      assert.equal(job.status,'queued');
      assert.equal(job.remaining,10);
    }
    assert.equal((await (await api(jobPath)).json()).status,'queued');
    assert(Buffer.from(await (await api(path+'/audio')).arrayBuffer()).equals(expected));
    worker=spawn(python,['-m','audio_worker'],{cwd:root,env,stdio:'ignore'});
    workerDone=once(worker,'exit');
    let job;
    for(let i=0;i<180;i++){
      job=await (await api(jobPath)).json();
      if(job.status==='done'||job.status==='failed') break;
      assert(worker.exitCode===null,'worker exited before completing job');
      await wait(750);
    }
    assert.equal(job.status,'done',JSON.stringify(job));
    assert.equal(job.remaining,9);
    const replay=await (await api(jobPath,'POST',{})).json();
    assert.equal(replay.status,'done');
    assert.equal(replay.remaining,9);
  }else{
    const text=(await (await api('/api/audio','POST',await readFile(cached),'audio/wav')).json()).transcript;
    assert(text.includes('供应商'),'cloud ASR expected one known concept');
    await api(path+'/transcript','PUT',{text});
    const payload={id,text};
    const result=await (await api('/api/agent/execute','POST',payload)).json();
    const replay=await (await api('/api/agent/execute','POST',payload)).json();
    assert.equal(result.remaining,9);assert.equal(replay.remaining,9);
  }
  const rows=await (await api('/api/voice-notes')).json();
  assert.equal(rows.length,1);
  const row=rows[0];
  assert.equal(row.id,id);assert.equal(row.source,'simulator_relay');assert.equal(row.stage,'saved');
  assert(row.transcript?.includes('供应商'),'cloud ASR expected one known concept');
  assert(row.summary?.length && row.todos?.length);
  assert(Buffer.from(await (await api(path+'/audio')).arrayBuffer()).equals(expected));
  console.log('PASS: 合成 UART → 中继重启 → 本机缓存与确认 → '+(queued?'持久队列与独立 Worker → ':'')+'真实云转写 → Agent 摘要/待办 → 跨端原音与结果 → 只扣一次');
}finally{
  await relay?.close();
  if(worker){worker.kill('SIGTERM');await Promise.race([workerDone,wait(6000)]);if(worker.exitCode===null&&worker.signalCode===null){worker.kill('SIGKILL');await workerDone;}}
  if(service){service.kill('SIGTERM');await Promise.race([done,wait(6000)]);if(service.exitCode===null&&service.signalCode===null){service.kill('SIGKILL');await done;}}
  await rm(work,{recursive:true,force:true});
}
