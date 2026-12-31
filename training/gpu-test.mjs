import assert from 'node:assert/strict';
import { RNG } from './engine.mjs';
import { NeuralPolicy } from './network.mjs';
import { GPUBridge } from './gpu-bridge.mjs';
const state = { dice: [1, 1, 5, 2, 3, 4], turnPoints: 400, upgradable: true,
  players: [{ score: 1200, zilch: 0, eliminated: false }, { score: 1500, zilch: 2, eliminated: false }], current: 0, target: 3000, ender: null };
const model = new NeuralPolicy(new RNG(123), 8), bridge = new GPUBridge();
const start = performance.now();
try {
  const init = await bridge.initialize(model.weights(), model.optimizer());
  // GPU uses fp32. Reference uses the same fp32 initial weights with fp64 arithmetic.
  const to32 = value => typeof value === 'number' ? Math.fround(value) : Array.isArray(value) ? value.map(to32) :
    value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, to32(v)])) : value;
  const reference = NeuralPolicy.load(to32(model.weights()));
  const record = reference.select(state, new RNG(7), { temperature: 1 });
  const payload = { state: [...record.valueCache.x], actions: record.caches.map(c => [...c.x]), selected: record.selected, reward: 1 };
  reference.learn(record, 1, .01); reference.policy.update(.001, 1); reference.value.update(.001, 1);
  const result = await bridge.train([payload], .001, .01, true);
  let updateError = 0;
  for (const name of ['policy', 'value']) for (const key of ['w1', 'b1', 'w2', 'b2'])
    for (let i = 0; i < reference[name][key].length; i++) updateError = Math.max(updateError, Math.abs(reference[name][key][i] - result.network[name][key][i]));
  assert.ok(updateError < 3e-5, 'GPU vs reference Adam error: ' + updateError);
  const cpu = NeuralPolicy.load(result.network, result.optimizer);
  let parityError = 0;
  for (let i = 0; i < payload.actions.length; i++)
    parityError = Math.max(parityError, Math.abs(cpu.policy.forward(payload.actions[i]).y - result.predictions.policy[i]));
  parityError = Math.max(parityError, Math.abs(cpu.value.forward(payload.state).y - result.predictions.value[0]));
  assert.ok(parityError < 3e-5, 'CPU exported inference error: ' + parityError);
  const argmax = values => values.reduce((best, v, i) => v > values[best] ? i : best, 0);
  assert.equal(argmax(payload.actions.map(a => cpu.policy.forward(a).y)), argmax(result.predictions.policy));
  assert.notDeepEqual(result.network, model.weights());
  assert.equal(result.optimizer.policy.t, 1); assert.equal(result.optimizer.value.t, 1);
  console.log(JSON.stringify({ passed: true, backend: init.backend, gpuNeuralUpdate: true,
    gpuToReferenceAdamMaxError: updateError, cpuExportInferenceMaxError: parityError,
    legalActions: payload.actions.length, loss: result.loss, seconds: (performance.now() - start) / 1000 }));
} finally { await bridge.close(); }
