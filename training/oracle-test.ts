/**
 * Differential checks against the real Discord game's rule classes.
 * Bun's resolver replaces Config before any original module is evaluated;
 * it also supplies a test-only lodash. No Bot, config file, Discord, or token
 * is loaded. Run: bun oracle-test.ts --repo=/path/to/zilch
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';

const started = performance.now();
const repoArg = process.argv.find(a => a.startsWith('--repo='))?.slice(7);
const repo = resolve(repoArg || process.env.ZILCH_ORACLE_REPO || join(import.meta.dir, '..'));
const lodash = join(import.meta.dir, 'test-deps', 'node_modules', 'lodash', 'lodash.js');
assert(existsSync(join(repo, 'src', 'Game.ts')), `Original Game.ts not found in ${repo}; pass --repo=...`);
assert(existsSync(lodash), 'Install test-only lodash first; see training README oracle instructions.');

const oraclePlugin = {
  name: 'zilch-rule-oracle-without-config-or-discord',
  setup(build) {
    build.onResolve({ filter: /__zilch_oracle_entry__\.ts$/ }, () => ({ path: 'entry', namespace: 'zilch-oracle-entry' }));
    build.onLoad({ filter: /.*/, namespace: 'zilch-oracle-entry' }, () => ({
      loader: 'ts',
      contents: ['Token', 'Turn', 'Game', 'Player'].map(name =>
        `export { default as ${name} } from ${JSON.stringify(join(repo, 'src', name + '.ts'))};`
      ).join('\n') + `\nexport { Game_State, Game_Event } from ${JSON.stringify(join(repo, 'src', 'Game.ts'))};\nexport { default as oracleLodash } from 'lodash';`,
    }));
    build.onResolve({ filter: /^lodash$/, namespace: 'file' }, () => ({ path: lodash }));
    build.onResolve({ filter: /^\.\/Config$/, namespace: 'file' }, args => {
      assert(args.importer.startsWith(join(repo, 'src')), 'Unexpected Config import');
      return { path: 'inert-config', namespace: 'zilch-oracle' };
    });
    build.onLoad({ filter: /.*/, namespace: 'zilch-oracle' }, () => ({
      loader: 'js',
      contents: `export const Config_Param = { TIMEOUT_TURN: 0, ALERT_ENDING: 1, ALERT_ZILCH: 2 };
        export default class Config { static getParam() { return false; } }`,
    }));
  },
};

const bundled = await Bun.build({
  entrypoints: [join(import.meta.dir, '__zilch_oracle_entry__.ts')],
  target: 'bun', format: 'esm', plugins: [oraclePlugin], write: false,
});
assert(bundled.success, `Oracle bundle failed: ${bundled.logs.join('\n')}`);
assert.equal(bundled.outputs.length, 1);
const encoded = Buffer.from(await bundled.outputs[0].text()).toString('base64');
const [{ Token, Turn, Game, Game_State, Game_Event, Player, oracleLodash }, engine] = await Promise.all([
  import('data:text/javascript;base64,' + encoded), import('./engine.mjs'),
]);
const { choices, legalActions, upgradeOptions, Simulator, RNG, heuristic } = engine;
const noopCallbacks = { activateCallbacks() {}, registerCallback() {} };
const sorted = (dice: number[]) => [...dice].sort((a, b) => a - b);
const choiceKey = (choice: any) => `${sorted(choice.remaining).join(',')}:${choice.points}:${Boolean(choice.free)}`;
const actionKey = (action: any) => `${action.kind}:${choiceKey(action)}${action.kind === 'upgrade' ? ':' + action.upgradeFace : ''}`;
let statesChecked = 0, choicesChecked = 0, masksChecked = 0, heuristicStates = 0, transitionChecks = 0;
let upgradeEligibilityCases = 0, upgradeChoicesChecked = 0, upgradesInSeededGames = 0;
const faceNames = ['one', 'two', 'three', 'four', 'five', 'six'];

function originalUpgradeOptions(dice: number[], upgradable: boolean) {
  if (!upgradable) return [];
  return [...new Set(dice)].sort((a, b) => a - b).filter(face => {
    const copy = [...dice], index = copy.indexOf(face);
    for (let replacement = 1; replacement <= 6; replacement++) {
      copy[index] = replacement;
      if (Token.get('free').validate(new Turn(noopCallbacks, copy))) return true;
    }
    return false;
  });
}

function originalChoices(dice: number[]) {
  const outcomes = new Map<string, any>(), visited = new Set<string>();
  function walk(turn: any, tokens: string[]) {
    const free = tokens.includes('free');
    if (tokens.length) {
      const outcome = { tokens, remaining: turn.dice, taken: turn.taken, points: turn.points, free };
      outcomes.set(choiceKey(outcome), outcome);
    }
    const key = `${sorted(turn.dice).join(',')}:${turn.points}`;
    if (visited.has(key)) return;
    visited.add(key);
    for (const token of Token.getAll()) {
      if (token.token === 'ibe' || !token.validate(turn)) continue;
      const child = new Turn(noopCallbacks, [...turn.dice]);
      child.points = turn.points;
      child.taken = [...turn.taken];
      child.invoke(token.token);
      walk(child, [...tokens, token.token]);
    }
  }
  walk(new Turn(noopCallbacks, [...dice]), []);
  return [...outcomes.values()];
}

function referenceHeuristic(state: any) {
  // Same algorithm as Bot_Player.decide, using the original Token/Turn classes.
  // Importing Bot.ts also loads Discord dependencies; avoid that here.
  const turn = new Turn(noopCallbacks, [...state.dice]);
  const tokens: string[] = [];
  while (true) {
    const options = Token.getAll().filter(t => t.validate(turn))
      .map(t => ({ token: t.token, points: t.points(turn) }))
      .sort((a, b) => a.points - b.points).reverse().filter(t => t.token !== 'ibe');
    if (!options.length) break;
    turn.invoke(options[0].token);
    tokens.push(options[0].token);
  }
  const total = state.turnPoints + turn.points;
  const kind = !turn.dice.length || total < 300 ? 'roll'
    : state.players[state.current].zilch > 1 || total >= 750 ? 'bank' : 'roll';
  return { kind, remaining: turn.dice, points: turn.points, tokens };
}

function* multisets(length: number, minimum = 1, prefix: number[] = []): Generator<number[]> {
  if (!length) { yield prefix; return; }
  for (let face = minimum; face <= 6; face++) yield* multisets(length - 1, face, [...prefix, face]);
}

for (let n = 1; n <= 6; n++) for (const dice of multisets(n)) {
  const expected = originalChoices(dice), actual = choices(dice);
  const expectedKeys = expected.map(choiceKey).sort(), actualKeys = actual.map(choiceKey).sort();
  assert.equal(new Set(actualKeys).size, actualKeys.length, `Duplicate choices for ${dice}`);
  assert.deepEqual(actualKeys, expectedKeys, `Scoring parity for dice ${dice}`);
  for (const choice of actual) {
    const turn = new Turn(noopCallbacks, [...dice]);
    assert(choice.tokens.length && !choice.tokens.includes('ibe'));
    for (const name of choice.tokens) {
      assert(Token.get(name)?.validate(turn), `Invalid token ${name} for ${dice}`);
      turn.invoke(name);
    }
    assert.equal(turn.points, choice.points);
    assert.deepEqual(sorted(turn.dice), sorted(choice.remaining));
    assert.deepEqual(sorted(turn.taken), sorted(choice.taken));
    assert.equal(choice.free, choice.tokens.includes('free'));
    choicesChecked++;
  }
  for (const upgradable of [false, true]) {
    const expectedUpgrades = originalUpgradeOptions(dice, upgradable);
    assert.deepEqual(upgradeOptions(dice, upgradable), expectedUpgrades, `Upgrade eligibility for ${dice}, available ${upgradable}`);
    for (let face = 1; face <= 6; face++) {
      assert.equal(upgradeOptions(dice, upgradable).includes(face), expectedUpgrades.includes(face), `Upgrade face ${face} for ${dice}`);
      upgradeEligibilityCases++;
    }
    upgradeChoicesChecked += expectedUpgrades.length;
    for (const turnPoints of [0, 250, 300, 700]) {
      const state = { dice, turnPoints, upgradable, players: [{ score: 0, zilch: 0, eliminated: false }, { score: 0, zilch: 0, eliminated: false }], current: 0, target: 3000, ender: null };
      const expectedActions: any[] = expected.flatMap(c => [
        { ...c, kind: 'roll' },
        ...(turnPoints + c.points >= 300 ? [{ ...c, kind: 'bank' }] : []),
      ]);
      if (turnPoints >= 300) expectedActions.push({ kind: 'bank', remaining: dice, points: 0, free: false });
      for (const upgradeFace of expectedUpgrades) expectedActions.push({ kind: 'upgrade', upgradeFace, remaining: dice, points: 0, free: false });
      const actions = legalActions(state);
      assert.deepEqual(actions.map(actionKey).sort(), expectedActions.map(actionKey).sort(), `Action mask parity ${dice}, turn ${turnPoints}`);
      for (const action of actions) {
        if (action.kind === 'upgrade') {
          assert.equal(action.command, 'upgrade ' + faceNames[action.upgradeFace - 1]);
          assert.deepEqual(action.tokens, []); assert.deepEqual(action.taken, []); assert.equal(action.points, 0);
          assert.deepEqual(action.remaining, dice);
        } else assert.equal(action.command, [...action.tokens, action.kind].join(' '));
        if (action.kind === 'bank') assert(turnPoints + action.points >= 300);
      }
      masksChecked++;
      if (expected.length) for (const zilch of [0, 2]) {
        state.players[0].zilch = zilch;
        const actualHeuristic = heuristic(state), expectedHeuristic = referenceHeuristic(state);
        assert.equal(actualHeuristic.kind, expectedHeuristic.kind, `Heuristic action ${dice}`);
        assert.equal(actualHeuristic.points, expectedHeuristic.points, `Heuristic points ${dice}`);
        assert.deepEqual(sorted(actualHeuristic.remaining), sorted(expectedHeuristic.remaining), `Heuristic remaining ${dice}`);
        heuristicStates++;
      }
    }
  }
  statesChecked++;
}
assert.equal(statesChecked, 923);

// Explicit regressions make the unusual original precedence visible.
assert.equal(choices([2, 2, 3, 3, 4, 4]).find(c => c.free)?.points, 1500, 'No-normal-option free precedes the three-pairs score');
assert.equal(choices([1, 1, 2, 2, 3, 3]).find(c => c.free)?.points, 1000);
assert.equal(choices([2, 2, 2, 2, 3, 3]).find(c => c.free)?.points, 1000, 'Original pairs includes four plus two');
assert.equal(choices([6, 6, 6, 6, 6, 6]).find(c => c.free)?.points, 1000, 'Original pairs includes six identical');
assert.equal(choices([1, 2, 3, 4, 5, 6]).find(c => c.free)?.points, 1500);
assert.deepEqual(legalActions({ done: true, dice: [1], turnPoints: 500 }), []);

function silentInput(game: any, command: string) {
  const saved = console.log;
  console.log = () => {};
  try { game.input(command); } finally { console.log = saved; }
}

function originalGame(target: number, players: number) {
  const messages: string[] = [];
  const game = new Game((s: string) => messages.push(s), 'oracle', target);
  let ended = false;
  game.registerCallback(Game_Event.END, () => { ended = true; });
  // Prevent timers, Discord formatting, and all actual Config accesses.
  game.setTimeout = () => {};
  game.sendDice = () => {};
  for (let i = 0; i < players; i++) game.join(new Player(String(i), `P${i}`, false));
  return { game, messages, isDone: () => ended,
    winner: () => {
      const message = messages.findLast(s => / wins! /.test(s));
      return message ? Number(message.match(/^P(\d+) wins! /)?.[1]) : null;
    } };
}

function compare(sim: any, oracle: any, label: string, allowDecisionDraw = false) {
  const g = oracle.game;
  assert.deepEqual(sim.players, g.players.map(p => ({ score: p.score, zilch: p.zilch, eliminated: p.eliminated })), `${label}: players`);
  assert.equal(sim.ender, g.ender ? g.players.indexOf(g.ender) : null, `${label}: ender`);
  if (allowDecisionDraw && sim.reason === 'decision-limit') {
    assert.equal(sim.winner, null, 'Bounded games are draws, never falsely awarded');
  } else {
    assert.equal(sim.done, oracle.isDone(), `${label}: completion`);
    if (sim.done) assert.equal(sim.winner, oracle.winner(), `${label}: winner`);
  }
  if (!sim.done) {
    assert.equal(sim.current, g.playerNum, `${label}: active player`);
    assert.equal(sim.turnPoints, g.turn.points, `${label}: unbanked points`);
    assert.deepEqual(sim.dice, g.turn.dice, `${label}: dice`);
    assert.equal(sim.upgradable, g.turn.upgradable, `${label}: upgrade available`);
  }
  transitionChecks++;
}

class ScriptedDice {
  dice: number[];
  offset = 0;
  constructor(rolls: number[][]) { this.dice = rolls.flat(); }
  int(n: number) { assert.equal(n, 6); assert(this.offset < this.dice.length, 'Scripted dice queue exhausted'); return this.dice[this.offset++] - 1; }
  next() { throw Error('Scripted dice only supports int()'); }
  roll(n: number) { return Array.from({ length: n }, () => this.int(6) + 1); }
}

function pair(initial: any, rolls: number[][] = []) {
  const oracle = originalGame(initial.target ?? 3000, initial.players.length);
  const g = oracle.game;
  const sim = new Simulator(new RNG(1), { target: initial.target ?? 3000, players: initial.players.length, maxDecisions: initial.maxDecisions ?? 1000, upgrades: initial.upgrades ?? true });
  Object.assign(sim, { current: initial.current ?? 0, dice: [...initial.dice], turnPoints: initial.turnPoints ?? 0,
    players: initial.players.map(p => ({ score: 0, zilch: 0, eliminated: false, ...p })), ender: initial.ender ?? null,
    upgradable: initial.upgradable ?? true, trace: [] });
  g.players.forEach((p, i) => Object.assign(p, sim.players[i]));
  g.playerNum = sim.current; g.player = g.players[g.playerNum];
  g.ender = sim.ender === null ? undefined : g.players[sim.ender];
  g.state = g.ender ? Game_State.ENDING : Game_State.RUNNING;
  g.turn = new Turn(g, [...sim.dice]); g.turn.points = sim.turnPoints; g.turn.upgradable = sim.upgradable;
  sim.rng = new ScriptedDice(rolls);
  const originalRng = new ScriptedDice(rolls);
  Game.roll = n => originalRng.roll(n);
  oracleLodash.random = (lower: number, upper: number) => {
    assert.equal(lower, 1); assert.equal(upper, 6);
    return originalRng.int(6) + 1;
  };
  const step = (command: string, label: string, allowDraw = false) => {
    const action = legalActions(sim).find(a => a.command === command);
    assert(action, `Expected legal action ${command}`);
    const event = sim.step(action);
    silentInput(g, command);
    compare(sim, oracle, label, allowDraw);
    assert.equal(sim.rng.offset, originalRng.offset, `${label}: equal random draws`);
    return event;
  };
  return { sim, oracle, step };
}

const fresh = [1, 2, 3, 4, 5, 6];
{
  const { sim, oracle } = pair({ target: 500, dice: fresh, turnPoints: 299, players: [{}, {}] });
  assert(!legalActions(sim).some(a => a.command === 'bank'));
  assert.throws(() => sim.step({ command: 'bank' }), /Illegal action/);
  silentInput(oracle.game, 'bank');
  assert(oracle.messages.includes('No: < 300.'));
  compare(sim, oracle, 'target 500: bank below 300');
}
{
  const p = pair({ dice: [1, 2], turnPoints: 200, players: [{ score: 100, zilch: 5 }, {}] }, [fresh]);
  p.step('one bank', 'bank at 300 and reset consecutive zilches');
  assert.equal(p.sim.players[0].score, 400); assert.equal(p.sim.players[0].zilch, 0);
}
{
  const p = pair({ dice: [1, 2], turnPoints: 300, players: [{}, {}] }, [fresh]);
  p.step('bank', 'bare bank'); assert.equal(p.sim.players[0].score, 300);
}
{
  const p = pair({ dice: [1, 1, 2, 2, 3, 3], players: [{}, {}] }, [fresh]);
  p.step('free bank', 'free bank takes precedence over forced roll');
  assert.equal(p.sim.players[0].score, 1000);
}
{
  const p = pair({ dice: [1, 1, 1], turnPoints: 100, players: [{}, {}] }, [[2, 2, 3, 3, 4, 6]]);
  p.step('ones roll', 'hot dice keeps 1100 and fresh no-normal-option roll');
  assert.equal(p.sim.turnPoints, 1100); assert.equal(p.sim.players[0].zilch, 0);
  assert.equal(choices(p.sim.dice).find(c => c.free)?.points, 1500);
}
for (const zilch of [0, 2, 4, 5]) {
  const p = pair({ dice: [1, 2], turnPoints: 800, players: [{ score: 5000, zilch }, {}] }, [[2], fresh]);
  p.step('one roll', `zilch ${zilch + 1}`);
  assert.equal(p.sim.players[0].zilch, zilch + 1);
  assert.equal(p.sim.players[0].score, zilch === 2 ? 4500 : zilch === 4 ? 4000 : 5000);
  assert.equal(p.sim.players[0].eliminated, zilch === 5);
  assert.equal(p.sim.turnPoints, 0, 'Unbanked points are lost after zilch');
}
{
  const p = pair({ dice: [1, 2], players: [{ zilch: 5 }, { eliminated: true }] }, [[2]]);
  p.step('one roll', 'all players eliminated');
  assert.equal(p.sim.reason, 'all-eliminated'); assert.equal(p.sim.winner, null);
}
for (const secondScore of [200, 250]) {
  const p = pair({ target: 500, dice: [1, 2], turnPoints: 200, players: [{ score: 200 }, { score: secondScore }] }, [[1, 1, 1, 2, 3, 4]]);
  p.step('one bank', 'threshold starts final round');
  assert.equal(p.sim.ender, 0); assert.equal(p.sim.done, false);
  if (secondScore === 200) {
    assert(!legalActions(p.sim).some(a => a.command === 'one one one bank'), 'Losing final-round tie is masked');
    assert.throws(() => p.sim.step({ command: 'one one one bank' }), /Illegal action/);
    p.step('ones bank', 'opponent must exceed ender rather than bank a losing tie');
  } else p.step('one one one bank', 'opponent overtakes ender');
  assert.equal(p.sim.winner, 1);
}
{
  const p = pair({ dice: [1, 2], turnPoints: 300, maxDecisions: 1, players: [{ score: 1000 }, {}] }, [fresh]);
  p.step('bank', 'decision cap reports draw', true);
  assert.equal(p.sim.reason, 'decision-limit'); assert.equal(p.sim.winner, null);
}
{
  // The live engine cannot end its final round when the ender is eliminated.
  // Preserve transitions, then the simulator's explicit decision bound draws.
  const p = pair({ target: 500, current: 1, ender: 0, dice: [1, 2], turnPoints: 300, maxDecisions: 1,
    players: [{ score: 500, eliminated: true }, { score: 400 }] }, [fresh]);
  p.step('bank', 'eliminated ender bounded draw', true);
  assert.equal(p.oracle.isDone(), false); assert.equal(p.sim.reason, 'decision-limit');
}

const nearPairs = [1, 1, 2, 2, 3, 4];
assert.deepEqual(upgradeOptions([1, 1, 1, 1, 2, 3], true), [2, 3], 'Eligibility depends on the selected face');
assert.deepEqual(upgradeOptions([1, 1, 1, 2, 3, 4], true), [], 'No single substitution forms free');
assert.deepEqual(upgradeOptions(nearPairs, false), [], 'Already used upgrade unavailable');
assert.deepEqual(upgradeOptions([1, 2, 3, 4, 5], true), [], 'Partial dice cannot form free');
assert.deepEqual(upgradeOptions([1, 1, 2, 2, 3, 3], true), [1, 2, 3], 'Already free permits replacing with the same face');
assert.equal(new Simulator(new RNG(1)).upgrades, true, 'New simulator enables upgrades by default');
assert.equal(new Simulator(new RNG(1)).upgradable, true, 'Initial six dice have upgrade available');
assert(!legalActions({ dice: nearPairs, turnPoints: 500, upgradable: true, upgrades: false }).some(a => a.kind === 'upgrade'));
for (let rolledFace = 1; rolledFace <= 6; rolledFace++) {
  const p = pair({ dice: nearPairs, turnPoints: 500, players: [{ score: 2000, zilch: 2 }, {}] }, [[rolledFace]]);
  const event = p.step('upgrade four', `upgrade randomly becomes ${rolledFace}`);
  assert.deepEqual(p.sim.dice, [1, 1, 2, 2, 3, rolledFace]);
  assert.equal(p.sim.turnPoints, 500); assert.equal(p.sim.players[0].score, 2000);
  assert.equal(p.sim.players[0].zilch, 2); assert.deepEqual(p.oracle.game.turn.taken, []);
  assert.equal(p.sim.upgradable, false); assert(!legalActions(p.sim).some(a => a.kind === 'upgrade'));
  assert.equal(event.type, 'upgrade'); assert.equal(event.upgradeFace, 4); assert.equal(event.rolledFace, rolledFace);
  assert.deepEqual(event.dice, nearPairs); assert.deepEqual(event.afterDice, p.sim.dice);
  assert.equal(event.upgradable, false); assert.deepEqual(event.taken, []);
  assert.throws(() => p.sim.step({ command: 'upgrade four' }), /Illegal action/);
}
{
  const p = pair({ dice: nearPairs, turnPoints: 500, players: [{}, {}] }, [[3], nearPairs, [4]]);
  p.step('upgrade four', 'use upgrade once');
  p.step('free roll', 'hot dice resets upgrade');
  assert.equal(p.sim.upgradable, true); assert.equal(p.sim.turnPoints, 1500);
  assert(p.sim.trace.some(e => e.type === 'hot-dice' && e.upgradable === true));
  p.step('upgrade four', 'fresh six permits another upgrade, unchanged random face still consumes it');
  assert.equal(p.sim.upgradable, false); assert.equal(p.sim.turnPoints, 1500);
}
{
  const p = pair({ dice: [1, 2], upgradable: false, turnPoints: 300, players: [{}, {}] }, [nearPairs]);
  p.step('bank', 'new turn resets upgrade');
  assert.equal(p.sim.upgradable, true); assert(legalActions(p.sim).some(a => a.kind === 'upgrade'));
}
for (const upgradable of [false, true]) {
  const p = pair({ dice: [1, 2, 3, 4, 6], upgradable, turnPoints: 500, players: [{}, {}] }, [[1, 2, 3, 4]]);
  p.step('one roll', `partial roll retains upgrade flag ${upgradable}`);
  assert.equal(p.sim.upgradable, upgradable);
  assert(!legalActions(p.sim).some(a => a.kind === 'upgrade'));
}
{
  const p = pair({ dice: nearPairs, turnPoints: 500, maxDecisions: 1, players: [{}, {}] }, [[3]]);
  p.step('upgrade four', 'upgrade decision cap reports draw', true);
  assert.equal(p.sim.winner, null); assert.equal(p.sim.reason, 'decision-limit'); assert.equal(p.sim.upgradable, false);
  assert(p.sim.trace.every(event => typeof event.upgradable === 'boolean'));
}

let gamesChecked = 0, seededDecisions = 0, boundedDraws = 0;
for (const upgrades of [false, true]) for (const playerCount of [2, 3, 4, 6]) for (const target of [500, 1000, 3000, 10000]) for (let seed = 1; seed <= 8; seed++) {
  const gameSeed = 0x51c000 + seed + playerCount * 100 + target;
  const originalRng = new RNG(gameSeed);
  Game.roll = n => Array.from({ length: n }, () => originalRng.int(6) + 1);
  oracleLodash.random = (lower: number, upper: number) => {
    assert.equal(lower, 1); assert.equal(upper, 6);
    return originalRng.int(6) + 1;
  };
  const oracle = originalGame(target, playerCount);
  const sim = new Simulator(new RNG(gameSeed), { target, players: playerCount, maxDecisions: 1000, upgrades });
  oracle.game.start();
  compare(sim, oracle, `seeded initial ${playerCount}/${target}/${seed}`);
  const actionRng = new RNG(gameSeed ^ 0x15abc);
  while (!sim.done) {
    const actions = legalActions(sim);
    assert(actions.length, 'Active simulated game always has a scoring option');
    const action = sim.decisions % 3 === 0 ? actions[actionRng.int(actions.length)] : heuristic(sim);
    if (action.kind === 'upgrade') upgradesInSeededGames++;
    const before = sim.decisions;
    sim.step(action); silentInput(oracle.game, action.command);
    compare(sim, oracle, `seeded step ${playerCount}/${target}/${seed}/${before}`, true);
    assert.equal(sim.rng.state, originalRng.state, 'Original and simulator consume identical seeded dice');
    assert(sim.trace.every(event => typeof event.upgradable === 'boolean'));
    seededDecisions++;
  }
  if (sim.reason === 'decision-limit') boundedDraws++;
  gamesChecked++;
  oracle.game.release();
}

console.log(JSON.stringify({ ok: true, rulesVersion: engine.RULES_VERSION, originalRepository: repo,
  nonemptyDiceMultisets: statesChecked, scoredChoices: choicesChecked, legalActionMasks: masksChecked,
  upgradeEligibilityCases, upgradeChoicesChecked, upgradesInSeededGames,
  heuristicStates, transitionChecks, seededGames: gamesChecked, seededDecisions, boundedDraws,
  seconds: Number(((performance.now() - started) / 1000).toFixed(3)),
  isolation: 'Config replaced before evaluation; no Bot/Discord/secret files loaded' }, null, 2));
