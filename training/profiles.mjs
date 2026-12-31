import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Trainer, readCheckpoint, atomicJSON, createBaselines, validateBaselines, FROZEN_OLD_BASELINE } from './trainer.mjs';
import { NeuralPolicy } from './network.mjs';
import { CPUBackend } from './cpu-backend.mjs';
import { EvaluationRound } from './evaluation-round.mjs';

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const nameFor = games => 'checkpoint-' + String(games).padStart(8, '0') + '.json';
// Keep the initial untrained result as historical evidence, alongside a bounded
// set of subsequent candidates. Counts from different weights never merge.
function rememberEvaluation(trainer, result) {
  const history = [...trainer.evaluationHistory.filter(e => e.id !== result.id), result];
  const initial = history.find(e => e.trainedGames === 0);
  trainer.evaluationHistory = initial ? [initial, ...history.filter(e => e !== initial).slice(-19)] : history.slice(-20);
}
export const PROFILE_SPECS = Object.freeze([
  { id: 'tiny-500', label: 'Tiny · 500', targets: [500], hiddenSizes: [16], parameters: 930 },
  { id: 'medium-1000-3000', label: 'Medium · 1,000 / 3,000', targets: [1000, 3000], hiddenSizes: [32], parameters: 1858 },
  { id: 'large-10000', label: 'Large · 10,000', targets: [10000], hiddenSizes: [64, 64], parameters: 12034 },
]);
export function prepareProfiles({ out, largeSource, mediumSource = FROZEN_OLD_BASELINE, allrounder, priorEvaluationState }) {
  out = path.resolve(out);
  if (fs.existsSync(path.join(out, 'profiles.json'))) throw Error('Specialist output already exists');
  fs.mkdirSync(out, { recursive: true });
  const immutable = createBaselines(FROZEN_OLD_BASELINE), records = [];
  for (const spec of PROFILE_SPECS) {
    const directory = path.join(out, 'profiles', spec.id);
    let trainer, source = null;
    if (spec.id !== 'tiny-500') {
      const file = spec.id === 'large-10000' ? largeSource : mediumSource, c = readCheckpoint(file);
      if (c.pendingGames || c.pendingRecords.length) throw Error('Fine-tuning requires a protected source at an optimizer batch boundary');
      if (NeuralPolicy.load(c.network).parameterCount !== spec.parameters) throw Error('Specialist source architecture mismatch');
      source = { checkpoint: path.resolve(file), sha256: sha(fs.readFileSync(file)), games: c.games, updates: c.metadata.updates, targets: c.config.targets, targetGames: c.targetGames };
      c.schemaVersion = 3; c.architecture = NeuralPolicy.load(c.network).architecture(); c.baselines = immutable;
      c.config = { ...c.config, targets: spec.targets, target: spec.targets[0], intensity: .5, evaluationPerTarget: 1000, checkpointEvery: 512, evalGames: 100, keepCheckpoints: 20 };
      c.champion = null; c.pastNetwork = null; c.history = []; c.targetGames = Object.fromEntries(spec.targets.map(t => [t, 0]));
      c.largeEvaluationState = null; c.metadata = { ...c.metadata, evaluation: null, createdAt: new Date().toISOString() };
      fs.mkdirSync(directory, { recursive: true });
      const initial = path.join(directory, nameFor(c.games)); atomicJSON(initial, c, true);
      trainer = new Trainer({ out: directory, resume: initial, backend: 'cpu' });
    } else trainer = new Trainer({ out: directory, backend: 'cpu', config: { seed: 1337 ^ 0x1B873593, hiddenSizes: spec.hiddenSizes, targets: spec.targets, intensity: .5, evaluationPerTarget: 1000, checkpointEvery: 512, evalGames: 100 } });
    trainer.champion = { checkpoint: nameFor(trainer.games), games: trainer.games, network: trainer.model.weights(), evaluation: { provisional: true, trainedGames: trainer.games } }; trainer.past = NeuralPolicy.load(trainer.model.weights());
    trainer.profileInfo = { ...spec, baseGames: trainer.games, source };
    trainer.lastCheckpoint = nameFor(trainer.games);
    const initial = trainer.checkpointData(); initial.profileInfo = trainer.profileInfo; initial.trainingBackend = 'cpu-reference';
    atomicJSON(path.join(directory, trainer.lastCheckpoint), initial);
    records.push({ ...spec, directory: path.relative(out, directory), baseGames: trainer.games, initialCheckpoint: trainer.lastCheckpoint, source });
  }
  const reference = readCheckpoint(allrounder);
  const manifest = { schemaVersion: 1, mode: 'specialist-coordinator', createdAt: new Date().toISOString(), intensity: .5,
    profiles: records, routing: { '500': 'tiny-500', '1000': 'medium-1000-3000', '3000': 'medium-1000-3000', '10000': 'large-10000' },
    allrounder: { id: 'allrounder', label: 'Protected allrounder · all targets', checkpoint: path.resolve(allrounder), sha256: sha(fs.readFileSync(allrounder)),
      games: reference.games, parameters: 12034, targets: [500, 1000, 3000, 10000], originalEvaluationState: priorEvaluationState },
    initialCadence: { warmupComplete: Boolean(priorEvaluationState?.warmupComplete), selfPlaySinceCycle: priorEvaluationState?.selfPlaySincePair ?? 0 } };
  atomicJSON(path.join(out, 'profiles.json'), manifest, true); atomicJSON(path.join(out, 'control.json'), { intensity: .5 });
  return manifest;
}

export class ProfileScheduler {
  constructor(out) {
    this.out = path.resolve(out); this.manifest = JSON.parse(fs.readFileSync(path.join(this.out, 'profiles.json')));
    if (this.manifest.schemaVersion !== 1 || JSON.stringify(this.manifest.profiles.map(p => ({ id: p.id, targets: p.targets, parameters: p.parameters }))) !== JSON.stringify(PROFILE_SPECS.map(p => ({ id: p.id, targets: p.targets, parameters: p.parameters })))) throw Error('Specialist profile manifest differs from supported contract');
    let saved = null; try { saved = JSON.parse(fs.readFileSync(path.join(this.out, 'coordinator-state.json'))); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    this.intensity = saved?.intensity ?? .5; this.activeTrainingProfiles = saved?.activeTrainingProfiles ?? this.manifest.profiles.map(p => p.id); this.cursor = saved?.cursor ?? 0; this.games = saved?.games ?? 0;
    this.warmupComplete = saved?.warmupComplete ?? this.manifest.initialCadence.warmupComplete;
    this.selfPlaySinceCycle = saved?.selfPlaySinceCycle ?? this.manifest.initialCadence.selfPlaySinceCycle;
    this.testCursor = saved?.testCursor ?? 0; this.testGames = saved?.testGames ?? 0; this.profileStates = saved?.profiles ?? null; this.lastRequestId = saved?.lastRequestId ?? null; this.lastControlRead = -Infinity;
    this.started = performance.now(); this.sessionGames = 0; this.workMs = 0; this.sleepMs = 0; this.activeMs = 0; this.lastSave = -Infinity; this.lastPublish = -Infinity; this.stopRequested = false;
    this.profiles = this.manifest.profiles.map(spec => {
      const directory = path.join(this.out, spec.directory);
      let resume = path.join(directory, spec.initialCheckpoint);
      if (this.profileStates) { resume = path.join(directory, 'coordinator-resume.json'); atomicJSON(resume, this.profileStates[spec.id]); }
      const trainer = new Trainer({ out: directory, resume, backend: 'cpu' });
      trainer.profileInfo = { ...spec, source: spec.source }; trainer.continuous = true; trainer.lastCheckpoint = nameFor(trainer.games);
      const state = this.profileStates?.[spec.id]?.largeEvaluationState;
      if (state?.active) { trainer.evaluationRound = new EvaluationRound({ saved: state.active }); trainer.evaluationHistory = state.history ?? []; trainer.evaluationQueue = state.queued ?? null; }
      else {
        const c = readCheckpoint(path.join(directory, spec.initialCheckpoint));
        trainer.evaluationRound = new EvaluationRound({ snapshot: EvaluationRound.snapshot(c, spec.initialCheckpoint, sha(fs.readFileSync(path.join(directory, spec.initialCheckpoint)))), perTarget: 1000,
          seed: (90210417 ^ Math.imul(spec.parameters, 0x85EBCA6B)) >>> 0 });
        trainer.evaluationRound.enableStreaming(1000);
      }
      return trainer;
    });
    this.buckets = this.profiles.flatMap((t, profile) => t.config.targets.flatMap(target => ['scripted', 'frozen'].map(baseline => ({ profile, target, baseline }))));
    if (this.buckets.length !== 8) throw Error('Specialist evaluation must have exactly eight target/baseline buckets');
  }
  readIntensity() {
    if (performance.now() - this.lastControlRead < 250) return; this.lastControlRead = performance.now();
    try { const c = JSON.parse(fs.readFileSync(path.join(this.out, 'control.json'))); if (Array.isArray(c.trainingProfiles) && c.trainingProfiles.length && new Set(c.trainingProfiles).size === c.trainingProfiles.length && c.trainingProfiles.every(id => this.profiles.some(t => t.profileInfo.id === id))) this.activeTrainingProfiles = c.trainingProfiles; if (Number.isFinite(c.intensity) && c.intensity >= .05 && c.intensity <= 1) this.intensity = c.intensity; } catch {}
    for (const t of this.profiles) { t.config.intensity = this.intensity; t.profileInfo.trainingEnabled = this.activeTrainingProfiles.includes(t.profileInfo.id); }
    try {
      const request = JSON.parse(fs.readFileSync(path.join(this.out, 'evaluation-request.json')));
      if (request.id !== this.lastRequestId) {
        const t = this.profiles.find(p => p.profileInfo.id === request.profileId);
        if (!t || JSON.stringify(request.snapshot.config.targets) !== JSON.stringify(t.config.targets)) throw Error('Candidate evaluation must match its specialist target set');
        validateBaselines(request.snapshot.baselines);
        if (JSON.stringify(request.snapshot.baselines) !== JSON.stringify(t.baselines)) throw Error('Immutable specialist baseline changed');
        new EvaluationRound(request); t.evaluationQueue = request; this.lastRequestId = request.id;
      }
    } catch (e) { if (e.code !== 'ENOENT') this.error = e.message; }
  }
  evaluateSlot() {
    const bucket = this.buckets[this.testCursor++ % this.buckets.length], t = this.profiles[bucket.profile];
    if (t.evaluationQueue && bucket.target === t.config.targets[0] && bucket.baseline === 'scripted' && !Object.values(t.evaluationRound.state.baselines).some(b => Object.values(b.byTarget).some(e => e.pendingSeat))) {
      rememberEvaluation(t, t.evaluationRound.progress());
      t.evaluationRound = new EvaluationRound(t.evaluationQueue); t.evaluationRound.enableStreaming(t.evaluationQueue.perTarget); t.evaluationQueue = null;
    }
    const result = t.evaluationRound.stepGame();
    if (result.target !== bucket.target || result.baseline !== bucket.baseline) throw Error('Specialist test cursor lost target/baseline order');
    this.testGames++;
  }
  async step() {
    const training = this.profiles.filter(t => this.activeTrainingProfiles.includes(t.profileInfo.id));
    if (!training.length) throw Error('No active training profile');
    const t = training[this.cursor++ % training.length], start = performance.now();
    await t.episode(); t.selfPlayAndLearningSeconds += (performance.now() - start) / 1000; this.games++; this.sessionGames++;
    if ((t.games - t.profileInfo.baseGames) % t.config.checkpointEvery === 0) { t.evaluateCheckpoint(nameFor(t.games)); if (t.champion) t.past = NeuralPolicy.load(t.champion.network); this.forceSave = true; }
    if (this.warmupComplete) { if (++this.selfPlaySinceCycle === 100) { for (let i = 0; i < 8; i++) this.evaluateSlot(); this.selfPlaySinceCycle = 0; } }
    else {
      this.evaluateSlot();
      if (this.profiles.every(p => p.evaluationRound.state.thresholdReached)) { this.warmupComplete = true; this.selfPlaySinceCycle = 0; }
    }
  }
  fullState() {
    return { schemaVersion: 1, mode: 'specialist-coordinator', activeTrainingProfiles: this.activeTrainingProfiles, intensity: this.intensity, cursor: this.cursor, games: this.games, warmupComplete: this.warmupComplete,
      selfPlaySinceCycle: this.selfPlaySinceCycle, testCursor: this.testCursor, testGames: this.testGames,
      lastRequestId: this.lastRequestId, profiles: Object.fromEntries(this.profiles.map(t => { const c = t.checkpointData(); c.profileInfo = t.profileInfo; return [t.profileInfo.id, c]; })) };
  }
  refreshEvaluationCandidates() {
    let changed = false;
    for (const t of this.profiles) {
      // Frozen profiles and explicit pending requests stay untouched. Finish the
      // current version's threshold before measuring a newer trained version.
      if (!this.activeTrainingProfiles.includes(t.profileInfo.id) || t.evaluationQueue ||
          !t.evaluationRound.state.thresholdReached || t.games <= t.evaluationRound.state.snapshot.trainedGames) continue;
      const file = path.join(t.out, t.lastCheckpoint), bytes = fs.readFileSync(file), checkpoint = readCheckpoint(file);
      if (checkpoint.games <= t.evaluationRound.state.snapshot.trainedGames) continue;
      if (checkpoint.games !== t.games || JSON.stringify(checkpoint.config.targets) !== JSON.stringify(t.config.targets) ||
          JSON.stringify(checkpoint.baselines) !== JSON.stringify(t.baselines)) throw Error('Automatic candidate differs from the durable specialist state');
      const snapshot = EvaluationRound.snapshot(checkpoint, t.lastCheckpoint, sha(bytes));
      t.evaluationQueue = { snapshot, perTarget: 1000, automatic: true,
        id: `auto-${t.profileInfo.id}-${checkpoint.games}-${snapshot.networkSha256.slice(0, 16)}`,
        seed: (t.config.evalSeed ^ Math.imul(checkpoint.games, 0xD1B54A35) ^ 0xA24BAED5) >>> 0 };
      changed = true;
    }
    return changed;
  }
  save(force = false) {
    if (!force && performance.now() - this.lastSave < 5000) return;
    // One atomic full coordinator state is the authoritative resume point, before
    // writing selectable per-profile snapshots. A crash never mixes profile RNGs.
    atomicJSON(path.join(this.out, 'coordinator-state.json'), this.fullState()); this.lastSave = performance.now();
    for (const t of this.profiles) t.saveCheckpoint({ runEvaluation: false });
    // Only queue snapshots after their exact bytes are durable. Persist the
    // queue too, so restart never silently chooses different candidate weights.
    if (this.refreshEvaluationCandidates()) atomicJSON(path.join(this.out, 'coordinator-state.json'), this.fullState());
  }
  publish(status = 'running', force = false) {
    if (!force && performance.now() - this.lastPublish < 500) return;
    this.lastPublish = performance.now();
    const elapsed = (performance.now() - this.started) / 1000;
    for (const t of this.profiles) {
      const snap = t.telemetry(status, false); t.history.push({ games: t.games, loss: t.loss, elapsedSeconds: snap.elapsedSeconds });
      if (t.history.length > 2000) t.history.shift();
    }
    const profiles = Object.fromEntries(this.profiles.map(t => [t.profileInfo.id, { ...t.telemetry(status), profileInfo: t.profileInfo, fineTunedGames: t.games - t.profileInfo.baseGames,
      evaluationRefresh: { automatic: this.activeTrainingProfiles.includes(t.profileInfo.id), perTarget: 1000,
        policy: 'A new durable trained checkpoint is queued after every candidate reaches 1,000 games per target/baseline; switches finish pending seat pairs. The shared cadence continues.' } }]));
    atomicJSON(path.join(this.out, 'telemetry.json'), { schemaVersion: 3, mode: 'specialist-coordinator', status, intensity: this.intensity, games: this.games,
      elapsedSeconds: elapsed, gamesPerSecond: this.sessionGames / Math.max(.001, elapsed), profiles, allrounder: this.manifest.allrounder,
      evaluationError: this.error ?? null, evaluationCadence: { phase: this.warmupComplete ? 'sparse' : 'fill', selfPlayGamesPerCycle: this.warmupComplete ? 100 : 1, evaluationGamesPerCycle: this.warmupComplete ? 8 : 1, selfPlayGamesSinceComparison: this.selfPlaySinceCycle },
      scheduler: { profiles: this.profiles.length, trainingProfiles: [...this.activeTrainingProfiles], cursor: this.cursor, testCursor: this.testCursor, testGames: this.testGames, aggregateIntensity: this.intensity,
        activeSeconds: this.activeMs / 1000, throttleSleepSeconds: this.sleepMs / 1000, dutyFraction: this.activeMs / Math.max(1, performance.now() - this.started) } });
  }
  async throttle(activeMs) {
    this.activeMs += activeMs; this.workMs += activeMs; this.readIntensity();
    if (this.intensity === 1 || this.stopRequested) { this.workMs = 0; return; }
    if (this.workMs < 20) return;
    const start = performance.now();
    while (!this.stopRequested) { this.readIntensity(); const remaining = this.workMs * (1 / this.intensity - 1) - (performance.now() - start); if (remaining <= 0) break; await new Promise(r => setTimeout(r, Math.min(50, remaining))); }
    this.sleepMs += performance.now() - start; this.workMs = 0;
  }
  async initialize() {
    this.locks = [];
    try {
      for (const directory of [this.out, ...this.profiles.map(t => t.out)]) {
        const file = path.join(directory, '.trainer.lock'), fd = fs.openSync(file, 'wx', 0o600); fs.writeFileSync(fd, String(process.pid)); this.locks.push({ file, fd });
      }
      for (const t of this.profiles) {
        t.gpu = new CPUBackend(); const initial = await t.gpu.initialize(t.model.weights(), t.model.optimizer());
        t.model = NeuralPolicy.load(initial.network, initial.optimizer); t.backend = initial.backend;
      }
    } catch (error) { await this.close(); throw error; }
  }
  async close() { for (const t of this.profiles) if (t.gpu) await t.gpu.close(); for (const { file, fd } of this.locks ?? []) { fs.closeSync(fd); fs.unlinkSync(file); } this.locks = []; }
  async run({ games = Infinity } = {}) {
    await this.initialize(); this.readIntensity(); this.save(true); this.publish('running', true);
    try {
      for (let i = 0; i < games && !this.stopRequested; i++) {
        const start = performance.now(); await this.step(); this.save(Boolean(this.forceSave)); this.forceSave = false; this.publish(); await this.throttle(performance.now() - start); await new Promise(r => setImmediate(r));
      }
      this.save(true); this.publish(this.stopRequested ? 'stopped' : 'completed', true); return this.fullState();
    } finally { await this.close(); }
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), out = args[args.indexOf('--out') + 1];
  if (!out || !args.includes('--out')) throw Error('--out is required');
  const scheduler = new ProfileScheduler(out);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { scheduler.stopRequested = true; });
  const n = args.indexOf('--games'); await scheduler.run({ games: n < 0 ? Infinity : Number(args[n + 1]) });
}
