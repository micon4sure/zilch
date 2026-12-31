import crypto from 'node:crypto';
import { RNG, Simulator, heuristic } from './engine.mjs';
import { NeuralPolicy } from './network.mjs';

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const empty = target => ({ target, games: 0, wins: 0, draws: 0, losses: 0, decisions: 0, independentSeedGroups: 0 });

// One immutable candidate, both immutable opponents, the same independent dice
// seeds and all seats. Commit an entire matched group before exposing its counts.
export class EvaluationRound {
  constructor({ snapshot, perTarget = 10000, seed = 1873910321, id = crypto.randomUUID(), saved = null }) {
    this.state = saved ?? { schemaVersion: 1, id, snapshot, perTarget, seed, startedAt: now(), updatedAt: now(), completedAt: null,
      status: 'partial', cursor: 0, attempts: Object.fromEntries(snapshot.config.targets.map(t => [t, 0])),
      rejectedCappedGroups: 0, activeSeconds: 0, baselines: Object.fromEntries(['scripted', 'frozen'].map(k => [k,
        { identity: k === 'scripted' ? snapshot.baselines.scripted : snapshot.baselines.frozen?.identity,
          byTarget: Object.fromEntries(snapshot.config.targets.map(t => [t, empty(t)])) }])) };
    const s = this.state, c = s.snapshot.config;
    if (!Number.isSafeInteger(s.cursor) || s.cursor < 0 || !['partial', 'complete', 'qualified'].includes(s.status) || !Number.isFinite(s.activeSeconds) || s.activeSeconds < 0) throw Error('Invalid saved evaluation progress');
    if (s.schemaVersion !== 1 || !Number.isSafeInteger(s.perTarget) || s.perTarget < c.players || s.perTarget > 100000 || s.perTarget % c.players ||
        !Number.isSafeInteger(s.seed) || s.seed < 0 || s.seed > 4294967295 || !Array.isArray(c.targets) || !c.targets.length ||
        new Set(c.targets).size !== c.targets.length || c.targets.some(t => !Number.isSafeInteger(t) || t < 1) ||
        !Number.isSafeInteger(c.players) || c.players < 2 || c.players > 6 || !Number.isSafeInteger(c.maxDecisions) || c.maxDecisions < 1)
      throw Error('Invalid exact per-target evaluation schedule');
    if (!s.snapshot.baselines.frozen || s.snapshot.baselines.frozen.identity.networkSha256 !== hash(JSON.stringify(s.snapshot.baselines.frozen.network)) ||
        s.snapshot.baselines.scripted.implementationSha256 !== hash(heuristic.toString())) throw Error('Evaluation baseline identity changed');
    if (s.snapshot.networkSha256 !== hash(JSON.stringify(s.snapshot.network))) throw Error('Frozen evaluated model changed');
    this.candidate = NeuralPolicy.load(s.snapshot.network);
    this.opponent = NeuralPolicy.load(s.snapshot.baselines.frozen.network);
    for (const target of c.targets) {
      const a = s.baselines.scripted.byTarget[target], b = s.baselines.frozen.byTarget[target];
      for (const e of [a, b]) if (!e || ['games', 'wins', 'draws', 'losses', 'decisions', 'independentSeedGroups'].some(k => !Number.isSafeInteger(e[k]) || e[k] < 0) ||
          e.games !== e.wins + e.draws + e.losses || e.games !== e.independentSeedGroups * c.players + (s.streaming ? e.pendingSeat?.games ?? 0 : 0) || !s.streaming && e.games > Math.max(s.perTarget, s.originalPerTarget ?? s.perTarget)) throw Error('Invalid saved evaluation counts');
      if (Math.abs(a.games - b.games) > (s.streaming || s.comparisonCursor !== undefined ? c.players : 0) || !Number.isSafeInteger(s.attempts[target]) || s.attempts[target] < Math.max(a.independentSeedGroups, b.independentSeedGroups)) throw Error('Saved evaluation lost matched groups');
    }
    if (s.status === 'complete' && c.targets.some(t => s.baselines.scripted.byTarget[t].games < s.perTarget)) throw Error('Incomplete evaluation labeled complete');
  }
  static snapshot(checkpoint, filename, checkpointSha256) {
    return { checkpoint: filename, checkpointSha256, checkpointCreatedAt: checkpoint.metadata.createdAt,
      trainedGames: checkpoint.games, architecture: checkpoint.architecture ?? NeuralPolicy.load(checkpoint.network).architecture(),
      config: structuredClone(checkpoint.config), baselines: structuredClone(checkpoint.baselines),
      network: structuredClone(checkpoint.network), networkSha256: hash(JSON.stringify(checkpoint.network)) };
  }
  setQuota(perTarget) {
    const s = this.state, players = s.snapshot.config.players;
    if (!Number.isSafeInteger(perTarget) || perTarget < players || perTarget > 100000 || perTarget % players) throw Error('Invalid exact per-target quota');
    if (s.perTarget !== perTarget) {
      s.originalPerTarget ??= s.perTarget;
      s.quotaHistory ??= []; s.quotaHistory.push({ from: s.perTarget, to: perTarget, changedAt: now() });
      s.perTarget = perTarget; s.updatedAt = now();
    }
    if (s.snapshot.config.targets.every(t => ['scripted', 'frozen'].every(k => s.baselines[k].byTarget[t].games >= perTarget))) { s.status = 'complete'; s.completedAt ??= now(); }
    return this.progress();
  }
  stepComparison() {
    if (this.complete) return false;
    const start = performance.now(), s = this.state, c = s.snapshot.config;
    s.comparisonCursor ??= s.cursor * 2;
    let target, key;
    for (let i = 0; i < c.targets.length * 2; i++) {
      const index = s.comparisonCursor++ % (c.targets.length * 2);
      const t = c.targets[Math.floor(index / 2)], k = index % 2 ? 'frozen' : 'scripted';
      if (s.baselines[k].byTarget[t].games < s.perTarget) { target = t; key = k; break; }
    }
    if (target === undefined) throw Error('Evaluation comparison cursor exceeded quota');
    const result = empty(target), group = s.baselines[key].byTarget[target].independentSeedGroups;
    const seed = (((s.seed ^ Math.imul(target, 0x85EBCA6B)) >>> 0) + Math.imul(group + 1, 0x9E3779B1)) >>> 0;
    for (let seat = 0; seat < c.players; seat++) {
      const rng = new RNG(seed), game = new Simulator(rng, { target, players: c.players, upgrades: c.upgrades, maxDecisions: c.maxDecisions });
      while (!game.done) {
        const model = game.current === seat ? this.candidate : key === 'frozen' ? this.opponent : null;
        game.step(model ? model.select(game, rng, { temperature: 0, epsilon: 0 }).action : heuristic(game));
      }
      if (game.reason === 'decision-limit') throw Error('A sparse paired comparison reached the decision limit; no capped samples were added');
      result.games++; result.decisions += game.decisions;
      if (game.winner === null) result.draws++; else if (game.winner === seat) result.wins++; else result.losses++;
    }
    const e = s.baselines[key].byTarget[target];
    for (const k of ['games', 'wins', 'draws', 'losses', 'decisions']) e[k] += result[k];
    e.independentSeedGroups++; s.attempts[target] = Math.max(s.attempts[target], e.independentSeedGroups);
    s.activeSeconds += (performance.now() - start) / 1000; s.updatedAt = now();
    if (c.targets.every(t => ['scripted', 'frozen'].every(k => s.baselines[k].byTarget[t].games >= s.perTarget))) { s.status = 'complete'; s.completedAt = now(); }
    return true;
  }
  enableStreaming(threshold = 1000) {
    this.setQuota(threshold);
    const s = this.state;
    s.streaming = true; s.streamCursor ??= (s.cursor % s.snapshot.config.targets.length) * 2;
    s.thresholdReached = s.snapshot.config.targets.every(t => ['scripted', 'frozen'].every(k => s.baselines[k].byTarget[t].games >= threshold));
    s.status = s.thresholdReached ? 'qualified' : 'partial';
    if (s.thresholdReached) s.thresholdReachedAt ??= now();
    s.completedAt = null;
    return this.progress();
  }
  stepGame() {
    const start = performance.now(), s = this.state, c = s.snapshot.config;
    if (!s.streaming) throw Error('Enable streaming before scheduling individual test games');
    const index = s.streamCursor++ % (c.targets.length * 2), target = c.targets[Math.floor(index / 2)], key = index % 2 ? 'frozen' : 'scripted';
    const e = s.baselines[key].byTarget[target], seat = e.pendingSeat?.games ?? 0;
    const diceSeed = e.pendingSeat?.diceSeed ?? ((((s.seed ^ Math.imul(target, 0x85EBCA6B)) >>> 0) + Math.imul(e.independentSeedGroups + 1, 0x9E3779B1)) >>> 0);
    const rng = new RNG(diceSeed), game = new Simulator(rng, { target, players: c.players, upgrades: c.upgrades, maxDecisions: c.maxDecisions });
    while (!game.done) {
      const model = game.current === seat ? this.candidate : key === 'frozen' ? this.opponent : null;
      game.step(model ? model.select(game, rng, { temperature: 0, epsilon: 0 }).action : heuristic(game));
    }
    if (game.reason === 'decision-limit') throw Error('Streaming test reached the decision limit; no incomplete game was counted');
    const outcome = game.winner === null ? 'draws' : game.winner === seat ? 'wins' : 'losses';
    e.games++; e[outcome]++; e.decisions += game.decisions;
    e.pendingSeat ??= { games: 0, wins: 0, draws: 0, losses: 0, diceSeed };
    e.pendingSeat.games++; e.pendingSeat[outcome]++;
    if (e.pendingSeat.games === c.players) { delete e.pendingSeat; e.independentSeedGroups++; s.attempts[target] = Math.max(s.attempts[target], e.independentSeedGroups); }
    s.activeSeconds += (performance.now() - start) / 1000; s.updatedAt = now();
    s.thresholdReached = c.targets.every(t => ['scripted', 'frozen'].every(k => s.baselines[k].byTarget[t].games >= s.perTarget));
    s.status = s.thresholdReached ? 'qualified' : 'partial';
    if (s.thresholdReached) s.thresholdReachedAt ??= now();
    return { target, baseline: key, seat, seed: diceSeed };
  }
  get complete() { return !this.state.streaming && this.state.status === 'complete'; }
  step() {
    if (this.complete) return false;
    const start = performance.now(), s = this.state, c = s.snapshot.config;
    let target;
    for (let i = 0; i < c.targets.length; i++) {
      const t = c.targets[s.cursor++ % c.targets.length];
      if (s.baselines.scripted.byTarget[t].games < s.perTarget) { target = t; break; }
    }
    if (target === undefined) throw Error('Evaluation cursor exceeded quota');
    const group = s.attempts[target]++, targetSeed = (s.seed ^ Math.imul(target, 0x85EBCA6B)) >>> 0;
    const diceSeed = (targetSeed + Math.imul(group + 1, 0x9E3779B1)) >>> 0;
    const results = {};
    let capped = false;
    for (const key of ['scripted', 'frozen']) {
      const result = empty(target);
      for (let seat = 0; seat < c.players; seat++) {
        const rng = new RNG(diceSeed), game = new Simulator(rng, { target, players: c.players, upgrades: c.upgrades, maxDecisions: c.maxDecisions });
        while (!game.done) {
          const model = game.current === seat ? this.candidate : key === 'frozen' ? this.opponent : null;
          game.step(model ? model.select(game, rng, { temperature: 0, epsilon: 0 }).action : heuristic(game));
        }
        capped ||= game.reason === 'decision-limit';
        result.games++; result.decisions += game.decisions;
        if (game.winner === null) result.draws++;
        else if (game.winner === seat) result.wins++;
        else result.losses++;
      }
      results[key] = result;
    }
    if (capped) {
      s.rejectedCappedGroups++;
      if (s.rejectedCappedGroups > 100) throw Error('Too many capped evaluation groups; no capped games were counted toward the completed quota');
    } else for (const key of ['scripted', 'frozen']) {
      const result = s.baselines[key].byTarget[target];
      for (const k of ['games', 'wins', 'draws', 'losses', 'decisions']) result[k] += results[key][k];
      result.independentSeedGroups++;
    }
    s.activeSeconds += (performance.now() - start) / 1000;
    s.updatedAt = now();
    if (c.targets.every(t => s.baselines.scripted.byTarget[t].games >= s.perTarget)) { s.status = 'complete'; s.completedAt = now(); }
    return true;
  }
  progress() {
    const s = this.state, players = s.snapshot.config.players;
    const summarize = e => {
      const n = e.independentSeedGroups, pairedGames = n * players, winRate = pairedGames ? ((e.wins - (e.pendingSeat?.wins ?? 0)) + (e.draws - (e.pendingSeat?.draws ?? 0)) / players) / pairedGames : null;
      // Partial results are watched repeatedly: union-bound Hoeffding over every
      // group count gives an anytime-valid interval. At the declared final quota
      // use the ordinary fixed-horizon paired bound, never a binomial game CI.
      const radius = n ? Math.sqrt(Math.log(this.complete && !s.quotaHistory?.length ? 40 : 40 * n * (n + 1)) / (2 * n)) : 1;
      return { ...e, pairedGames, pendingSeatGames: e.games - pairedGames, players, independentSeedPairs: players === 2 ? n : null, winRate,
        ciLow: winRate === null ? null : Math.max(0, winRate - radius), ciHigh: winRate === null ? null : Math.min(1, winRate + radius),
        confidence: .95, intervalMethod: this.complete && !s.quotaHistory?.length ? 'Fixed-horizon Hoeffding on independent seeded seat-groups' : 'Anytime-valid union-bound Hoeffding on independent seeded seat-groups',
        status: s.streaming ? s.status : this.complete ? 'complete' : 'partial' };
    };
    const baselines = Object.fromEntries(Object.entries(s.baselines).map(([key, b]) => {
      const total = Object.values(b.byTarget).reduce((a, e) => { for (const k of ['games', 'wins', 'draws', 'losses', 'decisions', 'independentSeedGroups']) a[k] += e[k]; for (const k of ['games', 'wins', 'draws', 'losses']) a.pendingSeat[k] += e.pendingSeat?.[k] ?? 0; return a; }, { ...empty(null), pendingSeat: { games: 0, wins: 0, draws: 0, losses: 0 } });
      return [key, { ...summarize(total), identity: b.identity, requestedGames: s.perTarget * s.snapshot.config.targets.length,
        byTarget: Object.fromEntries(Object.entries(b.byTarget).map(([t, e]) => [t, { ...summarize(e), requestedGames: s.perTarget }])) }];
    }));
    const games = baselines.scripted.games + baselines.frozen.games;
    return { id: s.id, status: s.status, checkpoint: s.snapshot.checkpoint, checkpointSha256: s.snapshot.checkpointSha256,
      networkSha256: s.snapshot.networkSha256, checkpointCreatedAt: s.snapshot.checkpointCreatedAt, architecture: s.snapshot.architecture,
      trainedGames: s.snapshot.trainedGames, startedAt: s.startedAt, updatedAt: s.updatedAt, completedAt: s.completedAt,
      perTarget: s.perTarget, streaming: Boolean(s.streaming), thresholdReached: Boolean(s.thresholdReached), thresholdReachedAt: s.thresholdReachedAt ?? null, quotaHistory: s.quotaHistory ?? [], games, requestedGames: s.perTarget * s.snapshot.config.targets.length * 2,
      activeSeconds: s.activeSeconds, activeGamesPerSecond: games / Math.max(.001, s.activeSeconds),
      seed: s.seed, baselines, heldOutFromTraining: true, matchedBaselineSeedsAndSeats: true, frozenEvaluatedCheckpoint: true,
      rejectedCappedGroups: s.rejectedCappedGroups,
      comparisonNote: 'Frozen old model trained at 3000; capacity and target distribution both changed. Gains cannot be attributed solely to size.' };
  }
}
