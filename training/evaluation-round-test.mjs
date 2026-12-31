import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { EvaluationRound } from './evaluation-round.mjs';
import { Trainer, readCheckpoint, evaluateBaselines, FROZEN_OLD_BASELINE } from './trainer.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zilch-round-test-'));
const clone = x => JSON.parse(JSON.stringify(x));
try {
  const source = readCheckpoint(FROZEN_OLD_BASELINE), trainer = new Trainer({ out: path.join(dir, 'base'), backend: 'cpu', config: { seed: 1977, evalGames: 8, intensity: 1 } });
  const checkpoint = { ...source, games: 0, config: trainer.config, network: trainer.model.weights(), baselines: trainer.baselines, architecture: trainer.model.architecture(), metadata: { createdAt: new Date().toISOString() } };
  const snapshot = EvaluationRound.snapshot(checkpoint, 'checkpoint-00000000.json', 'test-source-hash'), identity = JSON.stringify(snapshot.baselines), frozenNetwork = JSON.stringify(snapshot.network);
  const round = new EvaluationRound({ snapshot, perTarget: 12, seed: 811771 });
  assert.equal(round.progress().games, 0); assert.equal(round.progress().baselines.frozen.winRate, null);
  for (let i = 0; i < 9; i++) round.step();
  const resumed = new EvaluationRound({ saved: clone(round.state) });
  while (!round.complete) round.step(); while (!resumed.complete) resumed.step();
  const result = round.progress(), second = resumed.progress();
  assert.equal(result.games, 96); assert.equal(result.requestedGames, 96); assert.equal(result.status, 'complete');
  assert.deepEqual(result.baselines, second.baselines);
  assert.equal(JSON.stringify(round.state.snapshot.baselines), identity); assert.equal(JSON.stringify(round.state.snapshot.network), frozenNetwork);
  const reference = evaluateBaselines(trainer.model, trainer.baselines, { targets: trainer.config.targets, games: 48, seed: 811771, players: 2, upgrades: true, maxDecisions: 10000 });
  for (const key of ['scripted', 'frozen']) for (const target of trainer.config.targets) {
    const e = result.baselines[key].byTarget[target], expected = reference[key].byTarget[target];
    assert.equal(e.games, 12); assert.equal(e.independentSeedGroups, 6); assert.equal(e.wins, expected.wins); assert.equal(e.draws, expected.draws); assert.equal(e.losses, expected.losses); assert.equal(e.decisions, expected.decisions);
    assert.equal(e.ciLow, expected.ciLow); assert.equal(e.ciHigh, expected.ciHigh);
  }
  const bad = clone(resumed.state); bad.snapshot.network.policy.w1[0] += .01;
  assert.throws(() => new EvaluationRound({ saved: bad }), /Frozen evaluated model changed/);
  const badBaseline = clone(resumed.state); badBaseline.snapshot.baselines.frozen.network.policy.w1[0] += .01;
  assert.throws(() => new EvaluationRound({ saved: badBaseline }), /baseline identity changed/);
  const big = new EvaluationRound({ snapshot, perTarget: 10000, seed: 771 });
  assert.equal(big.progress().requestedGames, 80000); assert.equal(big.progress().perTarget, 10000);
  big.step(); const partial = big.progress(); assert.equal(partial.status, 'partial'); assert.equal(partial.games, 4);
  assert.match(partial.baselines.scripted.intervalMethod, /Anytime-valid/);
  assert.throws(() => new EvaluationRound({ snapshot, perTarget: 9999 }), /exact per-target/);
  const cappedSnapshot = clone(snapshot); cappedSnapshot.config.maxDecisions = 1;
  const capped = new EvaluationRound({ snapshot: cappedSnapshot, perTarget: 12 }); capped.step();
  assert.equal(capped.progress().games, 0); assert.equal(capped.progress().rejectedCappedGroups, 1);
  // Interleaved evaluation never consumes training RNG or changes Adam/weights.
  const a = new Trainer({ out: path.join(dir, 'a'), backend: 'cpu', config: { seed: 431, intensity: 1, checkpointEvery: 16, evalGames: 8 } });
  const b = new Trainer({ out: path.join(dir, 'b'), backend: 'cpu', config: { seed: 431, intensity: 1, checkpointEvery: 16, evalGames: 8 } });
  b.evaluationQueue = { snapshot, perTarget: 12, seed: 8131, id: crypto.randomUUID() };
  const write = process.stdout.write; process.stdout.write = () => true;
  try { await a.run(12); await b.run(12); } finally { process.stdout.write = write; }
  assert.deepEqual(a.model.weights(), b.model.weights()); assert.deepEqual(a.model.optimizer(), b.model.optimizer()); assert.equal(a.rng.state, b.rng.state); assert.deepEqual(a.pendingRecords, b.pendingRecords);
  const saved = readCheckpoint(path.join(b.out, b.lastCheckpoint));
  const restart = new Trainer({ out: b.out, resume: path.join(b.out, b.lastCheckpoint), backend: 'cpu' }); restart.restoreEvaluationState();
  assert.deepEqual(restart.evaluationRound.progress().baselines, b.evaluationRound.progress().baselines);
  assert.equal(saved.largeEvaluationState.active.snapshot.networkSha256, b.evaluationRound.state.snapshot.networkSha256);
  const report = { passed: true, exactLargeRoundQuota: 80000, gamesPerTargetPerBaseline: 10000, completedSmallRound: result.games,
    pairedLegacyParity: true, partialAnytimeIntervals: true, finalPairedIntervals: true, cappedGroupsExcluded: true, frozenCandidateAndBaselineHashes: true,
    resumedCountsBitExact: true, trainingRNGAdamWeightsUnchangedByEvaluation: true, durableEvaluationResume: true };
  console.log(JSON.stringify(report));
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
