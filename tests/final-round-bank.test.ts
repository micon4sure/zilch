import { afterEach, beforeEach, expect, test } from 'bun:test';
import Config from '../src/Config';
import Game, { Game_Event, Game_State } from '../src/Game';
import Turn from '../src/Turn';
import Player from '../src/Player';
import GameStateHub from '../src/GameStateHub';
import { publicGameState } from '../src/PublicGameState';
import { NeuralDecision, simulatorState } from '../src/NeuralDecision';
import { RNG, Simulator, legalActions, RULES_VERSION } from '../training/engine.mjs';

const games: Game[] = [], originalRoll = Game.roll;
beforeEach(() => {
  Config.config = { timeout_turn: 60000, alert_ending: false, alert_zilch: false };
  Game.roll = count => Array(count).fill(1);
});
afterEach(() => { for (const game of games.splice(0)) game.release(); Game.roll = originalRoll; });

function setup({ scores = [3800, 0], current = 1, ender = 0, points = 3200,
  dice = [6, 4, 5, 4, 1, 5], eliminated = [] as number[] } = {}) {
  const messages: string[] = [], game = new Game(text => messages.push(text), 'p0', 3000); games.push(game);
  game.setTimeout = () => {};
  scores.forEach((score, seat) => { const player = new Player('p' + seat, 'P' + seat, false);
    player.score = score; player.eliminated = eliminated.includes(seat); game.join(player); });
  game.playerNum = current; game.player = game.players[current];
  game.ender = ender === null ? undefined : game.players[ender];
  game.state = ender === null ? Game_State.RUNNING : Game_State.ENDING;
  game.turn = new Turn(game, [...dice]); game.turn.points = points; game.turn.upgradable = false;
  const hub = new GameStateHub(); hub.begin(game, 'channel');
  const sim = new Simulator(new RNG(1), { target: 3000, players: scores.length });
  Object.assign(sim, simulatorState(hub.current()), { trace: [], decisions: 0 });
  return { game, hub, sim, messages };
}

test('certainly losing final-round banks are rejected for humans, JSON and simulator; below/ender-tie/above', () => {
  for (const [points, allowed] of [[3400, false], [3800, false], [3850, true]] as const) {
    const { game, hub, sim, messages } = setup({ points, dice: [1, 2] });
    expect(hub.current().rulesVersion).toBe(RULES_VERSION);
    expect(hub.current().legalActions.some(a => a.command === 'bank')).toBe(allowed);
    expect(legalActions(sim).some(a => a.command === 'bank')).toBe(allowed);
    if (allowed) {
      sim.step({ command: 'bank' }); game.input('bank');
      expect(sim.winner).toBe(1); expect(hub.current().result?.winnerId).toBe('p1');
      expect(game.players[1].score).toBe(points);
    } else {
      expect(() => sim.step({ command: 'bank' })).toThrow('Illegal action');
      game.input('bank'); expect(game.playerNum).toBe(1); expect(game.players[1].score).toBe(0);
      expect(game.turn.points).toBe(points); expect(hub.current().phase).toBe('final-round');
      expect(messages.at(-1)).toContain(`bank at $${points} would lose`);
      expect(messages.at(-1)).toContain('exceed $3800');
    }
  }
});

test('normal banking and the bank that starts the final round remain legal', () => {
  const { game, hub, sim } = setup({ ender: null, points: 3400, dice: [1, 2] });
  expect(hub.current().legalActions.some(a => a.command === 'bank')).toBe(true);
  sim.step({ command: 'bank' }); game.input('bank');
  expect(game.players[1].score).toBe(3400); expect(game.ender.id).toBe('p1');
  expect(sim.ender).toBe(1); expect(hub.current().phase).toBe('final-round');
});

test('explicit scoring bank, compact bank shorthand and random-bank input cannot bypass the rule', () => {
  for (const command of ['one five five bank', '155b', 'roll?']) {
    const { game, hub, messages } = setup();
    const random = Math.random; Math.random = () => 0;
    try { game.input(command); } finally { Math.random = random; }
    expect(game.playerNum).toBe(1); expect(game.players[1].score).toBe(0);
    expect(hub.current().phase).toBe('final-round'); expect(messages.at(-1)).toContain('would lose');
    expect(game.turn.points).toBe(command === 'roll?' ? 3200 : 3400);
  }
});

test('multiplayer fixed scores, remaining turns, eliminated players and actual non-ender tie order agree', () => {
  const cases = [
    { scores: [3800, 2000, 4200, 0], current: 3, ender: 0, points: 4200, allowed: true, winner: 3 },
    { scores: [100, 0, 3800, 4200], current: 1, ender: 2, points: 4200, allowed: false },
    { scores: [100, 0, 3800, 4200], current: 1, ender: 2, points: 4250, allowed: true, winner: 1 },
    { scores: [3800, 0, 6000, 100], current: 1, ender: 0, points: 3900, allowed: true }, // P2 still has a turn.
    { scores: [3800, 2000, 5000, 0], current: 3, ender: 0, points: 4900, allowed: false },
    { scores: [3800, 2000, 5000, 0], current: 3, ender: 0, points: 3900, eliminated: [2], allowed: true, winner: 3 },
    { scores: [3800, 0], current: 1, ender: 0, points: 300, eliminated: [0], allowed: true },
  ];
  for (const spec of cases) {
    const { game, hub, sim } = setup({ ...spec, dice: [1, 2] });
    expect(hub.current().legalActions.some(a => a.command === 'bank')).toBe(spec.allowed);
    expect(legalActions(sim).some(a => a.command === 'bank')).toBe(spec.allowed);
    if (!spec.allowed) { game.input('bank'); expect(game.players[spec.current].score).toBe(spec.scores[spec.current]); continue; }
    sim.step({ command: 'bank' }); game.input('bank');
    expect(game.players.map(p => p.score)).toEqual(sim.players.map(p => p.score));
    expect(game.playerNum).toBe(sim.current);
    if (spec.winner !== undefined) {
      expect(sim.winner).toBe(spec.winner); expect(hub.current().result?.winnerId).toBe('p' + spec.winner);
    } else expect(sim.done).toBe(false);
  }
});

test('free bank rejection preserves hot dice and points; bare roll remains legal and shared CPU inference recovers', () => {
  const { game, hub, messages } = setup({ points: 2000, dice: [1, 2, 3, 4, 5, 6] });
  expect(hub.current().legalActions.some(a => a.command === 'free bank')).toBe(false);
  game.input('free bank'); expect(messages.at(-1)).toContain('bank at $3500 would lose');
  expect(game.playerNum).toBe(1); expect(game.players[1].score).toBe(0);
  expect(game.turn.points).toBe(3500); expect(game.turn.dice).toEqual([]);
  const after = hub.current(); expect(after.takenDice).toHaveLength(6);
  expect(after.legalActions.map(a => a.command)).toEqual(['roll']);
  expect(legalActions(simulatorState(after)).map(a => a.command)).toEqual(['roll']);
  const decision = new NeuralDecision({ manifest: new URL('../models/manifest.json', import.meta.url).pathname }).choose(after);
  expect(decision.action.command).toBe('roll'); expect(decision.trainingRulesVersion).toBe('zilch-local-upgrade-v2');
  expect(decision.runtimeRulesVersion).toBe(RULES_VERSION); expect(decision.legacyRuleMask).toBe(true);
  Game.roll = count => [1, 1, 1, 2, 3, 4].slice(0, count); game.input('roll');
  expect(game.turn.dice).toEqual([1, 1, 1, 2, 3, 4]); expect(game.turn.points).toBe(3500);
  expect(game.turn.upgradable).toBe(true); expect(hub.current().legalActions.some(a => a.command === 'ones bank')).toBe(true);
});

test('the real medium weights now choose a legal continuation for the observed 3400-versus-3800 position', () => {
  const { game, hub } = setup(); game.players[1].zilch = 2;
  const state = publicGameState(game, 'game', 'channel', 38);
  expect(state.legalActions.some(a => a.command === 'one five five bank')).toBe(false);
  const decision = new NeuralDecision({ manifest: new URL('../models/manifest.json', import.meta.url).pathname }).choose(state);
  expect(decision.profile).toBe('specialist-3000'); expect(decision.parameters).toBe(1858);
  expect(decision.action.kind).toBe('roll'); expect(decision.action.command).toBe('one five five roll');
  expect(decision.legacyRuleMask).toBe(true);
});

test('all 923 dice multisets have the same final-round bank/roll/upgrade mask in host JSON and offline engine', () => {
  const { game } = setup(); const sets: number[][] = [];
  function visit(face: number, remaining: number, dice: number[]) {
    if (face === 7) { if (dice.length) sets.push(dice); return; }
    for (let n = 0; n <= remaining; n++) visit(face + 1, remaining - n, [...dice, ...Array(n).fill(face)]);
  }
  visit(1, 6, []); expect(sets).toHaveLength(923);
  const key = (a: any) => JSON.stringify([a.kind, a.points, [...(a.remainingDice ?? a.remaining)].sort(), a.free, a.upgradeFace ?? null]);
  for (const dice of sets) {
    game.turn = new Turn(game, dice); game.turn.points = 3200;
    const state = publicGameState(game, 'game', 'channel', 1);
    expect(state.legalActions.map(key).sort()).toEqual(legalActions(simulatorState(state)).map(key).sort());
  }
});
