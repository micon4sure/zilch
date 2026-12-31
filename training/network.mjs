import { counts, legalActions } from './engine.mjs';
export const FEATURES_VERSION = 2;
export const STATE_SIZE = 18, ACTION_SIZE = 18, POLICY_SIZE = STATE_SIZE + ACTION_SIZE;
export function stateFeatures(s) {
  const me = s.players[s.current];
  const others = s.players.filter((_, i) => i !== s.current);
  const opponent = others.reduce((a, b) => b.score > a.score ? b : a);
  return [...counts(s.dice).map(n => n / 6), Math.log1p(s.turnPoints) / Math.log1p(s.target),
    me.score / s.target, opponent.score / s.target, s.target / 10000, me.zilch / 6, opponent.zilch / 6,
    s.ender === null ? 0 : 1, s.ender === s.current ? 1 : 0,
    s.ender !== null && s.ender !== s.current ? 1 : 0, opponent.eliminated ? 1 : 0, s.players.length / 6,
    s.upgradable ? 1 : 0];
}
export function actionFeatures(s, a, sf = stateFeatures(s)) {
  return [...sf, ...counts(a.remaining).map(n => n / 6), a.points / s.target,
    a.kind === 'bank' ? 1 : 0, a.remaining.length / 6, (s.turnPoints + a.points) / s.target, a.free ? 1 : 0,
    a.kind === 'upgrade' ? 1 : 0, ...Array.from({ length: 6 }, (_, i) => a.upgradeFace === i + 1 ? 1 : 0)];
}
function finiteArray(a, length, label) {
  if (!Array.isArray(a) || a.length !== length || a.some(x => !Number.isFinite(x))) throw Error('Invalid ' + label);
  return Float64Array.from(a);
}
export class MLP {
  constructor(inputSize, hiddenSize, rng) {
    this.inputSize = inputSize;
    this.hiddenSizes = Array.isArray(hiddenSize) ? [...hiddenSize] : [hiddenSize];
    this.hiddenSize = this.hiddenSizes[0];
    this.sizes = [inputSize, ...this.hiddenSizes, 1];
    this.parameterNames = [];
    for (let l = 1; l < this.sizes.length; l++) {
      const previous = this.sizes[l - 1], next = this.sizes[l], scale = Math.sqrt(6 / (previous + next));
      this['w' + l] = Float64Array.from({ length: previous * next }, () => (rng.next() * 2 - 1) * scale);
      this['b' + l] = new Float64Array(next);
      this.parameterNames.push('w' + l, 'b' + l);
    }
    this.t = 0;
    for (const n of this.parameterNames) for (const p of ['g', 'm', 'v']) this[p + n] = new Float64Array(this[n].length);
  }
  forward(x) {
    if (x.length !== this.inputSize) throw Error('Feature shape mismatch');
    const activations = [x];
    for (let l = 1; l < this.sizes.length; l++) {
      const previous = activations[l - 1], h = new Float64Array(this.sizes[l]), output = l === this.sizes.length - 1;
      for (let j = 0; j < h.length; j++) {
        let z = this['b' + l][j];
        for (let i = 0; i < previous.length; i++) z += this['w' + l][j * previous.length + i] * previous[i];
        h[j] = output ? z : Math.tanh(z);
      }
      activations.push(h);
    }
    const y = activations.at(-1)[0];
    if (!Number.isFinite(y)) throw Error('Nonfinite neural output');
    return { x, h: activations[1], activations, y };
  }
  backward(cache, dy) {
    let delta = Float64Array.of(dy);
    for (let l = this.sizes.length - 1; l >= 1; l--) {
      const previous = cache.activations[l - 1], nextDelta = new Float64Array(previous.length);
      for (let j = 0; j < delta.length; j++) {
        this['gb' + l][j] += delta[j];
        for (let i = 0; i < previous.length; i++) {
          this['gw' + l][j * previous.length + i] += delta[j] * previous[i];
          nextDelta[i] += delta[j] * this['w' + l][j * previous.length + i];
        }
      }
      if (l > 1) for (let i = 0; i < previous.length; i++) nextDelta[i] *= 1 - previous[i] ** 2;
      delta = nextDelta;
    }
  }
  update(lr, count, clip = 1) {
    if (!count) return;
    let norm = 0;
    for (const n of this.parameterNames) for (const g of this['g' + n]) norm += (g / count) ** 2;
    const factor = Math.min(1, clip / (Math.sqrt(norm) || 1)) / count;
    this.t++;
    const c1 = 1 - .9 ** this.t, c2 = 1 - .999 ** this.t;
    for (const n of this.parameterNames) for (let i = 0; i < this[n].length; i++) {
      const g = this['g' + n][i] * factor;
      if (!Number.isFinite(g)) throw Error('Nonfinite gradient');
      const m = this['m' + n][i] = .9 * this['m' + n][i] + .1 * g;
      const v = this['v' + n][i] = .999 * this['v' + n][i] + .001 * g * g;
      this[n][i] -= lr * (m / c1) / (Math.sqrt(v / c2) + 1e-8);
      this['g' + n][i] = 0;
    }
  }
  weights() {
    const o = { inputSize: this.inputSize, hiddenSize: this.hiddenSize };
    if (this.hiddenSizes.length > 1) o.hiddenSizes = [...this.hiddenSizes];
    for (const n of this.parameterNames) o[n] = [...this[n]];
    return o;
  }
  optimizer() {
    const o = { t: this.t };
    for (const p of ['g', 'm', 'v']) for (const n of this.parameterNames) o[p + n] = [...this[p + n]];
    return o;
  }
  static load(w, opt = null) {
    const hidden = w.hiddenSizes ?? [w.hiddenSize];
    if (!Number.isInteger(w.inputSize) || w.inputSize < 1 || w.inputSize > 1024 || !Array.isArray(hidden) || hidden.length < 1 || hidden.length > 2 ||
      hidden.some(n => !Number.isInteger(n) || n < 1 || n > 1024) || w.hiddenSize !== hidden[0]) throw Error('Invalid network dimensions');
    const m = Object.create(MLP.prototype);
    m.inputSize = w.inputSize; m.hiddenSize = hidden[0]; m.hiddenSizes = [...hidden]; m.sizes = [w.inputSize, ...hidden, 1]; m.parameterNames = [];
    m.t = opt?.t ?? 0;
    if (!Number.isInteger(m.t) || m.t < 0) throw Error('Invalid optimizer step');
    for (let l = 1; l < m.sizes.length; l++) for (const [n, len] of [['w' + l, m.sizes[l - 1] * m.sizes[l]], ['b' + l, m.sizes[l]]]) {
      m.parameterNames.push(n); m[n] = finiteArray(w[n], len, n);
      for (const p of ['g', 'm', 'v']) m[p + n] = opt ? finiteArray(opt[p + n], len, p + n) : new Float64Array(len);
    }
    return m;
  }
  get parameterCount() { return this.parameterNames.reduce((sum, n) => sum + this[n].length, 0); }
}
export function softmax(logits, temperature = 1) {
  if (!(temperature > 0) || !Number.isFinite(temperature)) throw Error('Temperature must be positive');
  const maximum = Math.max(...logits);
  const exp = logits.map(x => Math.exp((x - maximum) / temperature));
  const sum = exp.reduce((a, b) => a + b, 0);
  return exp.map(x => x / sum);
}
export class NeuralPolicy {
  constructor(rng, hiddenSize = 32) {
    this.policy = new MLP(POLICY_SIZE, hiddenSize, rng); this.value = new MLP(STATE_SIZE, hiddenSize, rng);
  }
  distribution(s, temperature = 1) {
    const actions = legalActions(s), sf = stateFeatures(s);
    if (!actions.length) throw Error('No legal actions');
    const caches = actions.map(a => this.policy.forward(actionFeatures(s, a, sf)));
    const probs = temperature === 0 ? caches.map((_, i) => i === caches.reduce((best, c, idx) => c.y > caches[best].y ? idx : best, 0) ? 1 : 0) :
      softmax(caches.map(c => c.y), temperature);
    return { actions, caches, probs, valueCache: this.value.forward(sf) };
  }
  select(s, rng, { temperature = 0, epsilon = 0 } = {}) {
    if (temperature < 0 || !Number.isFinite(temperature) || epsilon < 0 || epsilon > 1 || !Number.isFinite(epsilon)) throw Error('Invalid exploration controls');
    const d = this.distribution(s, temperature);
    let selected;
    if (epsilon > 0 && rng.next() < epsilon) selected = rng.int(d.actions.length);
    else if (temperature === 0) selected = d.probs.indexOf(1);
    else {
      let u = rng.next(); selected = d.actions.length - 1;
      for (let i = 0; i < d.probs.length; i++) { u -= d.probs[i]; if (u <= 0) { selected = i; break; } }
    }
    return { ...d, selected, action: d.actions[selected] };
  }
  learn(record, reward, entropyCoefficient) {
    const prediction = Math.tanh(record.valueCache.y), advantage = reward - prediction;
    const entropy = -record.probs.reduce((h, p) => h + (p ? p * Math.log(p) : 0), 0);
    for (let i = 0; i < record.probs.length; i++) {
      const p = record.probs[i];
      const gradient = advantage * (p - (i === record.selected ? 1 : 0)) +
        entropyCoefficient * p * ((p ? Math.log(p) : 0) + entropy);
      this.policy.backward(record.caches[i], gradient);
    }
    this.value.backward(record.valueCache, (prediction - reward) * (1 - prediction ** 2));
    return { policy: -advantage * Math.log(Math.max(record.probs[record.selected], 1e-300)),
      value: .5 * (prediction - reward) ** 2, entropy };
  }
  weights() { return { inputSize: POLICY_SIZE, hiddenSize: this.policy.hiddenSize, ...(this.policy.hiddenSizes.length > 1 ? { hiddenSizes: [...this.policy.hiddenSizes] } : {}), policy: this.policy.weights(), value: this.value.weights() }; }
  get parameterCount() { return this.policy.parameterCount + this.value.parameterCount; }
  architecture() { return { policy: [...this.policy.sizes], value: [...this.value.sizes], parameters: this.parameterCount }; }
  optimizer() { return { policy: this.policy.optimizer(), value: this.value.optimizer() }; }
  static load(w, opt = null) {
    const n = Object.create(NeuralPolicy.prototype);
    n.policy = MLP.load(w.policy, opt?.policy); n.value = MLP.load(w.value, opt?.value);
    if (n.policy.inputSize !== POLICY_SIZE || n.value.inputSize !== STATE_SIZE) throw Error('Checkpoint feature dimensions mismatch');
    return n;
  }
}
