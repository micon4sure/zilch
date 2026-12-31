import Game, { Game_State } from './Game';
import Token from './Token';
import Turn from './Turn';

export type LegalAction = {
  id: string;
  command: string;
  kind: 'roll' | 'bank' | 'upgrade';
  points: number;
  resultingTurnPoints: number;
  selectedDice: number[];
  remainingDice: number[];
  free: boolean;
  upgradeFace?: number;
};

export type PublicGameState = {
  type: 'state';
  version: 1;
  rulesVersion: string;
  gameId: string | null;
  channelId: string | null;
  revision: number;
  phase: 'idle' | 'lobby' | 'playing' | 'final-round' | 'ended';
  currentPlayer: { id: string; seat: number } | null;
  players: { id: string; name: string; seat: number; bot: boolean; score: number; zilches: number; eliminated: boolean }[];
  dice: number[];
  diceCount: number;
  takenDice: number[];
  turnPoints: number;
  target: number | null;
  upgrades: { enabled: boolean; unused: boolean; legalFaces: number[] };
  finalRound: { active: boolean; enderId: string | null };
  legalActions: LegalAction[];
  result: { winnerId: string | null; reason: string } | null;
};

const noCallbacks = { registerCallback() {}, activateCallbacks() {} };
const sorted = (dice: number[]) => [...dice].sort((a, b) => a - b);
const faceNames = ['one', 'two', 'three', 'four', 'five', 'six'];

/** Enumerate commands with the authoritative Token/Turn classes, without rolling. */
export function legalActions(game: Game): LegalAction[] {
  if (!game.isActive() || !game.turn || !game.player || game.player.eliminated) return [];
  const original = game.turn, actions: LegalAction[] = [], visited = new Set<string>();
  const tokens = Token.getAll().filter((token: Token) => token.token !== 'ibe');
  const clone = (turn: Turn) => {
    const copy = new Turn(noCallbacks, [...turn.dice]);
    copy.points = turn.points; copy.taken = [...turn.taken]; copy.upgradable = turn.upgradable;
    return copy;
  };
  const add = (turn: Turn, chosen: string[], kind: 'bank' | 'roll') => {
    const command = [...chosen, kind].join(' ');
    actions.push({ id: command, command, kind, points: turn.points - original.points,
      resultingTurnPoints: turn.points, selectedDice: turn.taken.slice(original.taken.length),
      remainingDice: [...turn.dice], free: chosen.includes('free') });
  };
  const visit = (turn: Turn, chosen: string[]) => {
    // Equivalent token orders and aliases lead to the same visible outcome.
    const key = JSON.stringify([sorted(turn.dice), turn.points, chosen.includes('free')]);
    if (visited.has(key)) return;
    visited.add(key);
    // Match the training policy's deterministic tie order: roll, then bank.
    if (chosen.length && turn.taken.length) add(turn, chosen, 'roll');
    if (turn.points >= Game.MIN_BANK_POINTS && game.bankEligibility(turn.points).allowed) add(turn, chosen, 'bank');
    if (!chosen.length && turn.taken.length) add(turn, chosen, 'roll');
    for (const token of tokens) {
      if (!token.validate(turn)) continue;
      const next = clone(turn);
      token.invoke(next);
      visit(next, [...chosen, token.token]);
    }
  };
  visit(clone(original), []);
  if (original.upgradable) {
    const free = Token.get('free');
    for (const face of [...new Set(original.dice)].sort((a, b) => a - b)) {
      const index = original.dice.indexOf(face);
      for (let replacement = 1; replacement <= 6; replacement++) {
        const candidate = clone(original); candidate.dice[index] = replacement;
        if (!free.validate(candidate)) continue;
        const command = `upgrade ${faceNames[face - 1]}`;
        actions.push({ id: command, command, kind: 'upgrade', points: 0,
          resultingTurnPoints: original.points, selectedDice: [], remainingDice: [...original.dice], free: false, upgradeFace: face });
        break;
      }
    }
  }
  return actions;
}

export function publicGameState(game: Game | null, gameId: string | null, channelId: string | null,
  revision: number, result: PublicGameState['result'] = null): PublicGameState {
  const active = Boolean(game && game.isActive() && !result);
  const actions = active ? legalActions(game) : [];
  const dice = game?.turn ? [...game.turn.dice] : [];
  return { type: 'state', version: 1, rulesVersion: Game.RULES_VERSION, gameId, channelId, revision,
    phase: !game ? 'idle' : result ? 'ended' : game.state === Game_State.GATHER ? 'lobby' :
      game.state === Game_State.ENDING ? 'final-round' : 'playing',
    currentPlayer: active && game.player ? { id: game.player.id, seat: game.playerNum } : null,
    players: game ? game.players.map((p, seat) => ({ id: p.id, name: p.name, seat, bot: p.bot,
      score: p.score, zilches: p.zilch, eliminated: p.eliminated })) : [],
    dice, diceCount: dice.length, takenDice: game?.turn ? [...game.turn.taken] : [],
    turnPoints: game?.turn?.points ?? 0, target: game?.limit ?? null,
    upgrades: { enabled: Boolean(game), unused: active && Boolean(game.turn?.upgradable),
      legalFaces: actions.filter(a => a.kind === 'upgrade').map(a => a.upgradeFace) },
    finalRound: { active: game?.state === Game_State.ENDING, enderId: game?.ender?.id ?? null },
    legalActions: actions, result };
}
