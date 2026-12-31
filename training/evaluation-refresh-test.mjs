import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { prepareProfiles, ProfileScheduler } from './profiles.mjs';

const source = path.join(import.meta.dirname, 'runs/cpu-capacity-mixed-20261003/snapshots/allrounder-before-specialists-20261003T023438Z/current-full-state.json');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zilch-evaluation-refresh-'));
const trainingState = t => ({ network: t.model.weights(), optimizer: t.model.optimizer(), rng: t.rng.state,
  games: t.games, steps: t.steps, pendingGames: t.pendingGames, pendingRecords: t.pendingRecords, targetGames: t.targetGames });
try {
  const wholeOut = path.join(root, 'whole'), splitOut = path.join(root, 'split');
  prepareProfiles({ out: wholeOut, largeSource: source, allrounder: source, priorEvaluationState: { warmupComplete: true, selfPlaySincePair: 0 } });
  fs.writeFileSync(path.join(wholeOut, 'control.json'), JSON.stringify({ intensity: .5, trainingProfiles: ['tiny-500'] }));
  const initial = new ProfileScheduler(wholeOut);
  await initial.initialize(); initial.readIntensity();
  for (let i = 0; i < 8; i++) { const start = performance.now(); await initial.step(); await initial.throttle(performance.now() - start); }
  const tiny = initial.profiles[0];
  // Real completed games establish a qualified initial result. The extra cycle
  // leaves both opponents' swapped seats pending across the next training cycle.
  for (let i = 0; i < 2002; i++) { const start = performance.now(); tiny.evaluationRound.stepGame(); await initial.throttle(performance.now() - start); }
  assert.equal(tiny.evaluationRound.state.thresholdReached, true);
  assert.equal(tiny.evaluationRound.progress().baselines.scripted.games, 1001);
  initial.save(true);
  assert.equal(tiny.evaluationQueue.automatic, true); assert.equal(tiny.evaluationQueue.snapshot.trainedGames, 8);
  assert.equal(tiny.evaluationQueue.perTarget, 1000);
  const queued = structuredClone(tiny.evaluationQueue), initialId = tiny.evaluationRound.state.id;
  const frozen = initial.profiles.slice(1).map(trainingState);
  await initial.close();
  fs.cpSync(wholeOut, splitOut, { recursive: true });
  const whole = new ProfileScheduler(wholeOut), split = new ProfileScheduler(splitOut);
  assert.deepEqual(split.profiles[0].evaluationQueue, queued);
  // 99 self-play games perform no tests. The hundredth finishes old pending
  // seats; only the following cycle may switch to the new frozen weights.
  await split.run({ games: 91 }); assert.equal(split.testGames, 0);
  const one = new ProfileScheduler(splitOut); await one.run({ games: 1 });
  assert.equal(one.profiles[0].evaluationRound.state.id, initialId); assert.equal(one.testGames, 8);
  const resumed = new ProfileScheduler(splitOut); await resumed.run({ games: 100 });
  await whole.run({ games: 192 });
  const active = resumed.profiles[0].evaluationRound;
  assert.equal(active.state.id, queued.id); assert.deepEqual(active.state.snapshot.network, queued.snapshot.network);
  assert.equal(active.state.snapshot.trainedGames, 8); assert.equal(active.progress().games, 2);
  assert.equal(resumed.profiles[0].evaluationHistory[0].trainedGames, 0);
  assert.equal(resumed.profiles[0].evaluationHistory[0].baselines.scripted.games, 1002);
  assert.equal(resumed.profiles[0].evaluationHistory[0].baselines.frozen.games, 1002);
  assert.equal(resumed.testGames, 16); assert.equal(resumed.warmupComplete, true);
  assert.equal(resumed.selfPlaySinceCycle, 0); assert.equal(resumed.intensity, .5);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(trainingState(whole.profiles[i]), trainingState(resumed.profiles[i]));
    assert.deepEqual(whole.profiles[i].evaluationRound.progress().baselines, resumed.profiles[i].evaluationRound.progress().baselines);
  }
  for (let i = 1; i < 3; i++) {
    assert.deepEqual(trainingState(resumed.profiles[i]), frozen[i - 1]);
    assert.equal(resumed.profiles[i].evaluationQueue, null);
  }
  // Manual requests take precedence even after a current version qualifies.
  const manual = { ...structuredClone(queued), automatic: false, id: 'explicit-user-candidate' };
  resumed.profiles[0].evaluationQueue = manual;
  resumed.refreshEvaluationCandidates(); assert.deepEqual(resumed.profiles[0].evaluationQueue, manual);
  const trained = resumed.profiles[0];
  trained.config.keepCheckpoints = 1;
  trained.evaluationHistory.push({ id: 'protected-test-result', trainedGames: 100, checkpoint: 'checkpoint-00000100.json' });
  for (const games of [100, 190, 200]) fs.writeFileSync(path.join(trained.out, `checkpoint-${String(games).padStart(8, '0')}.json`), '{}');
  trained.pruneCheckpoints();
  for (const file of [trained.profileInfo.initialCheckpoint, queued.snapshot.checkpoint, 'checkpoint-00000100.json', 'checkpoint-00000200.json']) assert.ok(fs.existsSync(path.join(trained.out, file)), file);
  assert.ok(!fs.existsSync(path.join(trained.out, 'checkpoint-00000190.json')));

  // Run the actual dashboard selector and metric renderer, using DOM stand-ins.
  // This covers the original misleading combination: an initial evaluated model
  // plus a high live counter and a newer trained checkpoint check.
  const html = fs.readFileSync(new URL('./dashboard.html', import.meta.url), 'utf8');
  new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
  const nodes = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, { value: 'cpu', replaceChildren() {} }); return nodes.get(id); };
  const ctx = vm.createContext({ $: node, document: { getElementById: node, createTextNode: s => s, createElement: () => ({}) },
    state: {}, renderTargetResults() {} });
  const utilities = html.slice(html.indexOf('const number='), html.indexOf('function showMessage'));
  const helpers = html.slice(html.indexOf('function evaluationStats'), html.indexOf('function evaluationVersions'));
  const selectorsAndRenderer = html.slice(html.indexOf('function evaluationVersions'), html.indexOf('function renderProfiles'));
  vm.runInContext(utilities + helpers + 'function element(){return {};}' + selectorsAndRenderer, ctx);
  assert.equal(vm.runInContext('evaluationStats({games:1,wins:1,winRate:null,pairedGames:0}).winRate', ctx), null);
  const historical = structuredClone(resumed.profiles[0].evaluationHistory[0]);
  const completed = { id: 'trained-completed', status: 'complete', trainedGames: 372224, checkpoint: 'checkpoint-00372224.json',
    architecture: { parameters: 930 }, games: 2000, requestedGames: 2000, perTarget: 1000, updatedAt: new Date().toISOString(),
    baselines: { scripted: { winRate: .704, games: 1000, pairedGames: 1000, ciLow: .643, ciHigh: .765, independentSeedGroups: 500 },
      frozen: { winRate: .632, games: 1000, pairedGames: 1000, ciLow: .571, ciHigh: .693, independentSeedGroups: 500 } } };
  ctx.state.data = { telemetry: { games: 900000, architecture: { parameters: 930 }, largeEvaluation: historical,
    evaluationHistory: [completed], latestEvaluation: { trainedGames: 899584, baseline: { winRate: .7, games: 100 }, champion: { winRate: .5, games: 100 } } } };
  assert.equal(vm.runInContext('evaluationFrom(state.data).trainedGames', ctx), 372224);
  vm.runInContext('renderMetrics()', ctx);
  assert.equal(node('baseline-result').textContent, '70.4%'); assert.equal(node('frozen-result').textContent, '63.2%');
  assert.match(node('historical-evaluation').textContent, /Historical untrained checkpoint \(game 0\)/);
  assert.match(node('model-comparison').textContent, /372,224 training games\. Training now: 900,000/);
  assert.match(node('champion-count').textContent, /tested at game 899,584/);
  ctx.state.data.telemetry.evaluationHistory = [];
  assert.equal(vm.runInContext('evaluationFrom(state.data).trainedGames', ctx), 899584);
  ctx.state.data.telemetry.latestEvaluation = null;
  assert.equal(vm.runInContext('evaluationFrom(state.data)', ctx), null);
  ctx.state.data.telemetry.evaluationHistory = [completed, historical];
  ctx.state.data.telemetry.largeEvaluation = { ...completed, id: 'new-version', trainedGames: 900000, status: 'partial', thresholdReached: false, games: 2 };
  assert.equal(vm.runInContext('evaluationFrom(state.data).trainedGames', ctx), 372224);
  assert.equal(vm.runInContext('nextEvaluation(state.data,evaluationFrom(state.data)).trainedGames', ctx), 900000);
  ctx.state.data.telemetry.largeEvaluation.thresholdReached = true;
  assert.equal(vm.runInContext('evaluationFrom(state.data).trainedGames', ctx), 900000);
  ctx.state.data.evaluation = historical;
  assert.equal(vm.runInContext('evaluationFrom(state.data).trainedGames', ctx), 0);
  console.log(JSON.stringify({ passed: true, automaticDurableCandidateRefresh: true, manualQueuePreserved: true,
    pairedBoundarySwitch: true, zeroModelHistoryPreserved: true, noWeightOrCountMixing: true,
    cadence100SelfPlay8TestsUnchanged: true, exactResumeIncludingPendingSeats: true,
    frozenMediumLargeUnchanged: true, evaluatedCheckpointRetentionBounded: true,
    headlineUsesMeasuredTrainedModel: true, historicalZeroExplicit: true, championCounterSeparate: true }));
} finally { fs.rmSync(root, { recursive: true, force: true }); }
