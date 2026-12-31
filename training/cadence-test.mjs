import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EvaluationRound } from './evaluation-round.mjs';
import { Trainer, readCheckpoint, evaluateBaselines, FROZEN_OLD_BASELINE } from './trainer.mjs';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'zilch-cadence-test-'));
try {
 const trainer=new Trainer({out:dir,backend:'cpu',config:{seed:1977,evalGames:8,intensity:1}});
 const old=readCheckpoint(FROZEN_OLD_BASELINE),source={...old,network:trainer.model.weights(),baselines:trainer.baselines,config:trainer.config,architecture:trainer.model.architecture(),metadata:{createdAt:new Date().toISOString()},games:0};
 const snapshot=EvaluationRound.snapshot(source,'checkpoint-00000000.json','test');
 const round=new EvaluationRound({snapshot,perTarget:10000,seed:811771});
 for(let i=0;i<12;i++)round.step();
 const before=structuredClone(round.state),id=before.id;
 round.enableStreaming(4);
 assert.equal(round.state.id,id);assert.equal(round.progress().thresholdReached,true);
 assert.equal(round.progress().games,48);assert.equal(round.progress().requestedGames,32);
 assert.deepEqual(round.state.baselines,before.baselines);assert.deepEqual(round.state.attempts,before.attempts);assert.equal(round.state.cursor,before.cursor);
 for(let i=0;i<8;i++)round.stepGame();
 assert.equal(round.progress().games,56);assert.equal(round.progress().baselines.scripted.byTarget[500].pendingSeatGames,1);
 const resumed=new EvaluationRound({saved:structuredClone(round.state)});
 for(let i=0;i<8;i++){round.stepGame();resumed.stepGame();}
 assert.deepEqual(round.progress().baselines,resumed.progress().baselines);
 const expected=evaluateBaselines(trainer.model,trainer.baselines,{targets:[500,1000,3000,10000],games:32,seed:811771,players:2,upgrades:true,maxDecisions:10000});
 for(const k of ['scripted','frozen'])for(const target of [500,1000,3000,10000]){
  const a=round.progress().baselines[k].byTarget[target],b=expected[k].byTarget[target];
  assert.equal(a.games,8);assert.equal(a.wins,b.wins);assert.equal(a.losses,b.losses);assert.equal(a.decisions,b.decisions);assert.equal(a.independentSeedGroups,4);
 }
 const fill=new EvaluationRound({snapshot,perTarget:2,seed:8181});fill.enableStreaming(2);
 trainer.evaluationRound=fill;
 for(let i=0;i<16;i++){const n=fill.progress().games;trainer.evaluationStep();assert.equal(fill.progress().games,n+1);}
 assert.equal(trainer.evaluationWarmupComplete,true);assert.equal(fill.progress().games,16);
 for(let i=0;i<99;i++){trainer.evaluationStep();assert.equal(fill.progress().games,16);}
 trainer.evaluationStep();assert.equal(fill.progress().games,24);
 assert.equal(trainer.evaluationSelfPlaySincePair,0);
 for(let i=0;i<99;i++)trainer.evaluationStep();assert.equal(fill.progress().games,24);
 trainer.evaluationStep();assert.equal(fill.progress().games,32);
 assert.equal(fill.progress().baselines.frozen.byTarget[10000].games,4);
 assert.equal(fill.progress().baselines.frozen.byTarget[10000].independentSeedGroups,2);
 assert.equal(fill.state.id,trainer.evaluationRound.state.id);
 console.log(JSON.stringify({passed:true,preservedRoundIdentityAndAllSamples:true,overGoalCountsUncapped:true,strictWarmupOneSelfPlayOneTest:true,steady100SelfPlayThen8Tests:true,pendingSeatPairsResumeExactly:true,matchedBaselineSeedsAndPairedReferenceParity:true,noMixingCandidateVersions:true}));
}finally{fs.rmSync(dir,{recursive:true,force:true});}
