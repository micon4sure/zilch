// Legacy 1858-parameter CPU/HIP comparison only. The approved deep model uses CPU.
import fs from 'node:fs';
import path from 'node:path';
import { Trainer } from './trainer.mjs';
import { NeuralPolicy, softmax } from './network.mjs';
import { GPUBridge } from './gpu-bridge.mjs';
function float32(v) {
  return typeof v === 'number' ? Math.fround(v) : Array.isArray(v) ? v.map(float32) :
    v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, float32(x)])) : v;
}
class CPUReference {
  async initialize(network, optimizer) {
    this.model = NeuralPolicy.load(float32(network), optimizer);
    if (this.model.policy.hiddenSizes.length !== 1 || this.model.value.hiddenSizes.length !== 1) throw Error('Legacy comparison supports one hidden layer only; deep HIP comparison is unsupported.');
    return { network: this.model.weights(), optimizer: this.model.optimizer(),
      backend: { backend: 'cpu-reference', mode: 'CPU comparison benchmark', precision: 'fp64 arithmetic, same fp32 initial weights', inferenceDevice: 'CPU' } };
  }
  async train(records, learningRate, entropy) {
    const start = performance.now(), loss = { policy: 0, value: 0, entropy: 0 };
    for (const r of records) {
      const caches = r.actions.map(a => this.model.policy.forward(a));
      const record = { caches, probs: softmax(caches.map(c => c.y)), selected: r.selected, valueCache: this.model.value.forward(r.state) };
      const l = this.model.learn(record, r.reward, entropy);
      for (const k of Object.keys(loss)) loss[k] += l[k] / records.length;
    }
    this.model.policy.gb2.fill(0); // Exact common-logit-bias cancellation, as on GPU.
    this.model.policy.update(learningRate, records.length); this.model.value.update(learningRate, records.length);
    return { network: this.model.weights(), optimizer: this.model.optimizer(), loss,
      backend: { backend: 'cpu-reference', mode: 'CPU comparison benchmark', precision: 'fp64 arithmetic', inferenceDevice: 'CPU' },
      gpuBatchSeconds: null, cpuBatchSeconds: (performance.now() - start) / 1000 };
  }
  async close() {}
}
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf('--' + name); return i < 0 ? fallback : args[i + 1]; };
const supportedOptions = new Set(['--backend', '--out', '--games']);
if (args.some((value, i) => i % 2 === 0 && !supportedOptions.has(value))) {
  console.error('This historical CPU/HIP comparison supports only the original 1858-parameter 32-hidden, target-3000 configuration. Deep-model GPU comparison is unsupported. Use capacity-test.mjs for the bounded CPU smoke.'); process.exit(1);
}
const backend = opt('backend', null), out = opt('out', null), games = Number(opt('games', 1024));
if (!['gpu', 'cpu'].includes(backend) || !out || games !== 1024) {
  console.error('Comparison only: bun benchmark.mjs --backend gpu|cpu --out NEW_DIR --games 1024'); process.exit(1);
}
const start = performance.now();
const config = { seed: 424242, hidden: 32, hiddenSizes: [32], batchGames: 8, target: 3000, targets: [3000], players: 2, intensity: 1, frozenBaseline: null,
  checkpointEvery: 256, evalGames: 40, evalSeed: 90210417, pastOpponentProbability: .25 };
const trainer = new Trainer({ out, config, backendFactory: backend === 'gpu' ? () => new GPUBridge() : () => new CPUReference() });
const originalWrite = process.stdout.write;
process.stdout.write = () => true;
let result;
try { result = await trainer.run(games); }
finally { process.stdout.write = originalWrite; }
const fullWallSeconds = (performance.now() - start) / 1000;
const summary = { benchmark: 'matched 1024 complete upgrade-enabled games', backend, games: result.games,
  decisions: result.steps, updates: result.updates, fullWallSeconds, fullGamesPerSecond: games / fullWallSeconds,
  timing: result.timing, selfPlayAndLearningGamesPerSecond: games / result.timing.selfPlayAndLearningSeconds,
  config, model: { state: 18, action: 18, policy: '36→32→1', value: '18→32→1' },
  precision: backend === 'gpu' ? 'float32 HIP training / JavaScript CPU inference' : 'fp64 CPU reference / same fp32 initial weights',
  finalEvaluation: result.latestEvaluation, checkpoint: result.checkpoint, out: path.resolve(out),
  note: 'Same seed, initial weights, rules, model and update/eval/checkpoint schedule; numerical precision may cause trajectory divergence. Fresh process per backend; no concurrent trainer.' };
fs.writeFileSync(path.join(out, 'benchmark.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
