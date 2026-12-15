// The server owns every processing stage after durable acknowledgment. Do not
// fall back after a timeout, or the direct ASR request may race the worker.
export async function enqueueVoiceProcessing(request,row) {
  let response;
  try{
    response=await request(row+'/processing','POST','{}','application/json');
  }catch(error){
    const res=error.response;
    if(res?.status!==404||!/^application\/json(?:\s*;|$)/i.test(res.headers.get('content-type')||''))throw error;
    const json=await res.json().catch(()=>null);
    if(json?.detail==='Not Found'&&Object.keys(json).length===1)return false;
    throw error;
  }
  if(response.status!==202)throw Error('录音处理任务未确认接收');
  return true;
}
