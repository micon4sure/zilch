// Offline rules derived from src/{Token,Turn,Game}.ts. Never imports Config/Bot.
import { finalRoundBankEligibility, RULES_VERSION } from '../src/FinalRoundRule.mjs';
export { RULES_VERSION };
export class RNG {
  constructor(seed = 1) { this.state = seed >>> 0; }
  next() {
    let t = this.state = (this.state + 0x6D2B79F5) >>> 0;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  }
  int(n) { return Math.floor(this.next() * n); }
}
export function counts(dice) {
  const c = [0, 0, 0, 0, 0, 0];
  for (const d of dice) {
    if (!Number.isInteger(d) || d < 1 || d > 6) throw Error('Dice must be integers from 1 to 6');
    c[d - 1]++;
  }
  if (dice.length > 6) throw Error('At most six dice');
  return c;
}
const names = ['ones', 'twos', 'threes', 'fours', 'fives', 'sixes'];
const base = [1000, 200, 300, 400, 500, 600];
const scoringTokens = [{ name: 'one', face: 0, n: 1, points: 100 }, { name: 'five', face: 4, n: 1, points: 50 }];
for (let n = 3; n <= 6; n++) for (let f = 0; f < 6; f++)
  scoringTokens.push({ name: names[f] + 'es'.repeat(n - 3), face: f, n, points: base[f] * 2 ** (n - 3) });
const asDice = c => c.flatMap((n, i) => Array(n).fill(i + 1));
const cache = new Map();
const upgradeCache = new Map();
export function choices(dice) {
  const original = counts(dice), key = original.join(',');
  if (cache.has(key)) return cache.get(key);
  const outcomes = new Map(), visited = new Set();
  function walk(c, points, tokens) {
    const k = c.join(',') + ':' + points;
    if (visited.has(k)) return;
    visited.add(k);
    if (tokens.length) outcomes.set(k, Object.freeze({
      tokens: Object.freeze([...tokens]), remaining: Object.freeze(asDice(c)),
      taken: Object.freeze(asDice(original.map((n, i) => n - c[i]))), points, free: false,
    }));
    for (const t of scoringTokens) if (c[t.face] >= t.n) {
      const next = [...c]; next[t.face] -= t.n;
      walk(next, points + t.points, [...tokens, t.name]);
    }
  }
  walk(original, 0, []);
  if (dice.length === 6) {
    const noNormal = !scoringTokens.some(t => original[t.face] >= t.n);
    // Original isThreePairs() accepts 4+2 and six identical, too.
    const pairs = original.every(n => n % 2 === 0);
    const straight = original.every(n => n === 1);
    if (noNormal || pairs || straight) {
      const points = noNormal ? 1500 : pairs ? 1000 : 1500;
      const k = '0,0,0,0,0,0:' + points;
      // Keep free explicitly, even if an ordinary token sequence has same outcome.
      outcomes.set(k + ':free', Object.freeze({ tokens: Object.freeze(['free']), remaining: Object.freeze([]),
        taken: Object.freeze([...dice].sort()), points, free: true }));
    }
  }
  const result = Object.freeze([...outcomes.values()]); cache.set(key, result); return result;
}
export function upgradeOptions(dice, upgradable = true) {
  if (!upgradable || dice.length !== 6) return [];
  const key = counts(dice).join(',');
  if (upgradeCache.has(key)) return upgradeCache.get(key);
  const result = [];
  for (const face of [...new Set(dice)].sort((a, b) => a - b)) {
    const candidate = [...dice], index = candidate.indexOf(face);
    for (let replacement = 1; replacement <= 6; replacement++) {
      candidate[index] = replacement;
      if (choices(candidate).some(choice => choice.free)) { result.push(face); break; }
    }
  }
  const frozen = Object.freeze(result); upgradeCache.set(key, frozen); return frozen;
}
export function legalActions(state) {
  if (state.done) return [];
  const result = [];
  const bankAllowed = points => points >= 300 && finalRoundBankEligibility(state.players, state.current, state.ender, points).allowed;
  if (bankAllowed(state.turnPoints)) result.push({ tokens: [], remaining: [...state.dice], taken: [],
    points: 0, free: false, kind: 'bank', command: 'bank' });
  if (state.takenDice?.length) result.push({ tokens: [], remaining: [...state.dice], taken: [],
    points: 0, free: false, kind: 'roll', command: 'roll' });
  for (const choice of choices(state.dice)) {
    result.push({ ...choice, kind: 'roll', command: [...choice.tokens, 'roll'].join(' ') });
    // Game.input banks before rolling, even for `free bank` and hot dice.
    if (bankAllowed(state.turnPoints + choice.points))
      result.push({ ...choice, kind: 'bank', command: [...choice.tokens, 'bank'].join(' ') });
  }
  if (state.upgradable && state.upgrades !== false) for (const face of upgradeOptions(state.dice, true))
    result.push({ tokens: [], remaining: [...state.dice], taken: [], points: 0, free: false,
      kind: 'upgrade', upgradeFace: face, command: 'upgrade ' + ['one', 'two', 'three', 'four', 'five', 'six'][face - 1] });
  return result;
}
export function heuristic(state) {
  // Literal Bot_Player.decide ordering: last tied token wins the reverse-sort.
  let dice = [...state.dice], points = 0, tokens = [];
  while (true) {
    const c = counts(dice);
    const options = scoringTokens.filter(t => c[t.face] >= t.n).map(t => ({ ...t }));
    const free = choices(dice).find(x => x.free);
    if (free) options.push({ name: 'free', points: free.points, free });
    options.sort((a, b) => a.points - b.points);
    const selected = options.at(-1);
    if (!selected) break;
    tokens.push(selected.name); points += selected.points;
    if (selected.free) dice = [];
    else { c[selected.face] -= selected.n; dice = asDice(c); }
  }
  const total = state.turnPoints + points, p = state.players[state.current];
  const kind = !dice.length || total < 300 ? 'roll' : p.zilch > 1 || total >= 750 ? 'bank' : 'roll';
  const actions = legalActions(state);
  const matching = actions.find(a => a.kind === kind && a.points === points && a.remaining.join() === dice.join()) ??
    (kind === 'bank' ? actions.find(a => a.kind === 'roll' && a.points === points && a.remaining.join() === dice.join()) : undefined);
  if (!matching) throw Error('Heuristic produced illegal action');
  return matching;
}
export class Simulator {
  constructor(rng = new RNG(1), { target = 3000, players = 2, maxDecisions = 10000, upgrades = true } = {}) {
    if (!Number.isInteger(target) || target < 1) throw Error('Target must be a positive integer');
    if (!Number.isInteger(players) || players < 2 || players > 6) throw Error('Players must be 2..6');
    this.rng = rng; this.target = target; this.maxDecisions = maxDecisions;
    this.upgrades = Boolean(upgrades); this.upgradable = true;
    this.players = Array.from({ length: players }, () => ({ score: 0, zilch: 0, eliminated: false }));
    this.current = 0; this.ender = null; this.turnPoints = 0; this.decisions = 0;
    this.done = false; this.winner = null; this.reason = null; this.trace = [];
    this.dice = this.roll(6);
    this.record({ type: 'turn', player: 0, dice: [...this.dice] });
  }
  roll(n) { return Array.from({ length: n }, () => this.rng.int(6) + 1); }
  record(event) {
    this.trace.push({ ...event, upgradable: this.upgradable, turnPoints: this.turnPoints, scores: this.players.map(p => p.score),
      zilch: this.players.map(p => p.zilch), eliminated: this.players.map(p => p.eliminated) });
    if (this.trace.length > 500) this.trace.shift();
    return this.trace.at(-1);
  }
  finish(winner, reason) { this.done = true; this.winner = winner; this.reason = reason; this.record({ type: 'end', winner, reason }); }
  next() {
    if (this.players.every(p => p.eliminated)) { this.finish(null, 'all-eliminated'); return; }
    do this.current = (this.current + 1) % this.players.length;
    while (this.players[this.current].eliminated);
    if (this.ender !== null && this.current === this.ender) {
      const highest = Math.max(...this.players.filter(p => !p.eliminated).map(p => p.score));
      const winner = this.players[this.ender].score === highest ? this.ender :
        this.players.map((p, i) => ({ ...p, i })).reverse().find(p => !p.eliminated && p.score === highest).i;
      this.finish(winner, 'final-round'); return;
    }
    this.turnPoints = 0; this.dice = this.roll(6); this.upgradable = true;
    this.record({ type: 'turn', player: this.current, dice: [...this.dice] });
  }
  step(action) {
    if (this.done) throw Error('Game has finished');
    const legal = legalActions(this).find(a => a.command === action.command);
    if (!legal) throw Error('Illegal action');
    const player = this.current, p = this.players[player], diceBefore = [...this.dice]; this.decisions++;
    if (legal.kind === 'upgrade') {
      const index = this.dice.indexOf(legal.upgradeFace), rolledFace = this.rng.int(6) + 1;
      this.dice[index] = rolledFace; this.upgradable = false;
      const event = this.record({ type: 'upgrade', player, dice: diceBefore, upgradeFace: legal.upgradeFace,
        rolledFace, afterDice: [...this.dice], tokens: [], taken: [], remaining: [...this.dice], action: legal.command });
      if (this.decisions >= this.maxDecisions) this.finish(null, 'decision-limit');
      return event;
    }
    this.turnPoints += legal.points;
    if (this.takenDice) this.takenDice = [];
    this.dice = [...legal.remaining];
    const event = this.record({ type: legal.kind, player, dice: diceBefore,
      tokens: [...legal.tokens], taken: [...legal.taken], remaining: [...legal.remaining], action: legal.command });
    if (legal.kind === 'bank') {
      p.score += this.turnPoints; p.zilch = 0;
      event.scores = this.players.map(p => p.score); event.zilch = this.players.map(p => p.zilch);
      if (p.score >= this.target && this.ender === null) this.ender = player;
      this.next();
    } else {
      const hot = this.dice.length === 0;
      this.dice = this.roll(hot ? 6 : this.dice.length);
      if (hot) this.upgradable = true;
      this.record({ type: hot ? 'hot-dice' : 'rolled', player, dice: [...this.dice] });
      if (!hot && choices(this.dice).length === 0) {
        p.zilch++;
        const penalty = p.zilch === 3 ? 500 : p.zilch === 5 ? 1000 : 0;
        p.score -= penalty;
        if (p.zilch === 6) p.eliminated = true;
        this.record({ type: 'zilch', player, dice: [...this.dice], penalty });
        this.next();
      }
    }
    if (!this.done && this.decisions >= this.maxDecisions) this.finish(null, 'decision-limit');
    return event;
  }
}
