import assert from "node:assert/strict";
import { createRecorderLimit, maxVoiceMs } from "../VoiceLimit.mjs";

let now=0, pending=null, hits=0;
const timer=createRecorderLimit(()=>hits++,{
  now:()=>now, schedule:(f,ms)=>{pending={f,ms};return 0;}, cancel:()=>pending=null,
});
assert.equal(maxVoiceMs,120_000);
timer.resume();
assert.equal(pending.ms,120_000);
now=50_000;
timer.pause();
assert.equal(pending,null);
now=180_000;
timer.check();
assert.equal(hits,0,"paused time cannot consume the clip budget");
timer.resume();
assert.equal(pending.ms,70_000);
now=249_999;
pending.f();
assert.equal(hits,0);
assert.equal(pending.ms,1);
now=250_000;
const callback=pending.f;
callback();
callback();
timer.check();
timer.pause();
timer.resume();
assert.equal(hits,1,"only one end-of-clip signal");
assert.equal(pending,null);

const manual=createRecorderLimit(()=>hits++,{
  now:()=>now, schedule:f=>{pending={f};return 1;},cancel:()=>pending=null,
});
manual.resume();
const stale=pending.f;
manual.dispose();
now+=300_000;
stale();
assert.equal(hits,1,"manual stop or unmount invalidates an old timer");
console.log("PASS 2-minute recording deadline, pause/resume, and stop/disposal races");
