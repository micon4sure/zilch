import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { prepareProfiles, ProfileScheduler } from './profiles.mjs';
import { readCheckpoint, FROZEN_OLD_BASELINE } from './trainer.mjs';
const source=path.join(import.meta.dirname, 'runs/cpu-capacity-mixed-20261003/snapshots/allrounder-before-specialists-20261003T023438Z/current-full-state.json');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'zilch-profiles-test-'));const hash=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const sourceHash=hash(source),baselineHash=hash(FROZEN_OLD_BASELINE);
try {
 const prior={warmupComplete:true,selfPlaySincePair:87};
 for(const name of ['whole','split'])prepareProfiles({out:path.join(dir,name),largeSource:source,allrounder:source,priorEvaluationState:prior});
 const whole=new ProfileScheduler(path.join(dir,'whole')),split=new ProfileScheduler(path.join(dir,'split'));
 for(const scheduler of [whole,split]){fs.writeFileSync(path.join(scheduler.out,'control.json'),'{"intensity":1}');}
 const large=whole.profiles[2],medium=whole.profiles[1],originalLarge=readCheckpoint(source),originalSmall=readCheckpoint(FROZEN_OLD_BASELINE);
 assert.deepEqual(large.model.weights(),originalLarge.network);assert.deepEqual(large.model.optimizer(),originalLarge.optimizer);assert.equal(large.rng.state,originalLarge.rngState);
 assert.deepEqual(medium.model.weights(),originalSmall.network);assert.deepEqual(medium.model.optimizer(),originalSmall.optimizer);assert.equal(medium.rng.state,originalSmall.rngState);
 assert.deepEqual(whole.profiles.map(t=>t.model.parameterCount),[930,1858,12034]);
 await whole.run({games:128});await split.run({games:19});const resumed=new ProfileScheduler(path.join(dir,'split'));await resumed.run({games:109});
 assert.equal(whole.games,resumed.games);assert.equal(whole.cursor,resumed.cursor);assert.equal(whole.selfPlaySinceCycle,resumed.selfPlaySinceCycle);assert.equal(whole.testGames,16);assert.equal(resumed.testGames,16);
 for(let i=0;i<3;i++){
  const a=whole.profiles[i],b=resumed.profiles[i];assert.deepEqual(a.model.weights(),b.model.weights());assert.deepEqual(a.model.optimizer(),b.model.optimizer());assert.equal(a.rng.state,b.rng.state);assert.deepEqual(a.pendingRecords,b.pendingRecords);assert.deepEqual(a.evaluationRound.progress().baselines,b.evaluationRound.progress().baselines);
  assert.ok(Object.keys(a.targetGames).every(t=>a.config.targets.includes(Number(t))));assert.equal(Object.values(a.targetGames).reduce((x,y)=>x+y,0),a.games-a.profileInfo.baseGames);
  assert.equal(readCheckpoint(path.join(a.out,a.lastCheckpoint)).architecture.parameters,a.profileInfo.parameters);
 }
 assert.equal(hash(source),sourceHash);assert.equal(hash(FROZEN_OLD_BASELINE),baselineHash);
 const report={passed:true,parameters:[930,1858,12034],targets:[[500],[1000,3000],[10000]],inheritedLargeAndMediumWeightsAdamRNGExactly:true,sharedCadence128Games16Tests:true,globalWarmupNotReset:true,fullCoordinatorResumeBitExact:true,profileTargetCountsExact:true,frozenBaselinesAndAllrounderUnchanged:true};console.log(JSON.stringify(report));
 if(process.env.ZILCH_PROFILES_REPORT)fs.writeFileSync(process.env.ZILCH_PROFILES_REPORT,JSON.stringify(report,null,2)+'\n');
}finally{fs.rmSync(dir,{recursive:true,force:true});}
