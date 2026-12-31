import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { RNG, Simulator, heuristic, RULES_VERSION } from './engine.mjs';
import { NeuralPolicy, FEATURES_VERSION } from './network.mjs';
import { GPUBridge } from './gpu-bridge.mjs';
import { CPUBackend } from './cpu-backend.mjs';
import { EvaluationRound } from './evaluation-round.mjs';
export const FROZEN_OLD_BASELINE = path.join(import.meta.dirname, 'runs/cpu-continuous/snapshots/pre-capacity-experiment-20261003T003937241215Z/champion-full-state.json');
export const TRAINING_TARGETS = Object.freeze([500, 1000, 3000, 10000]);
export const DEFAULTS = Object.freeze({ seed: 42, hidden: 64, hiddenSizes: Object.freeze([64, 64]), targets: TRAINING_TARGETS, frozenBaseline: FROZEN_OLD_BASELINE, batchGames: 8, learningRate: .001,
  entropy: .01, target: 3000, players: 2, upgrades: true, checkpointEvery: 100, evalGames: 100, evalSeed: 90210417,
  maxDecisions: 10000, pastOpponentProbability: .25, keepCheckpoints: 20, intensity: .5, evaluationPerTarget: 0, evaluationEvery: 10000 });
const engineHash = crypto.createHash('sha256').update(fs.readFileSync(new URL('./engine.mjs', import.meta.url))).digest('hex');
export function validateConfig(c) {
  c.hiddenSizes ??= [c.hidden];
  c.targets ??= [c.target];
  if (!Array.isArray(c.hiddenSizes) || !c.hiddenSizes.length || c.hiddenSizes.length > 2 || c.hiddenSizes.some(n => !Number.isSafeInteger(n) || n < 1 || n > 512) || c.hidden !== c.hiddenSizes[0]) throw Error('Invalid hiddenSizes architecture');
  if (!Array.isArray(c.targets) || !c.targets.length || new Set(c.targets).size !== c.targets.length || c.targets.some(n => !Number.isSafeInteger(n) || n < 1)) throw Error('Invalid target distribution');
  if (typeof c.upgrades !== 'boolean') throw Error('Invalid upgrades');
  c.keepCheckpoints ??= DEFAULTS.keepCheckpoints;
  c.intensity ??= DEFAULTS.intensity;
  c.evaluationPerTarget ??= 0; c.evaluationEvery ??= 10000;
  if (!Number.isSafeInteger(c.evaluationPerTarget) || c.evaluationPerTarget < 0 || c.evaluationPerTarget > 100000 || c.evaluationPerTarget && (c.evaluationPerTarget < c.players || c.evaluationPerTarget % c.players) || !Number.isSafeInteger(c.evaluationEvery) || c.evaluationEvery < 1) throw Error('Evaluation per target must be an exact multiple of the player count; evaluation interval must be positive');
  if (!Number.isFinite(c.intensity) || c.intensity < .05 || c.intensity > 1) throw Error('Intensity must be .05..1');
  for (const k of ['seed', 'hidden', 'batchGames', 'target', 'players', 'checkpointEvery', 'evalGames', 'evalSeed', 'maxDecisions', 'keepCheckpoints'])
    if (!Number.isSafeInteger(c[k]) || c[k] < (k === 'seed' || k === 'evalSeed' ? 0 : 1)) throw Error('Invalid ' + k);
  if (c.hidden > 512 || c.batchGames > 1000 || c.evalGames > 100000 || c.maxDecisions > 100000) throw Error('Configuration exceeds practical bounds');
  if (c.players < 2 || c.players > 6) throw Error('Players must be 2..6');
  if (c.evalGames < 2) throw Error('Evaluation needs at least two games');
  if (c.seed > 4294967295 || c.evalSeed > 4294967295) throw Error('Seeds must fit an unsigned 32-bit integer');
  if (!(c.learningRate > 0 && c.learningRate <= 1) || !(c.entropy >= 0 && c.entropy <= 1) ||
    !(c.pastOpponentProbability >= 0 && c.pastOpponentProbability <= 1)) throw Error('Invalid learning/exploration configuration');
}
export function atomicJSON(file, value, exclusive = false) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (exclusive && fs.existsSync(file)) throw Error('Refusing to overwrite checkpoint: ' + file);
  const tmp = file + '.tmp-' + process.pid;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (exclusive) { try { fs.linkSync(tmp, file); } finally { fs.unlinkSync(tmp); } }
  else fs.renameSync(tmp, file);
  const directory = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}
export function readCheckpoint(file) {
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (![2, 3].includes(c.schemaVersion) || !['native-hip', 'cpu-reference'].includes(c.trainingBackend) || c.rulesVersion !== RULES_VERSION || c.featuresVersion !== FEATURES_VERSION || c.engineHash !== engineHash)
    throw Error('Checkpoint rules/feature version differs from this runtime');
  validateConfig(c.config);
  const model = NeuralPolicy.load(c.network, c.optimizer);
  if (JSON.stringify(model.policy.hiddenSizes) !== JSON.stringify(c.config.hiddenSizes) || JSON.stringify(model.value.hiddenSizes) !== JSON.stringify(c.config.hiddenSizes)) throw Error('Checkpoint architecture/config mismatch');
  if (c.schemaVersion === 3 && JSON.stringify(c.architecture) !== JSON.stringify(model.architecture())) throw Error('Checkpoint architecture metadata mismatch');
  if (c.baselines) validateBaselines(c.baselines);
  for (const k of ['games', 'steps', 'pendingGames', 'pendingSteps', 'rngState'])
    if (!Number.isSafeInteger(c[k]) || c[k] < 0) throw Error('Invalid checkpoint ' + k);
  if (!Array.isArray(c.pendingRecords)) throw Error('Checkpoint lacks pending experience records');
  return c;
}
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const deepFreeze = o => { if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };
const scriptedIdentity = Object.freeze({ id: 'scripted-greedy-v1', label: 'Original scripted greedy bot (no upgrades; bank 750 / 300 after 2 zilches)',
  source: 'src/Bot.ts Bot_Player.decide', sourceSha256: '7d09f8cd5a848bfe86fab1de7807a719d903a78ec30d5f3fc0f94d78d3db5745',
  implementationSha256: sha256(heuristic.toString()), engineHash });
export function validateBaselines(b) {
  if (JSON.stringify(b.scripted) !== JSON.stringify(scriptedIdentity)) throw Error('Immutable scripted baseline identity changed');
  if (b.frozen && (b.frozen.identity.networkSha256 !== sha256(JSON.stringify(b.frozen.network)) ||
    b.frozen.identity.parameters !== NeuralPolicy.load(b.frozen.network).parameterCount)) throw Error('Immutable frozen baseline identity changed');
}
export function createBaselines(file) {
  let frozen = null;
  if (file) {
    const bytes = fs.readFileSync(file), c = readCheckpoint(file), model = NeuralPolicy.load(c.network);
    if (model.parameterCount !== 1858 || JSON.stringify(c.config.targets) !== '[3000]') throw Error('Frozen baseline must be the old 1858-parameter model trained at 3000');
    const snapshotSha256 = sha256(bytes);
    if (path.resolve(file) === FROZEN_OLD_BASELINE && snapshotSha256 !== '59253453e05a2080b44824b8930814e25691b67612b71808462ad22157b048ec') throw Error('Protected frozen baseline hash mismatch');
    frozen = { identity: { id: 'frozen-old-best-1858', label: 'Frozen old best network · trained at target 3000',
      source: path.resolve(file), snapshotSha256, networkSha256: sha256(JSON.stringify(c.network)), trainedGames: c.games,
      trainedTargets: [3000], architecture: model.architecture(), parameters: model.parameterCount }, network: c.network };
  }
  return deepFreeze({ scripted: scriptedIdentity, frozen });
}
export function evaluate(candidate, { games = 100, seed = 90210417, target = 3000, maxDecisions = 10000, players = 2, opponent = null,
  temperature = 0, epsilon = 0, upgrades = true } = {}) {
  if (!Number.isSafeInteger(games) || games < 2 || games > 100000) throw Error('Evaluation requires 2..100000 games');
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 4294967295) throw Error('Evaluation seed must be an unsigned 32-bit integer');
  if (!Number.isFinite(temperature) || temperature < 0 || !Number.isFinite(epsilon) || epsilon < 0 || epsilon > 1)
    throw Error('Invalid evaluation exploration controls');
  if (!Number.isInteger(players) || players < 2 || players > 6) throw Error('Evaluation players must be 2..6');
  const actualGames = Math.ceil(games / players) * players;
  let wins = 0, losses = 0, draws = 0, decisions = 0, cappedGames = 0;
  const start = performance.now();
  for (let pair = 0; pair < actualGames / players; pair++) for (let seat = 0; seat < players; seat++) {
    const rng = new RNG((seed + Math.imul(pair + 1, 0x9E3779B1)) >>> 0);
    const game = new Simulator(rng, { target, maxDecisions, players, upgrades });
    while (!game.done) {
      const model = game.current === seat ? candidate : opponent;
      const action = model ? model.select(game, rng, game.current === seat ? { temperature, epsilon } : { temperature: 0 }).action : heuristic(game);
      game.step(action);
    }
    decisions += game.decisions;
    if (game.reason === 'decision-limit') cappedGames++;
    if (game.winner === null) draws++;
    else if (game.winner === seat) wins++;
    else losses++;
  }
  const winRate = (wins + draws / players) / actualGames, independentSeedGroups = actualGames / players;
  // Distribution-free bound on bounded pair scores; handles correlated seat swaps/draws.
  const radius = Math.sqrt(Math.log(2 / .05) / (2 * independentSeedGroups));
  return { games: actualGames, requestedGames: games, independentSeedGroups, independentSeedPairs: players === 2 ? independentSeedGroups : null, players, seed, wins, draws, losses, winRate,
    ciLow: Math.max(0, winRate - radius), ciHigh: Math.min(1, winRate + radius),
    confidence: .95, intervalMethod: 'Hoeffding on independent seeded seat-groups',
    cappedGames, decisions, seconds: (performance.now() - start) / 1000, target, temperature, epsilon };
}
export function evaluateTargets(candidate, { targets = TRAINING_TARGETS, games = 400, ...options } = {}) {
  if (!Number.isSafeInteger(games) || games < 2 || games > 100000 || !Array.isArray(targets) || !targets.length || new Set(targets).size !== targets.length || targets.some(n => !Number.isSafeInteger(n) || n < 1)) throw Error('Invalid stratified evaluation games/targets');
  const players = options.players ?? 2, perTarget = Math.ceil(games / (targets.length * players)) * players;
  const start = performance.now();
  const strata = targets.map(target => evaluate(candidate, { ...options, target, games: perTarget,
    seed: ((options.seed ?? 90210417) ^ Math.imul(target, 0x85EBCA6B)) >>> 0 }));
  const total = strata.reduce((o, e) => { for (const k of ['games', 'wins', 'losses', 'draws', 'decisions', 'cappedGames', 'independentSeedGroups']) o[k] += e[k]; return o; },
    { games: 0, wins: 0, losses: 0, draws: 0, decisions: 0, cappedGames: 0, independentSeedGroups: 0 });
  const winRate = (total.wins + total.draws / players) / total.games;
  const radius = Math.sqrt(Math.log(40) / (2 * total.independentSeedGroups));
  return { ...total, requestedGames: games, players, independentSeedPairs: players === 2 ? total.independentSeedGroups : null,
    seed: options.seed ?? 90210417, targets: [...targets], winRate, ciLow: Math.max(0, winRate - radius), ciHigh: Math.min(1, winRate + radius),
    confidence: .95, intervalMethod: 'Hoeffding on independent seeded seat-groups across targets',
    seconds: (performance.now() - start) / 1000, byTarget: Object.fromEntries(strata.map(e => [e.target, e])) };
}
export function evaluateBaselines(model, baselines, options) {
  validateBaselines(baselines);
  return { scripted: { ...evaluateTargets(model, options), identity: baselines.scripted },
    frozen: baselines.frozen ? { ...evaluateTargets(model, { ...options, opponent: NeuralPolicy.load(baselines.frozen.network) }), identity: baselines.frozen.identity } : null };
}
export function sampleTrainingTarget(config, rng) { return config.targets.length === 1 ? config.targets[0] : config.targets[rng.int(config.targets.length)]; }
export class Trainer {
  constructor({ out, config = {}, resume = null, backend = null, backendFactory = null }) {
    this.out = path.resolve(out); this.lastTrace = null; this.history = []; this.stopRequested = false;
    this.started = performance.now(); this.backendFactory = backendFactory; this.requestedBackend = backend; this.backendInitSeconds = 0; this.selfPlayAndLearningSeconds = 0; this.checkpointSeconds = 0; this.telemetryIOSeconds = 0; this.sessionGames = 0; this.loss = { policy: 0, value: 0, entropy: 0 };
    this.latestEvaluation = null; this.lastCheckpoint = null;
    this.evaluationRound = null; this.evaluationQueue = null; this.lastEvaluationRequest = null; this.evaluationActiveSeconds = 0; this.lastEvaluationSave = -Infinity; this.evaluationHistory = []; this.evaluationWarmupComplete = false; this.evaluationSelfPlaySincePair = 0;
    this.throttleWorkMs = 0; this.throttleSleepMs = 0; this.lastControlsRead = -Infinity;
    if (resume) {
      const c = readCheckpoint(resume);
      const savedBackend = c.trainingBackend === 'native-hip' ? 'gpu' : 'cpu';
      if (backend && backend !== savedBackend) throw Error('Resume must use the saved backend; start a separate run to compare backends.');
      this.requestedBackend = savedBackend; this.config = { ...c.config, ...config };
      this.model = NeuralPolicy.load(c.network, c.optimizer); this.rng = new RNG(c.rngState);
      this.games = c.games; this.steps = c.steps; this.pendingGames = c.pendingGames; this.pendingSteps = c.pendingSteps; this.pendingRecords = c.pendingRecords;
      this.history = c.history ?? []; this.latestEvaluation = c.metadata.evaluation ?? null;
      this.champion = c.champion ?? null;
      this.past = c.pastNetwork ? NeuralPolicy.load(c.pastNetwork) : null;
      this.resumeSource = path.resolve(resume);
      for (const key of ['hidden', 'hiddenSizes', 'seed', 'target', 'targets', 'players', 'upgrades', 'batchGames', 'learningRate', 'entropy', 'pastOpponentProbability', 'frozenBaseline'])
        if (JSON.stringify(this.config[key]) !== JSON.stringify(c.config[key])) throw Error('Resume must preserve architecture, RNG and training configuration: ' + key);
      this.baselines = c.baselines ? deepFreeze(c.baselines) : createBaselines(null);
      this.targetGames = c.targetGames ?? { [c.config.target]: c.games };
      this.savedEvaluationState = c.largeEvaluationState ?? null;
    } else {
      this.config = { ...DEFAULTS, ...config };
      if (config.hidden !== undefined && config.hiddenSizes === undefined) this.config.hiddenSizes = [config.hidden];
      if (config.hiddenSizes !== undefined) this.config.hidden = config.hiddenSizes[0];
      if (config.target !== undefined && config.targets === undefined) this.config.targets = [config.target];
      this.model = new NeuralPolicy(new RNG((this.config.seed ^ 0xA511E9B3) >>> 0), this.config.hiddenSizes);
      this.rng = new RNG(this.config.seed); this.games = 0; this.steps = 0; this.pendingGames = 0; this.pendingSteps = 0; this.pendingRecords = [];
      this.champion = null; this.past = null;
      this.baselines = createBaselines(this.config.frozenBaseline);
      this.targetGames = Object.fromEntries(this.config.targets.map(target => [target, 0]));
    }
    this.requestedBackend ??= 'cpu';
    if (!['gpu', 'cpu'].includes(this.requestedBackend)) throw Error('--backend must be gpu or cpu');
    this.backendFactory ??= this.requestedBackend === 'gpu' ? () => new GPUBridge() : () => new CPUBackend();
    validateConfig(this.config);
    if (this.requestedBackend === 'gpu' && this.config.hiddenSizes.length > 1) throw Error('The deeper model supports CPU training only; use --backend cpu.');
    fs.mkdirSync(this.out, { recursive: true });
    const existing = fs.readdirSync(this.out).filter(n => /^checkpoint-\d+\.json$/.test(n));
    if (!resume && existing.length) throw Error('Output already has checkpoints. Use --resume or a new --out directory.');
    if (resume && existing.some(n => Number(n.match(/\d+/)[0]) > this.games))
      throw Error('Newer checkpoints exist. Resume an older model into a new --out directory to branch.');
    // Preserve a selectable champion when branching into a fresh directory.
    if (resume && this.champion) {
      const source = path.join(path.dirname(path.resolve(resume)), this.champion.checkpoint);
      const destination = path.join(this.out, this.champion.checkpoint);
      if (source !== destination && fs.existsSync(source) && !fs.existsSync(destination))
        fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
    }
    this.lastWrite = 0;
  }
  async episode() {
    // Exactly uniform probability for each target, sampled before dice from the saved training RNG.
    const target = sampleTrainingTarget(this.config, this.rng);
    const game = new Simulator(this.rng, { ...this.config, target }), records = [];
    const usePast = this.past && this.rng.next() < this.config.pastOpponentProbability;
    const pastSeat = usePast ? this.rng.int(this.config.players) : -1;
    while (!game.done) {
      const model = game.current === pastSeat ? this.past : this.model;
      const record = model.select(game, this.rng, { temperature: 1 });
      if (model === this.model) records.push({ ...record, player: game.current });
      game.step(record.action);
    }
    for (const r of records) {
      const reward = game.winner === null ? 0 : game.winner === r.player ? 1 : -1;
      this.pendingRecords.push({ state: [...r.valueCache.x], actions: r.caches.map(c => [...c.x]), selected: r.selected, reward });
    }
    this.steps += game.decisions; this.pendingSteps += records.length;
    this.targetGames[target] = (this.targetGames[target] ?? 0) + 1;
    this.games++; this.sessionGames++; this.pendingGames++;
    if (this.pendingGames >= this.config.batchGames) {
      const result = await this.gpu.train(this.pendingRecords, this.config.learningRate, this.config.entropy);
      this.model = NeuralPolicy.load(result.network, result.optimizer);
      this.loss = result.loss; this.backend = result.backend; this.gpuBatchSeconds = result.gpuBatchSeconds;
      this.pendingGames = 0; this.pendingSteps = 0; this.pendingRecords = [];
    }
    this.lastTrace = { game: this.games, players: game.players, target: game.target, winner: game.winner,
      reason: game.reason, decisions: game.decisions, events: game.trace };
    return game;
  }
  telemetry(status = 'running', includeNetwork = true) {
    const elapsedSeconds = (performance.now() - this.started) / 1000;
    const snap = { schemaVersion: 3, architecture: this.model.architecture(), targetGames: this.targetGames, baselines: { scripted: this.baselines.scripted, frozen: this.baselines.frozen?.identity ?? null }, mode: this.backend?.mode ?? 'GPU training / CPU inference', backend: this.backend, gpuBatchSeconds: this.gpuBatchSeconds, status, games: this.games, steps: this.steps, updates: this.model.policy.t,
      pendingGames: this.pendingGames, continuous: this.continuous, intensity: this.config.intensity, retention: this.retention, gamesPerSecond: this.sessionGames / Math.max(.001, elapsedSeconds),
      elapsedSeconds, timing: { backendInitSeconds: this.backendInitSeconds, selfPlayAndLearningSeconds: this.selfPlayAndLearningSeconds, checkpointAndEvaluationSeconds: this.checkpointSeconds, largeEvaluationSeconds: this.evaluationActiveSeconds, telemetryIOSeconds: this.telemetryIOSeconds, throttleSleepSeconds: this.throttleSleepMs / 1000 }, loss: this.loss, config: this.config, latestEvaluation: this.latestEvaluation,
      history: this.history, largeEvaluation: this.evaluationRound?.progress() ?? null, evaluationError: this.evaluationError ?? null, evaluationHistory: this.evaluationHistory, completedEvaluation: this.evaluationHistory.at(-1) ?? null, evaluationCadence: { phase: this.evaluationWarmupComplete ? 'sparse' : 'fill', selfPlayGamesPerCycle: this.evaluationWarmupComplete ? 100 : 1, evaluationGamesPerCycle: this.evaluationWarmupComplete ? this.config.targets.length * 2 : 1, selfPlayGamesSinceComparison: this.evaluationSelfPlaySincePair }, evaluationQueued: this.evaluationQueue ? { checkpoint: this.evaluationQueue.snapshot.checkpoint, trainedGames: this.evaluationQueue.snapshot.trainedGames, perTarget: this.evaluationQueue.perTarget } : null, checkpoint: this.lastCheckpoint,
      champion: this.champion?.checkpoint ?? null, resumeSource: this.resumeSource ?? null };
    if (includeNetwork) snap.network = this.model.weights();
    return snap;
  }
  publish(status = 'running', force = false) {
    const now = performance.now();
    if (!force && now - this.lastWrite < 250) return;
    this.lastWrite = now;
    const ioStarted = performance.now();
    const snapshot = this.telemetry(status);
    this.history.push({ games: this.games, steps: this.steps, loss: this.loss, gamesPerSecond: snapshot.gamesPerSecond,
      elapsedSeconds: snapshot.elapsedSeconds, winRate: this.latestEvaluation?.baseline?.winRate ?? null,
      evaluation: this.latestEvaluation ? { trainedGames: this.latestEvaluation.trainedGames, baseline: { winRate: this.latestEvaluation.baseline.winRate, ciLow: this.latestEvaluation.baseline.ciLow, ciHigh: this.latestEvaluation.baseline.ciHigh, games: this.latestEvaluation.baseline.games }, baselines: Object.fromEntries(Object.entries(this.latestEvaluation.baselines ?? {}).map(([k, v]) => [k, v ? { winRate: v.winRate, ciLow: v.ciLow, ciHigh: v.ciHigh, games: v.games } : null])) } : null });
    if (this.history.length > 2000) this.history.shift();
    atomicJSON(path.join(this.out, 'telemetry.json'), snapshot);
    this.telemetryIOSeconds += (performance.now() - ioStarted) / 1000;
  }
  checkpointData(evaluation = this.latestEvaluation) {
    const c = this.config;
    return { schemaVersion: 3, architecture: this.model.architecture(), baselines: this.baselines, targetGames: this.targetGames, trainingBackend: this.backend?.backend ?? 'native-hip', backend: this.backend, rulesVersion: RULES_VERSION, featuresVersion: FEATURES_VERSION, engineHash,
      config: c, games: this.games, steps: this.steps, rngState: this.rng.state,
      pendingGames: this.pendingGames, pendingSteps: this.pendingSteps, pendingRecords: this.pendingRecords,
      network: this.model.weights(), optimizer: this.model.optimizer(),
      champion: this.champion, pastNetwork: this.champion?.network ?? null, history: this.history, largeEvaluationState: this.evaluationState(),
      metadata: { createdAt: new Date().toISOString(), games: this.games, steps: this.steps,
        updates: this.model.policy.t, pendingGames: this.pendingGames, evaluation,
        method: 'self-play Monte Carlo actor-critic / ' + (this.backend?.backend === 'cpu-reference' ? 'CPU' : 'HIP') + ' forward-backprop-Adam / CPU inference', mode: this.backend?.mode ?? 'GPU training / CPU inference',
        resumeSource: this.resumeSource ?? null } };
  }
  evaluateCheckpoint(name) {
    const c = this.config; let evaluation = this.latestEvaluation;
      // Fresh deterministic validation streams at each checkpoint, independent
      // of training RNG. Compare both versions against the same baseline seeds.
      const validationSeed = (c.evalSeed ^ Math.imul(this.games, 0x9E3779B1)) >>> 0;
      const baselineOptions = { games: c.evalGames, seed: validationSeed, targets: c.targets, upgrades: c.upgrades, maxDecisions: c.maxDecisions, players: c.players };
      const baselines = c.evaluationPerTarget ? { scripted: { ...evaluateTargets(this.model, baselineOptions), identity: this.baselines.scripted }, frozen: null } : evaluateBaselines(this.model, this.baselines, baselineOptions), baseline = baselines.scripted;
      const championModel = this.champion ? NeuralPolicy.load(this.champion.network) : null;
      const previousChampionBaseline = championModel ? evaluateTargets(championModel, baselineOptions) : null;
      const againstChampion = championModel ? evaluateTargets(this.model, { ...baselineOptions, seed: (validationSeed ^ 0xD1B54A35) >>> 0, opponent: championModel }) : null;
      const promoted = !this.champion || (againstChampion.ciLow > 1 / c.players && baseline.winRate >= previousChampionBaseline.winRate);
      evaluation = { games: baseline.games, trainedGames: this.games, baseline, baselines, previousChampionBaseline, champion: againstChampion, promoted,
        validationSeed, heldOutFromTraining: true, matchedBaselineSeedsAndSeats: true, selectionAdaptive: true,
        comparisonNote: 'Frozen old model trained at 3000; both capacity and target distribution changed. Gains cannot be attributed solely to size.',
        promotionRule: 'scripted baseline mean does not fall on matched fresh seeds; 95% lower bound against prior moving champion exceeds 1/players',
        provisional: !this.champion };
      if (promoted) this.champion = { checkpoint: name, games: this.games, evaluation, network: this.model.weights() };
      this.latestEvaluation = evaluation;
    return evaluation;
  }
  saveCheckpoint({ runEvaluation = true } = {}) {
    const saveStarted = performance.now();
    const name = 'checkpoint-' + String(this.games).padStart(8, '0') + '.json';
    const file = path.join(this.out, name);
    if (fs.existsSync(file)) { this.lastCheckpoint = name; return file; }
    const c = this.config;
    let evaluation = this.latestEvaluation;
    if (runEvaluation) evaluation = this.evaluateCheckpoint(name);
    const checkpoint = this.checkpointData(evaluation);
    atomicJSON(file, checkpoint, true); this.lastCheckpoint = name;
    if (this.champion) {
      atomicJSON(path.join(this.out, 'champion.json'), { checkpoint: this.champion.checkpoint, games: this.champion.games,
        evaluation: this.champion.evaluation, source: this.champion.checkpoint === name ? file : this.resumeSource ?? this.out });
      this.past = NeuralPolicy.load(this.champion.network);
    }
    this.pruneCheckpoints();
    this.checkpointSeconds += (performance.now() - saveStarted) / 1000;
    return file;
  }
  pruneCheckpoints() {
    let pins = {};
    try { pins = JSON.parse(fs.readFileSync(path.join(this.out, 'pins.json'), 'utf8')); } catch {}
    const names = fs.readdirSync(this.out).filter(n => /^checkpoint-\d+\.json$/.test(n)).sort().reverse();
    const retained = new Set([...names.slice(0, this.config.keepCheckpoints), this.champion?.checkpoint,
      this.profileInfo?.initialCheckpoint, ...this.evaluationHistory.map(e => e.checkpoint),
      this.evaluationRound && !this.evaluationRound.complete ? this.evaluationRound.state.snapshot.checkpoint : null, this.evaluationQueue?.snapshot.checkpoint, pins.selected, ...(Array.isArray(pins.checkpoints) ? pins.checkpoints : [])]);
    const removed = [];
    for (const name of names) if (!retained.has(name)) { fs.unlinkSync(path.join(this.out, name)); removed.push(name); }
    this.retention = { limit: this.config.keepCheckpoints, removed, checkpointCount: names.length - removed.length };
  }
  readControls(force = false) {
    const now = performance.now();
    if (!force && now - this.lastControlsRead < 250) return;
    this.lastControlsRead = now;
    try {
      const control = JSON.parse(fs.readFileSync(path.join(this.out, 'control.json'), 'utf8'));
      if (Number.isFinite(control.intensity) && control.intensity >= .05 && control.intensity <= 1)
        this.config.intensity = control.intensity;
    } catch {}
    try {
      const request = JSON.parse(fs.readFileSync(path.join(this.out, 'evaluation-request.json'), 'utf8'));
      if (request.id !== this.lastEvaluationRequest) {
        validateBaselines(request.snapshot.baselines);
        if (JSON.stringify(request.snapshot.baselines) !== JSON.stringify(this.baselines)) throw Error('Evaluation request changed immutable baselines');
        new EvaluationRound(request); // Validate before accepting/coalescing.
        this.evaluationQueue = request; this.lastEvaluationRequest = request.id;
        this.saveEvaluationState(true);
      }
    } catch (e) { if (e.code !== 'ENOENT') this.evaluationError = e.message; }
  }
  evaluationState() { return { schemaVersion: 1, active: this.evaluationRound?.state ?? null, queued: this.evaluationQueue, lastRequestId: this.lastEvaluationRequest, history: this.evaluationHistory, warmupComplete: this.evaluationWarmupComplete, selfPlaySincePair: this.evaluationSelfPlaySincePair }; }
  restoreEvaluationState() {
    let saved = this.savedEvaluationState;
    try { saved = JSON.parse(fs.readFileSync(path.join(this.out, 'evaluation-state.json'), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (saved) {
      if (saved.schemaVersion !== 1) throw Error('Unsupported evaluation state');
      if (saved.active) { validateBaselines(saved.active.snapshot.baselines); if (JSON.stringify(saved.active.snapshot.baselines) !== JSON.stringify(this.baselines)) throw Error('Saved evaluation changed immutable baselines'); this.evaluationRound = new EvaluationRound({ saved: saved.active }); }
      this.evaluationQueue = saved.queued ?? null; this.lastEvaluationRequest = saved.lastRequestId ?? null; this.evaluationHistory = saved.history ?? []; this.evaluationWarmupComplete = saved.warmupComplete ?? Boolean(this.evaluationRound?.state.thresholdReached); this.evaluationSelfPlaySincePair = saved.selfPlaySincePair ?? 0;
    }
  }
  queueEvaluation(file, perTarget = this.config.evaluationPerTarget, seed = null) {
    const bytes = fs.readFileSync(file), c = readCheckpoint(file);
    if (!c.baselines?.frozen) throw Error('Progressive evaluation requires both immutable baselines');
    const snapshot = EvaluationRound.snapshot(c, path.basename(file), sha256(bytes));
    const request = { snapshot, perTarget, seed: seed ?? ((this.config.evalSeed ^ Math.imul(c.games + 1, 0xD1B54A35) ^ 0xA511E9B3) >>> 0), id: crypto.randomUUID() };
    new EvaluationRound(request);
    this.evaluationQueue = request;
    this.saveEvaluationState(true);
  }
  saveEvaluationState(force = false) {
    if (!force && performance.now() - this.lastEvaluationSave < 5000) return;
    this.lastEvaluationSave = performance.now();
    if (this.evaluationRound || this.evaluationQueue) atomicJSON(path.join(this.out, 'evaluation-state.json'), this.evaluationState());
  }
  evaluationStep() {
    if (this.evaluationWarmupComplete) {
      this.evaluationSelfPlaySincePair++;
      if (this.evaluationSelfPlaySincePair < 100) { this.saveEvaluationState(); return; }
    }
    const hasPendingSeats = this.evaluationRound && Object.values(this.evaluationRound.state.baselines).some(b => Object.values(b.byTarget).some(e => e.pendingSeat));
    if (this.evaluationQueue && (!this.evaluationRound || !hasPendingSeats)) {
      if (this.evaluationRound) {
        const result = this.evaluationRound.progress();
        this.evaluationHistory.push(result); this.evaluationHistory = this.evaluationHistory.slice(-20);
        atomicJSON(path.join(this.out, 'evaluations', 'round-' + result.id + '.json'), result);
        const directory = path.join(this.out, 'evaluations');
        const names = fs.readdirSync(directory).filter(n => /^round-.*\.json$/.test(n)).map(n => ({ name: n, time: fs.statSync(path.join(directory, n)).mtimeMs })).sort((a, b) => b.time - a.time);
        for (const { name } of names.slice(20)) fs.unlinkSync(path.join(directory, name));
      }
      this.evaluationRound = new EvaluationRound(this.evaluationQueue); this.evaluationRound.enableStreaming(this.evaluationQueue.perTarget); this.evaluationQueue = null;
      this.saveEvaluationState(true);
    }
    if (!this.evaluationRound) return;
    const start = performance.now(), tests = this.evaluationWarmupComplete ? this.config.targets.length * 2 : 1;
    for (let i = 0; i < tests; i++) this.evaluationRound.stepGame();
    this.evaluationActiveSeconds += (performance.now() - start) / 1000;
    this.evaluationSelfPlaySincePair = 0;
    if (this.evaluationRound.state.thresholdReached) this.evaluationWarmupComplete = true;
    this.saveEvaluationState();
  }
  async throttle(activeMs) {
    this.throttleWorkMs += activeMs;
    this.readControls();
    // Accumulate small games into a short work chunk, avoiding timer rounding
    // per game. Include checkpoint evaluation and telemetry I/O in the budget.
    if (this.config.intensity === 1) { this.throttleWorkMs = 0; return; }
    if (this.throttleWorkMs < 20 || this.stopRequested) return;
    const restingStarted = performance.now();
    while (!this.stopRequested) {
      this.readControls();
      const remaining = this.throttleWorkMs * (1 / this.config.intensity - 1) - (performance.now() - restingStarted);
      if (remaining <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
    }
    this.throttleSleepMs += performance.now() - restingStarted;
    this.throttleWorkMs = 0;
  }
  async run(additionalGames, { continuous = false } = {}) {
    if (!continuous && (!Number.isSafeInteger(additionalGames) || additionalGames < 1)) throw Error('--games must be a positive integer');
    this.continuous = continuous;
    const lock = path.join(this.out, '.trainer.lock');
    try { this.lockFd = fs.openSync(lock, 'wx', 0o600); fs.writeFileSync(this.lockFd, String(process.pid)); }
    catch { throw Error('A trainer lock already exists in this run; stop the existing trainer before resuming.'); }
    atomicJSON(path.join(this.out, 'control.json'), { intensity: this.config.intensity });
    this.gpu = this.backendFactory();
    try {
    const initializationStarted = performance.now();
    const initialized = await this.gpu.initialize(this.model.weights(), this.model.optimizer());
    this.backendInitSeconds = (performance.now() - initializationStarted) / 1000;
    this.backend = initialized.backend;
    this.model = NeuralPolicy.load(initialized.network, initialized.optimizer);
    this.restoreEvaluationState();
    this.lastCheckpoint = 'checkpoint-' + String(this.games).padStart(8, '0') + '.json';
    if (this.games === 0) this.saveCheckpoint();
    else if (!fs.existsSync(path.join(this.out, 'checkpoint-' + String(this.games).padStart(8, '0') + '.json')))
      this.saveCheckpoint({ runEvaluation: false });
    if (continuous && this.config.evaluationPerTarget && !this.evaluationRound && !this.evaluationQueue) this.queueEvaluation(path.join(this.out, this.lastCheckpoint), this.config.evaluationPerTarget);
    this.publish('running', true);
    for (let i = 0; (continuous || i < additionalGames) && !this.stopRequested; i++) {
      const episodeStarted = performance.now();
      await this.episode();
      this.selfPlayAndLearningSeconds += (performance.now() - episodeStarted) / 1000;
      if (this.games % this.config.checkpointEvery === 0) {
        this.saveCheckpoint(); this.publish('running', true);
        process.stdout.write(JSON.stringify({ checkpoint: this.lastCheckpoint, games: this.games, steps: this.steps,
          evaluation: this.latestEvaluation, loss: this.loss }) + '\n');
      }
      this.readControls(); this.evaluationStep(); this.publish();
      await this.throttle(performance.now() - episodeStarted);
      // Allow stop signals and dashboard I/O at each complete game boundary.
      await new Promise(resolve => setImmediate(resolve));
    }
    this.saveEvaluationState(true); this.saveCheckpoint(); this.publish(this.stopRequested ? 'stopped' : 'completed', true);
    return { ...this.telemetry(this.stopRequested ? 'stopped' : 'completed', false), out: this.out };
    } finally { await this.gpu.close(); fs.closeSync(this.lockFd); fs.unlinkSync(lock); }
  }
}
