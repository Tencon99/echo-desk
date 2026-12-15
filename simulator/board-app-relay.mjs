import {createServer} from 'node:http';
import {createHash,randomUUID,timingSafeEqual} from 'node:crypto';
import {mkdir,lstat,readdir,readFile,open,link,unlink} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';

const idPattern='[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const filePattern=new RegExp('^('+idPattern+')\\.clip$');
const itemPattern=new RegExp('^/device/v1/recordings/('+idPattern+')(/ack)?$');
const MAX=2*1024*1024;
const MAX_PENDING=32;

export async function startBoardAppRelay({dir,token,port=0}) {
  if(!isAbsolute(dir)||!/^[a-zA-Z0-9_-]{32,150}$/.test(token)||!Number.isInteger(port)||port<0||port>65535)
    throw Error('板端中继设置不正确');
  const auth=Buffer.from('Bearer '+token);
  await mkdir(dir,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
  const info=await lstat(dir);
  if(!info.isDirectory()||(info.mode&0o077)||info.uid!==process.getuid())throw Error('录音中继目录必须为本用户私有目录');
  const target=id=>join(dir,id+'.clip');
  const acked=id=>join(dir,id+'.ack');
  const digest=wav=>createHash('sha256').update(wav).digest('hex');
  const missing=e=>{if(e.code!=='ENOENT')throw e;};
  const accepted=id=>readFile(acked(id),'ascii').catch(missing);
  async function syncDir(){
    const folder=await open(dir,'r');
    try{await folder.sync();}finally{await folder.close();}
  }
  async function read(id) {
    const clip=await readFile(target(id));
    const split=clip.indexOf(10);
    if(split!==24||clip.length>MAX+25)throw Error('中继录音格式错误');
    return {id,captured:clip.toString('ascii',0,split),wav:clip.subarray(split+1)};
  }
  const entries=async()=>{
    const files=await readdir(dir), names=new Set(files);
    return files.flatMap(name=>{
      const id=filePattern.exec(name)?.[1];
      return id&&!names.has(id+'.ack')?[id]:[];
    });
  };
  async function accept({id,captured,wav}) {
    if(!filePattern.test(id+'.clip')||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(captured)||
       !Buffer.isBuffer(wav)||wav.length<44||wav.length>MAX)throw Error('中继录音参数错误');
    const done=await accepted(id);
    if(done){if(done!==digest(wav))throw Error('同一编号已有其他录音');return;}
    const previous=await read(id).catch(missing);
    if(previous){if(!previous.wav.equals(wav))throw Error('同一编号已有其他录音');return;}
    if((await entries()).length>=MAX_PENDING)throw Error('中继空间已满，录音仍保留在板端');
    const temp=join(dir,'.partial-'+randomUUID());
    try{
      const fd=await open(temp,'wx',0o600);
      try{await fd.writeFile(Buffer.concat([Buffer.from(captured+'\n'),wav]));await fd.sync();}finally{await fd.close();}
      // 原子发布，不覆盖同 UUID 的已有录音。适用于宿主桥进程重启。
      try{await link(temp,target(id));}
      catch(e){if(e.code!=='EEXIST'||!(await read(id)).wav.equals(wav))throw e;}
      await syncDir();
    }finally{await unlink(temp).catch(()=>{});}
  }
  const server=createServer(async(req,res)=>{
    const reply=(code,data)=>{res.writeHead(code,{'Cache-Control':'no-store','Content-Type':'application/json'});res.end(data===undefined?undefined:JSON.stringify(data));};
    try{
      const got=Buffer.from(req.headers.authorization||'');
      if(req.headers.host!=='127.0.0.1:'+server.address().port||got.length!==auth.length||!timingSafeEqual(got,auth))
        return reply(401,{detail:'未连接录音设备'});
      if(req.method==='GET'&&req.url==='/device/v1/recordings'){
        const items=await Promise.all((await entries()).map(id=>read(id).catch(e=>{if(e.code!=='ENOENT')throw e;})));
        return reply(200,items.filter(Boolean).sort((a,b)=>a.captured.localeCompare(b.captured))
          .map(({id,captured,wav})=>({id,captured,bytes:wav.length})));
      }
      const item=itemPattern.exec(req.url);
      if(!item)return reply(404);
      if(req.method==='GET'&&!item[2]){
        if(await accepted(item[1]))return reply(404);
        const {wav}=await read(item[1]);
        res.writeHead(200,{'Cache-Control':'no-store','Content-Type':'audio/wav','Content-Length':wav.length});res.end(wav);return;
      }
      if(req.method==='POST'&&item[2]){
        const id=item[1], clip=await read(id).catch(missing);
        if(clip&&!await accepted(id)){
          const temp=join(dir,'.partial-'+randomUUID());
          try{
            const f=await open(temp,'wx',0o600);
            try{await f.writeFile(digest(clip.wav));await f.sync();}finally{await f.close();}
            await link(temp,acked(id)).catch(e=>{if(e.code!=='EEXIST')throw e;});
            await syncDir();
          }finally{await unlink(temp).catch(()=>{});}
        }
        await unlink(target(id)).catch(missing);await syncDir();
        return reply(204);
      }
      return reply(405);
    }catch(error){return reply(error.code==='ENOENT'?404:500);}
  });
  server.maxConnections=10;
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(port,'127.0.0.1',()=>{server.off('error',reject);resolve();});
  });
  return {port:server.address().port,accept,close:()=>new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()))};
}
