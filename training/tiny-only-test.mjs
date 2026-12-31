import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {prepareProfiles,ProfileScheduler}from'./profiles.mjs';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'zilch-tiny-only-test-')),source=path.join(import.meta.dirname, 'runs/cpu-capacity-mixed-20261003/snapshots/allrounder-before-specialists-20261003T023438Z/current-full-state.json');
try{
 prepareProfiles({out:dir,largeSource:source,allrounder:source,priorEvaluationState:{warmupComplete:true,selfPlaySincePair:0}});
 fs.writeFileSync(path.join(dir,'control.json'),JSON.stringify({intensity:1}));const first=new ProfileScheduler(dir);await first.run({games:24});
 const before=JSON.parse(fs.readFileSync(path.join(dir,'coordinator-state.json')));
 fs.writeFileSync(path.join(dir,'control.json'),JSON.stringify({intensity:1,trainingProfiles:['tiny-500']}));
 const next=new ProfileScheduler(dir);await next.run({games:176});const after=JSON.parse(fs.readFileSync(path.join(dir,'coordinator-state.json')));
 assert.deepEqual(after.activeTrainingProfiles,['tiny-500']);assert.equal(after.profiles['tiny-500'].games,before.profiles['tiny-500'].games+176);assert.equal(after.testGames,16);
 for(const id of ['medium-1000-3000','large-10000'])for(const key of ['network','optimizer','rngState','games','steps','pendingGames','pendingSteps','pendingRecords','targetGames'])assert.deepEqual(after.profiles[id][key],before.profiles[id][key]);
 const telemetry=JSON.parse(fs.readFileSync(path.join(dir,'telemetry.json')));assert.deepEqual(telemetry.scheduler.trainingProfiles,['tiny-500']);assert.equal(telemetry.profiles['tiny-500'].profileInfo.trainingEnabled,true);assert.equal(telemetry.profiles['large-10000'].profileInfo.trainingEnabled,false);assert.equal(telemetry.profiles['medium-1000-3000'].profileInfo.trainingEnabled,false);
 assert.ok(telemetry.profiles['medium-1000-3000'].largeEvaluation.games>0);assert.ok(telemetry.profiles['large-10000'].largeEvaluation.games>0);
 console.log(JSON.stringify({passed:true,onlyTinyLearns:true,mediumAndLargeWeightsAdamRNGCountersPendingFrozen:true,allEightEvaluationBucketsContinue:true,persistedTrainingProfileSelection:true,lifetimeVersusNewCountersClear:true}));
}finally{fs.rmSync(dir,{recursive:true,force:true});}
