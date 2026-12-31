import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RNG, Simulator, legalActions } from './engine.mjs';
import { MLP, NeuralPolicy, POLICY_SIZE } from './network.mjs';
import { Trainer, readCheckpoint, evaluate } from './trainer.mjs';
const start = performance.now(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zilch-neural-test-'));
const backend = process.argv.includes('--gpu') ? 'gpu' : 'cpu';
try {
  // Finite differences independently verify both hidden and output gradients.
  const mlp = new MLP(3, 4, new RNG(17)), x = [.2, -.4, .8];
  mlp.backward(mlp.forward(x), .7);
  let gradientChecks = 0;
  for (const name of ['w1', 'b1', 'w2', 'b2']) for (let i = 0; i < mlp[name].length; i++) {
    const old = mlp[name][i], eps = 1e-5;
    mlp[name][i] = old + eps; const above = mlp.forward(x).y * .7;
    mlp[name][i] = old - eps; const below = mlp.forward(x).y * .7;
    mlp[name][i] = old;
    assert.ok(Math.abs((above - below) / (2 * eps) - mlp['g' + name][i]) < 1e-7); gradientChecks++;
  }
  const rng = new RNG(42), sim = new Simulator(rng), neural = new NeuralPolicy(new RNG(123), 8);
  let maskChecks = 0;
  while (!sim.done) {
    const d = neural.select(sim, rng, { temperature: .7, epsilon: .3 });
    assert.ok(legalActions(sim).some(a => a.command === d.action.command));
    assert.equal(d.caches[0].x.length, POLICY_SIZE);
    assert.ok(Math.abs(d.probs.reduce((a, b) => a + b, 0) - 1) < 1e-12);
    assert.ok(d.actions.every(a => a.kind !== 'upgrade' || (sim.upgradable && sim.dice.includes(a.upgradeFace))));
    sim.step(d.action); maskChecks++;
  }
  // A positive REINFORCE reward must increase the selected action's probability.
  const state = { dice: [1, 1, 5, 2, 3, 4], turnPoints: 400, players: [{ score: 0, zilch: 0 }, { score: 0, zilch: 0 }], current: 0, target: 3000, ender: null };
  const policy = new NeuralPolicy(new RNG(8), 8);
  for (const n of ['w1', 'b1', 'w2', 'b2']) policy.value[n].fill(0);
  const record = policy.select(state, new RNG(4), { temperature: 1 }), before = record.probs[record.selected];
  policy.learn(record, 1, 0); policy.policy.update(.001, 1);
  assert.ok(policy.distribution(state).probs[record.selected] > before);
  // Resume a partial experience batch, not just an update boundary.
  const cfg = { seed: 77, hidden: 8, batchGames: 8, checkpointEvery: 7, evalGames: 8 };
  const quiet = process.stdout.write;
  process.stdout.write = () => true;
  let full, partial, resumed;
  try {
    full = new Trainer({ out: path.join(dir, 'full'), config: cfg, backend }); await full.run(24);
    partial = new Trainer({ out: path.join(dir, 'split'), config: cfg, backend }); await partial.run(7);
    const checkpoint = path.join(dir, 'split', 'checkpoint-00000007.json');
    const c = readCheckpoint(checkpoint), roundtrip = NeuralPolicy.load(c.network, c.optimizer);
    assert.deepEqual(roundtrip.weights(), c.network); assert.deepEqual(roundtrip.optimizer(), c.optimizer);
    resumed = new Trainer({ out: path.join(dir, 'split'), resume: checkpoint }); await resumed.run(17);
  } finally { process.stdout.write = quiet; }
  assert.deepEqual(resumed.model.weights(), full.model.weights());
  assert.deepEqual(resumed.model.optimizer(), full.model.optimizer());
  assert.equal(resumed.rng.state, full.rng.state); assert.equal(resumed.steps, full.steps);
  assert.equal(resumed.pendingGames, full.pendingGames); assert.equal(resumed.pendingSteps, full.pendingSteps);
  assert.deepEqual(resumed.pendingRecords, full.pendingRecords);
  assert.throws(() => new Trainer({ out: path.join(dir, 'wrong-backend'), resume: path.join(dir, 'full', 'checkpoint-00000024.json'), backend: backend === 'cpu' ? 'gpu' : 'cpu' }), /saved backend/);
  assert.ok(full.model.policy.t > 0);
  const final = readCheckpoint(path.join(dir, 'full', 'checkpoint-00000024.json'));
  assert.notDeepEqual(final.network, readCheckpoint(path.join(dir, 'full', 'checkpoint-00000000.json')).network);
  assert.throws(() => new Trainer({ out: path.join(dir, 'full') }), /already has checkpoints/);
  assert.throws(() => new Trainer({ out: path.join(dir, 'full'), resume: path.join(dir, 'full', 'checkpoint-00000007.json') }), /Newer checkpoints/);
  const branching = new Trainer({ out: path.join(dir, 'branch'), resume: path.join(dir, 'full', 'checkpoint-00000007.json') });
  assert.ok(fs.existsSync(path.join(dir, 'branch', branching.champion.checkpoint)));
  const a = evaluate(full.model, { games: 12, seed: 900 }), b = evaluate(full.model, { games: 12, seed: 900 });
  for (const k of ['wins', 'losses', 'draws', 'decisions', 'ciLow', 'ciHigh']) assert.equal(a[k], b[k]);
  assert.ok(a.ciLow <= a.winRate && a.winRate <= a.ciHigh);
  console.log(JSON.stringify({ passed: true, gradientChecks, legalMaskChecks: maskChecks,
    backend, resume: 'bit-identical weights/Adam/pending-experiences/RNG after 24 games',
    checkpointRoundtrip: true, weightsChanged: true, reproducibleEvaluation: true,
    finiteTraining: { games: full.games, steps: full.steps, updates: full.model.policy.t },
    seconds: (performance.now() - start) / 1000 }));
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
