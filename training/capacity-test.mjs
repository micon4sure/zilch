import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { RNG, Simulator, heuristic } from './engine.mjs';
import { MLP, NeuralPolicy } from './network.mjs';
import { Trainer, readCheckpoint, evaluateBaselines, TRAINING_TARGETS, FROZEN_OLD_BASELINE, sampleTrainingTarget } from './trainer.mjs';
const protectedDir = path.dirname(FROZEN_OLD_BASELINE), manifest = JSON.parse(fs.readFileSync(path.join(protectedDir, 'manifest.json')));
const hashes = () => Object.fromEntries(Object.entries(manifest.snapshots).map(([k,v]) => [k,crypto.createHash('sha256').update(fs.readFileSync(v.path)).digest('hex')]));
const beforeHashes = hashes();
for (const [k,v] of Object.entries(manifest.snapshots)) assert.equal(beforeHashes[k],v.sha256);
const oldRuntime = await import(path.join(protectedDir, 'runtime', 'network.mjs'));
const oldCheckpoint = readCheckpoint(FROZEN_OLD_BASELINE), old = oldRuntime.NeuralPolicy.load(oldCheckpoint.network), loaded = NeuralPolicy.load(oldCheckpoint.network);
assert.deepEqual(loaded.weights(),oldCheckpoint.network); assert.equal(loaded.parameterCount,1858);
let oldParity = 0;
for (const target of TRAINING_TARGETS) for (let seed=1;seed<=5;seed++) {
  const rng=new RNG(seed), game=new Simulator(rng,{target});
  while(!game.done && game.decisions<20){const a=old.distribution(game), b=loaded.distribution(game);assert.deepEqual(a.probs,b.probs);assert.equal(a.valueCache.y,b.valueCache.y);assert.deepEqual(a.caches.map(c=>c.y),b.caches.map(c=>c.y));game.step(heuristic(game));oldParity++;}
}
let gradientChecks=0;
for (const dimensions of [4,[4,5]]) {
  const m=new MLP(3,dimensions,new RNG(17)),x=[.2,-.4,.8];m.backward(m.forward(x),.7);
  for(const n of m.parameterNames)for(let i=0;i<m[n].length;i++){const orig=m[n][i],eps=1e-5;m[n][i]=orig+eps;const high=m.forward(x).y*.7;m[n][i]=orig-eps;const low=m.forward(x).y*.7;m[n][i]=orig;assert.ok(Math.abs((high-low)/(2*eps)-m['g'+n][i])<1e-7,`${n}[${i}] gradient`);gradientChecks++;}
}
const larger=new NeuralPolicy(new RNG(42),[64,64]);assert.equal(larger.parameterCount,12034);assert.deepEqual(larger.architecture(),{policy:[36,64,64,1],value:[18,64,64,1],parameters:12034});
const distributionRng=new RNG(18),distribution=Object.fromEntries(TRAINING_TARGETS.map(t=>[t,0]));for(let i=0;i<100000;i++)distribution[sampleTrainingTarget({targets:TRAINING_TARGETS},distributionRng)]++;for(const n of Object.values(distribution))assert.ok(Math.abs(n-25000)<500);
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'zilch-capacity-test-')),write=process.stdout.write;process.stdout.write=()=>true;
let full,split,resumed,benchmark,stats,baselineDigest;
try {
  const config={seed:771,batchGames:8,checkpointEvery:7,evalGames:8,intensity:1};
  full=new Trainer({out:path.join(dir,'full'),backend:'cpu',config}); await full.run(24);
  split=new Trainer({out:path.join(dir,'split'),backend:'cpu',config}); await split.run(7);
  const saved=readCheckpoint(path.join(split.out,'checkpoint-00000007.json'));const roundtrip=NeuralPolicy.load(saved.network,saved.optimizer);assert.deepEqual(roundtrip.weights(),saved.network);assert.deepEqual(roundtrip.optimizer(),saved.optimizer);assert.equal(saved.architecture.parameters,12034);
  resumed=new Trainer({out:split.out,resume:path.join(split.out,'checkpoint-00000007.json')});await resumed.run(17);
  for(const k of ['games','steps','pendingGames','pendingSteps'])assert.equal(full[k],resumed[k]);assert.equal(full.rng.state,resumed.rng.state);assert.deepEqual(full.model.weights(),resumed.model.weights());assert.deepEqual(full.model.optimizer(),resumed.model.optimizer());assert.deepEqual(full.pendingRecords,resumed.pendingRecords);assert.deepEqual(full.targetGames,resumed.targetGames);
  assert.throws(()=>new Trainer({out:path.join(dir,'changed-target'),resume:path.join(full.out,'checkpoint-00000024.json'),config:{targets:[500]}}),/preserve/);
  assert.throws(()=>new Trainer({out:path.join(dir,'gpu'),backend:'gpu'}),/CPU training only/);
  baselineDigest=crypto.createHash('sha256').update(JSON.stringify(full.baselines)).digest('hex');
  assert.ok(Object.isFrozen(full.baselines)&&Object.isFrozen(full.baselines.frozen.network.policy.w1));assert.throws(()=>{full.baselines.frozen.network.policy.w1[0]=123;},TypeError);
  const frozenReference=JSON.stringify(full.baselines);stats=evaluateBaselines(full.model,full.baselines,{games:32,seed:8123,targets:TRAINING_TARGETS,players:2});assert.equal(JSON.stringify(full.baselines),frozenReference);assert.equal(full.baselines.frozen.identity.snapshotSha256,manifest.snapshots.champion.sha256);assert.notEqual(full.baselines.frozen.identity.networkSha256,crypto.createHash('sha256').update(JSON.stringify(full.champion.network)).digest('hex'));
  for(const metric of Object.values(stats)){assert.equal(metric.games,32);assert.equal(metric.wins+metric.draws+metric.losses,32);assert.equal(metric.independentSeedPairs,16);for(const target of TRAINING_TARGETS){const s=metric.byTarget[target];assert.equal(s.games,8);assert.equal(s.independentSeedPairs,4);assert.ok(s.ciLow<=s.winRate&&s.ciHigh>=s.winRate);}assert.ok(metric.ciLow<=metric.winRate&&metric.ciHigh>=metric.winRate);}
  for(const target of TRAINING_TARGETS) assert.equal(stats.scripted.byTarget[target].seed,stats.frozen.byTarget[target].seed);
  const repeat=evaluateBaselines(full.model,full.baselines,{games:32,seed:8123,targets:TRAINING_TARGETS,players:2});for(const baseline of ['scripted','frozen'])for(const k of ['wins','draws','losses','decisions','ciLow','ciHigh'])assert.equal(stats[baseline][k],repeat[baseline][k]);
  assert.deepEqual(hashes(),beforeHashes);
  const start=performance.now();benchmark=new Trainer({out:path.join(dir,'throughput'),backend:'cpu',config:{seed:20261003,evalGames:32,checkpointEvery:64,intensity:1,keepCheckpoints:2}});await benchmark.run(64);const seconds=(performance.now()-start)/1000;
  process.stdout.write=write;
  const report={passed:true,parameters:12034,architecture:larger.architecture(),gradientChecks,oldInferenceParityStates:oldParity,protectedSnapshotsUnchanged:true,uniformSampling:distribution,deepResume:'bit-identical weights/Adam/RNG/target counters/pending records across 7 + 17 games',baselineDigest,
    metrics:Object.fromEntries(Object.entries(stats).map(([k,v])=>[k,{games:v.games,wins:v.wins,losses:v.losses,draws:v.draws,winRate:v.winRate,ciLow:v.ciLow,ciHigh:v.ciHigh,byTarget:Object.fromEntries(Object.entries(v.byTarget).map(([t,s])=>[t,{games:s.games,winRate:s.winRate,wins:s.wins,losses:s.losses,draws:s.draws,ciLow:s.ciLow,ciHigh:s.ciHigh}]))}])),
    throughput:{games:64,updates:benchmark.model.policy.t,seconds,gamesPerSecond:64/seconds,selfPlayAndLearningSeconds:benchmark.selfPlayAndLearningSeconds,checkpointAndEvaluationSeconds:benchmark.checkpointSeconds,backend:'CPU / fp64',intensity:1}};
  if(process.env.ZILCH_CAPACITY_REPORT)fs.writeFileSync(process.env.ZILCH_CAPACITY_REPORT,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
} finally { process.stdout.write=write;fs.rmSync(dir,{recursive:true,force:true}); }
