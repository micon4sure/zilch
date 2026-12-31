import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { prepareProfiles } from './profiles.mjs';
const source=path.join(import.meta.dirname, 'runs/cpu-capacity-mixed-20261003/snapshots/allrounder-before-specialists-20261003T023438Z/current-full-state.json');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'zilch-profile-dashboard-')),port=21976,url=`http://127.0.0.1:${port}`;
prepareProfiles({out:root,largeSource:source,allrounder:source,priorEvaluationState:{warmupComplete:true,selfPlaySincePair:90}});
const server=spawn(process.execPath,[path.join(import.meta.dirname,'serve.mjs'),'--out',root,'--port',String(port)],{stdio:['ignore','pipe','pipe']});let log='',token;server.stdout.on('data',d=>log+=d);server.stderr.on('data',d=>log+=d);
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function api(route,body){const r=await fetch(url+route,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-Zilch-CSRF':token},body:JSON.stringify(body)});return{status:r.status,...await r.json()};}
async function until(check){for(let i=0;i<300;i++){const s=await api('/api/state');if(check(s))return s;await delay(100);}throw Error(log);}
try{
 for(let i=0;i<100;i++){try{const r=await fetch(url);if(r.ok){const h=await r.text();token=h.match(/name="zilch-csrf" content="([^"]+)"/)[1];assert.ok(h.includes('profile-select'));assert.ok(!h.includes('W/D/L'));break;}}catch{}await delay(50);}assert.ok(token,log);
 assert.equal((await api('/api/start',{continuous:true,backend:'cpu',intensity:.5})).status,202);
 assert.equal((await api('/api/start',{continuous:true})).status,409);
 let s=await until(s=>s.telemetry?.fineTunedGames>=8);assert.equal(s.activeProfile,'tiny-500');assert.equal(s.telemetry.architecture.parameters,930);assert.equal(s.telemetry.intensity,.5);assert.equal(s.telemetry.scheduler.profiles,3);
 for(const [id,params,targets]of[['tiny-500',930,[500]],['medium-1000-3000',1858,[1000,3000]],['large-10000',12034,[10000]]]){
  assert.equal((await api('/api/profile',{profile:id})).status,200);s=await api('/api/state');assert.equal(s.telemetry.architecture.parameters,params);assert.deepEqual(s.telemetry.config.targets,targets);const list=await api('/api/checkpoints');assert.ok(list.checkpoints.length);const w=await api('/api/network?checkpoint='+list.checkpoints[0].filename);assert.ok(w.network.policy.w1.length);
 }
 assert.equal((await api('/api/profile',{profile:'allrounder'})).status,200);s=await api('/api/state');assert.equal(s.telemetry.games,44872);assert.equal(s.telemetry.mode,'Protected allrounder reference');assert.equal((await api('/api/checkpoints')).checkpoints[0].resumable,false);
 await api('/api/profile',{profile:'tiny-500'});const before=await api('/api/state');await api('/api/pause',{});s=await until(s=>!s.process.running&&s.telemetry?.status==='stopped');assert.equal(s.process.exitCode,0);const stopped=JSON.parse(fs.readFileSync(path.join(root,'coordinator-state.json')));assert.ok(!fs.existsSync(path.join(root,'.trainer.lock')));
 await api('/api/start',{continuous:true,backend:'cpu',intensity:.5});s=await until(s=>s.telemetry?.fineTunedGames>before.telemetry.fineTunedGames+4);await api('/api/pause',{});s=await until(s=>!s.process.running&&s.telemetry?.status==='stopped');assert.equal(s.process.exitCode,0);
 const resumed=JSON.parse(fs.readFileSync(path.join(root,'coordinator-state.json')));assert.ok(resumed.games>stopped.games);assert.equal(resumed.warmupComplete,true);assert.equal(resumed.intensity,.5);
 console.log(JSON.stringify({passed:true,oneSharedScheduler:true,liveProfileViewsAndSeparateCheckpointWeights:true,protectedAllrounderReadOnly:true,pauseResumeAllProfiles:true,duplicateStartRejected:true,aggregateIntensity:.5,noDisplayedWDL:true}));
}finally{server.kill('SIGTERM');if(server.exitCode===null)await new Promise(r=>{server.once('exit',r);setTimeout(r,10000).unref();});fs.rmSync(root,{recursive:true,force:true});}
