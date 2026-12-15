import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,writeFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {nativeBridge} from './bridge.mjs';

test('Mac sender keeps one durable ID, resumes after restart, and preserves zero-quota audio',async()=>{
  const base=await mkdtemp(join(tmpdir(),'echo-native-retry-'));
  const spool=join(base,'spool'), fixture=join(base,'fixture.wav');
  const bytes=Buffer.alloc(3400);bytes.write('RIFF');bytes.write('WAVE',8);
  await writeFile(fixture,bytes);
  const states=[], calls=[];
  let fail=true, quota=false;
  const server=createServer(async(req,res)=>{
    const parts=[];for await(const part of req)parts.push(part);
    calls.push({url:req.url,body:Buffer.concat(parts)});
    if(req.url.endsWith('/processing'))return res.writeHead(404,{'Content-Type':'application/json'}).end(JSON.stringify({detail:'Not Found'}));
    if(req.url==='/api/audio')return res.end(JSON.stringify({transcript:'合成测试文本'}));
    if(req.url==='/api/agent/execute'&&fail)return res.writeHead(503).end();
    if(req.url==='/api/agent/execute'&&quota)return res.writeHead(429).end();
    res.end('{}');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const create=async(name,key,summarize=true)=>{
    const work=join(base,name);await mkdir(work);
    return nativeBridge({origin:'http://127.0.0.1:'+server.address().port,work,fixture,spoolDir:spool,
      summarize,retryBaseMs:60_000,deviceHeaders:{'X-Echo-Device-Key':key},report:async(state,meta)=>states.push({state,meta})});
  };
  let bridge;
  try{
    bridge=await create('before','fixture-A');
    await bridge.event('ECHO/1 START');await bridge.event('ECHO/1 STOP');await bridge.resume();
    assert.equal((await readdir(spool)).length,1);
    const id=states.at(-1).meta.recording_id;
    assert.equal(states.at(-1).state,'error');
    await bridge.close();
    bridge=await create('other-account','fixture-B');
    await bridge.resume();assert.equal(calls.length,5);await bridge.close();
    fail=false;quota=true;
    bridge=await create('after','fixture-A',false);
    await bridge.resume();
    assert.equal(states.at(-1).state,'quota_exhausted');
    assert.equal(states.at(-1).meta.recording_id,id);
    assert.equal((await readdir(spool)).length,0);
    assert.equal(calls.filter(x=>x.url==='/api/audio').length,1,'persisted transcript reused');
    const wav=calls.filter(x=>x.url.startsWith('/api/recordings/'+id+'?'));
    assert.equal(wav.length,2);assert(wav.every(x=>x.body.equals(bytes)));
    const ai=calls.filter(x=>x.url==='/api/agent/execute');
    assert.equal(ai.length,2);assert(ai.every(x=>JSON.parse(x.body.toString()).id===id));
  }finally{
    await bridge?.close();await new Promise(r=>server.close(r));await rm(base,{recursive:true});
  }
});

test('Mac optionally hands off to worker, but local-only recording keeps ASR without model', async()=>{
  const base=await mkdtemp(join(tmpdir(),'echo-native-worker-'));
  const wav=Buffer.alloc(3400);wav.write('RIFF');wav.write('WAVE',8);
  const fixture=join(base,'demo.wav');await writeFile(fixture,wav);
  const paths=[];
  const server=createServer(async(req,res)=>{
    for await(const _ of req){}
    paths.push(req.url);
    if(req.url.endsWith('/processing'))return res.writeHead(202).end();
    if(req.url==='/api/audio')return res.end(JSON.stringify({transcript:'合成文字'}));
    res.end('{}');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try{
    for(const summarize of [true,false]){
      paths.length=0;
      const work=join(base,String(summarize));await mkdir(work);
      const bridge=await nativeBridge({origin:'http://127.0.0.1:'+server.address().port,work,fixture,summarize,report:async()=>{}});
      try{
        await bridge.event('ECHO/1 START');await bridge.event('ECHO/1 STOP');
        assert.match(paths[0],/^\/api\/recordings\/[\da-f-]+\?captured=/);
        if(summarize){assert.equal(paths.length,2);assert.equal(paths[1],paths[0].split('?')[0]+'/processing');}
        else{assert.equal(paths.length,3);assert.equal(paths[1],'/api/audio');assert.equal(paths[2],paths[0].split('?')[0]+'/transcript');}
      }finally{await bridge.close();}
    }
  }finally{await new Promise(r=>server.close(r));await rm(base,{recursive:true});}
});
