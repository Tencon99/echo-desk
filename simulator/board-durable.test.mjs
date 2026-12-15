import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {boardAudio} from './board-audio.mjs';

test('board retry after failed HTTP then bridge restart ACKs the same ID once stored', async () => {
  const paths=[], acks=[], states=[];
  let failed=false;
  const server=createServer(async(req,res)=>{
    for await(const _ of req) {}
    paths.push(req.url);
    if(!failed){failed=true;res.writeHead(503).end();return;}
    res.end('{}');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const id='bca01c08-7211-4dd6-81e0-033ad27cd17b';
  const wav=Buffer.alloc(48);wav.write('RIFF');wav.write('WAVE',8);
  const replay=async()=>{
    const capture=boardAudio({origin:'http://127.0.0.1:'+server.address().port,summarize:false,
      report:async state=>states.push(state),ack:value=>acks.push(value)});
    for(const line of ['ECHO/1 AUDIO BEGIN '+id,'ECHO/1 PCM '+wav.toString('base64'),'ECHO/1 AUDIO END '+id])await capture(line);
  };
  try{
    await replay();
    assert.deepEqual(acks,[]);
    await replay();
    assert.deepEqual(acks,[id]);
    assert.deepEqual(states,['saving','error','saving','saved']);
    assert.equal(paths.length,2);
    assert(paths.every(path=>path.startsWith('/api/recordings/'+id+'?')));
  }finally{server.close();}
});

test('paired loopback relay persists across restart, retries transfer and deletes after ACK', async () => {
  const {startBoardAppRelay}=await import('./board-app-relay.mjs');
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'echo-board-relay-'));
  const token='abcdefghij_abcdefghijklmnopqrstuvwxyz';
  const id='bca01c08-7211-4dd6-81e0-033ad27cd171';
  const wav=Buffer.alloc(48);wav.write('RIFF');wav.write('WAVE',8);
  let relay=await startBoardAppRelay({dir,token});
  const req=(path='',method='GET',auth=true)=>fetch('http://127.0.0.1:'+relay.port+'/device/v1/recordings'+path,
    {method,headers:auth?{Authorization:'Bearer '+token}:{}});
  const send=async()=> {
    const acks=[];
    const receive=boardAudio({report:async()=>{},acceptClip:relay.accept,ack:value=>acks.push(value)});
    for(const line of ['ECHO/1 AUDIO BEGIN '+id,'ECHO/1 PCM '+wav.toString('base64'),'ECHO/1 AUDIO END '+id])await receive(line);
    assert.deepEqual(acks,[id]);
  };
  try{
    assert.equal((await req('', 'GET',false)).status,401);
    await send();
    await relay.close();
    relay=await startBoardAppRelay({dir,token});
    const list=await (await req()).json();
    assert.equal(list.length,1);assert.equal(list[0].id,id);assert.equal(list[0].bytes,wav.length);
    assert.equal((await req('/'+id,'GET',false)).status,401);
    assert.equal((await req('/'+id+'/ack','POST',false)).status,401);
    for(let i=0;i<2;i++)assert.deepEqual(Buffer.from(await (await req('/'+id)).arrayBuffer()),wav);
    assert.equal((await req('/'+id+'/ack','POST')).status,204);
    assert.equal((await req('/'+id+'/ack','POST')).status,204);
    await send(); // Board ACK may have been lost; keep an idempotent tombstone.
    assert.deepEqual(await (await req()).json(),[]);
  }finally{await relay.close();await rm(dir,{recursive:true});}
});
