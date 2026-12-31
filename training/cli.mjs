import fs from 'node:fs';
import crypto from 'node:crypto';
import { EvaluationRound } from './evaluation-round.mjs';
import path from 'node:path';
import { RNG } from './engine.mjs';
import { NeuralPolicy } from './network.mjs';
import { Trainer, DEFAULTS, readCheckpoint, evaluate, evaluateTargets, evaluateBaselines, atomicJSON } from './trainer.mjs';
function parse(args) {
  const o = {};
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) throw Error('Expected --option');
    const name = args[i].slice(2);
    if (name === 'help' || name === 'continuous') { o[name] = true; continue; }
    if (!args[i + 1] || args[i + 1].startsWith('--')) throw Error('Missing value for --' + name);
    o[name] = args[++i];
  }
  return o;
}
const help = `CPU training / CPU inference for Zilch; optional verified HIP GPU training.
bun cli.mjs train --out runs/demo --games 100 --seed 42 --checkpoint-every 25 --eval-games 40
bun cli.mjs train --out runs/demo --resume runs/demo/checkpoint-00000100.json --games 1000
bun cli.mjs evaluate --checkpoint PATH --games 400 --seed 7819301
bun cli.mjs infer --checkpoint PATH --state state.json --temperature 0 --epsilon 0
train --games counts ADDITIONAL games; finite by default. --continuous runs until pause/stop. --backend cpu|gpu explicitly selects training; default cpu. Earlier checkpoints can branch into a NEW --out.
Options: --hidden-sizes 64,64 --targets 500,1000,3000,10000 (equal per-game probability)
         --frozen-baseline PATH (protected old 1858-parameter champion)
         --hidden 32 (legacy single-hidden model) --batch-games 8 --learning-rate .001 --entropy .01 --target 3000 --players 2
         --keep-checkpoints 20 --continuous --backend gpu|cpu
         --intensity .5 (5%..100% work duty cycle; live dashboard adjustment)
         --evaluation-per-target 1000 (alternate until quota, then 100 self-play games per paired comparison)
         --eval-seed 90210417 --max-decisions 10000 --past-opponent-probability .25
SIGTERM/SIGINT stops at a game boundary and saves RNG, Adam and pending experience records.
Dashboard: bun serve.mjs --out runs/dashboard --port 8765`;
async function main() {
  const [command, ...args] = process.argv.slice(2), o = parse(args);
  if (!command || o.help || command === '--help') { console.log(help); return; }
  const numeric = name => o[name] === undefined ? undefined : Number(o[name]);
  if (command === 'train') {
    const config = {};
    const map = { seed: 'seed', hidden: 'hidden', 'batch-games': 'batchGames', 'learning-rate': 'learningRate', entropy: 'entropy',
      target: 'target', players: 'players', 'checkpoint-every': 'checkpointEvery', 'eval-games': 'evalGames', 'eval-seed': 'evalSeed',
      'max-decisions': 'maxDecisions', 'past-opponent-probability': 'pastOpponentProbability', 'keep-checkpoints': 'keepCheckpoints', intensity: 'intensity', 'evaluation-per-target': 'evaluationPerTarget', 'evaluation-every': 'evaluationEvery' };
    for (const [flag, key] of Object.entries(map)) if (o[flag] !== undefined) config[key] = numeric(flag);
    if (o['hidden-sizes']) config.hiddenSizes = o['hidden-sizes'].split(',').map(Number);
    if (o.targets) config.targets = o.targets.split(',').map(Number);
    if (o['frozen-baseline']) config.frozenBaseline = path.resolve(o['frozen-baseline']);
    const trainer = new Trainer({ out: o.out ?? path.join('runs', 'demo'), config, resume: o.resume, backend: o.backend });
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { trainer.stopRequested = true; });
    if (o.continuous && o.games) throw Error('Use --continuous or --games, not both.');
    const summary = await trainer.run(numeric('games') ?? 100, { continuous: Boolean(o.continuous) });
    const { trace, history, ...compact } = summary;
    console.log(JSON.stringify(compact));
  } else if (command === 'evaluate-round') {
    if (!o.checkpoint || !o.out) throw Error('--checkpoint and --out are required');
    const out = path.resolve(o.out), source = readCheckpoint(o.checkpoint);
    const snapshot = EvaluationRound.snapshot(source, path.basename(o.checkpoint), crypto.createHash('sha256').update(fs.readFileSync(o.checkpoint)).digest('hex'));
    let round = new EvaluationRound({ snapshot, perTarget: numeric('per-target') ?? 1000, seed: numeric('seed') ?? 1873910321 });
    let stop = false, intensity = numeric('intensity') ?? .5;
    if (!Number.isFinite(intensity) || intensity < .05 || intensity > 1) throw Error('Intensity must be .05..1');
    try { const saved = JSON.parse(fs.readFileSync(path.join(out, 'evaluation-standalone-state.json'))); if (saved.status !== 'complete' && saved.snapshot.networkSha256 === snapshot.networkSha256 && saved.perTarget === round.state.perTarget && saved.seed === round.state.seed) round = new EvaluationRound({ saved }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const lock = path.join(out, '.trainer.lock'); fs.mkdirSync(out, { recursive: true });
    const fd = fs.openSync(lock, 'wx', 0o600); fs.writeFileSync(fd, String(process.pid));
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stop = true; });
    let published = -Infinity, savedAt = -Infinity;
    try {
      atomicJSON(path.join(out, 'evaluation-progress.json'), round.progress());
      while (!round.complete && !stop) {
        const started = performance.now(); round.step();
        if (performance.now() - published > 250 || round.complete) { atomicJSON(path.join(out, 'evaluation-progress.json'), round.progress()); published = performance.now(); }
        try { const c = JSON.parse(fs.readFileSync(path.join(out, 'control.json'))); if (c.intensity >= .05 && c.intensity <= 1) intensity = c.intensity; } catch {}
        if (performance.now() - savedAt > 5000 || round.complete) { atomicJSON(path.join(out, 'evaluation-standalone-state.json'), round.state); savedAt = performance.now(); }
        const sleep = (performance.now() - started) * (1 / intensity - 1), until = performance.now() + sleep;
        while (!stop && performance.now() < until) await new Promise(resolve => setTimeout(resolve, Math.min(50, until - performance.now())));
        await new Promise(resolve => setImmediate(resolve));
      }
      const result = round.progress();
      if (stop && !round.complete) result.paused = true;
      atomicJSON(path.join(out, 'evaluation-progress.json'), result);
      atomicJSON(path.join(out, 'evaluation-standalone-state.json'), round.state);
      console.log(JSON.stringify(result));
    } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
  } else if (command === 'evaluate') {
    if (!o.checkpoint) throw Error('--checkpoint is required');
    const c = readCheckpoint(o.checkpoint), model = NeuralPolicy.load(c.network);
    const opponent = o.opponent ? NeuralPolicy.load(readCheckpoint(o.opponent).network) : null;
    const options = { games: numeric('games') ?? 400, seed: numeric('seed') ?? 7819301,
      targets: o.targets ? o.targets.split(',').map(Number) : c.config.targets, players: numeric('players') ?? c.config.players,
      upgrades: c.config.upgrades, maxDecisions: c.config.maxDecisions, temperature: numeric('temperature') ?? 0, epsilon: numeric('epsilon') ?? 0 };
    const results = opponent ? { baseline: evaluateTargets(model, { ...options, opponent }) } :
      c.baselines ? { baselines: evaluateBaselines(model, c.baselines, options) } : { baseline: evaluateTargets(model, options) };
    results.baseline ??= results.baselines?.scripted;
    console.log(JSON.stringify({ checkpoint: path.resolve(o.checkpoint), trainedGames: c.games, architecture: model.architecture(),
      opponent: o.opponent ?? 'two immutable baselines', comparisonNote: 'Frozen old model trained at 3000; capacity and training distribution both change.', ...results }));
  } else if (command === 'infer') {
    if (!o.checkpoint || !o.state) throw Error('--checkpoint and --state are required');
    const c = readCheckpoint(o.checkpoint), model = NeuralPolicy.load(c.network), state = JSON.parse(fs.readFileSync(o.state, 'utf8'));
    const result = model.select(state, new RNG(numeric('seed') ?? 1), { temperature: numeric('temperature') ?? 0, epsilon: numeric('epsilon') ?? 0 });
    console.log(JSON.stringify({ checkpoint: path.resolve(o.checkpoint), trainedGames: c.games,
      action: result.action, legalActionCount: result.actions.length, probabilities: result.actions.map((a, i) => ({ command: a.command, probability: result.probs[i] })) }));
  } else throw Error('Unknown command: ' + command);
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
