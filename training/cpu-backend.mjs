import { NeuralPolicy, softmax } from './network.mjs';
const fp32 = v => typeof v === 'number' ? Math.fround(v) : Array.isArray(v) ? v.map(fp32) :
  v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fp32(x)])) : v;
// Explicit CPU choice only. A failed GPU initialization never selects this backend.
export class CPUBackend {
  constructor({ benchmark = false } = {}) { this.benchmark = benchmark; }
  info() { return { backend: 'cpu-reference', mode: this.benchmark ? 'CPU comparison benchmark' : 'CPU training / CPU inference',
    precision: 'fp64 arithmetic', inferenceDevice: 'CPU', trainingAvailable: true }; }
  async initialize(network, optimizer) {
    // Match fresh GPU initial weights. Resumed fp64 weights must stay exact.
    this.model = NeuralPolicy.load(this.benchmark && optimizer.policy.t === 0 ? fp32(network) : network, optimizer);
    return { network: this.model.weights(), optimizer: this.model.optimizer(), backend: this.info() };
  }
  async train(records, learningRate, entropy) {
    const start = performance.now(), loss = { policy: 0, value: 0, entropy: 0 };
    for (const r of records) {
      const caches = r.actions.map(a => this.model.policy.forward(a));
      const l = this.model.learn({ caches, probs: softmax(caches.map(c => c.y)), selected: r.selected,
        valueCache: this.model.value.forward(r.state) }, r.reward, entropy);
      for (const k of Object.keys(loss)) loss[k] += l[k] / records.length;
    }
    this.model.policy['gb' + (this.model.policy.sizes.length - 1)].fill(0);
    this.model.policy.update(learningRate, records.length); this.model.value.update(learningRate, records.length);
    return { network: this.model.weights(), optimizer: this.model.optimizer(), loss, backend: this.info(),
      gpuBatchSeconds: null, cpuBatchSeconds: (performance.now() - start) / 1000 };
  }
  async close() {}
}
