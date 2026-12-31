import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { WebSocket } from 'ws';
import { request as httpRequest } from 'node:http';
import _ from 'lodash';
import Config from '../src/Config';
import Game from '../src/Game';
import Player from '../src/Player';
import Turn from '../src/Turn';
import GameStateHub from '../src/GameStateHub';
import { legalActions } from '../src/PublicGameState';
import { startStateWebSocket, stateWebSocketBindHost } from '../src/StateWebSocket';

const games: Game[] = [];
const originalRoll = Game.roll;
const originalRandom = _.random;
let log: ReturnType<typeof spyOn>;
beforeEach(() => {
  // No config file, Discord login or credentials are loaded.
  Config.config = { timeout_turn: 60000, alert_ending: false, alert_zilch: false };
  Game.roll = count => Array(count).fill(1);
  log = spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  for (const game of games.splice(0)) game.release();
  Game.roll = originalRoll; _.random = originalRandom;
  log.mockRestore();
});

function gameWithDice(dice = [1, 1, 5, 2, 3, 4], target = 3000) {
  const game = new Game(() => {}, 'p0', target); games.push(game);
  game.join(new Player('p0', 'First', true)); game.join(new Player('p1', 'Second', false));
  game.start(); game.turn = new Turn(game, [...dice]);
  return game;
}
function request(hub: GameStateHub, actionId?: string, requestId = 'move-1') {
  const s = hub.current();
  return { type: 'validate_action', version: 1, requestId, gameId: s.gameId, channelId: s.channelId,
    revision: s.revision, playerId: s.currentPlayer?.id, actionId: actionId ?? s.legalActions[0]?.id };
}

describe('authoritative public state', () => {
  test('stable revisions, partial selections and consumed upgrade flag', () => {
    const game = gameWithDice([1, 1, 2, 2, 3, 4]), hub = new GameStateHub();
    hub.begin(game, 'channel');
    const first = hub.current(); expect(first.upgrades.legalFaces).toContain(3);
    expect(first.diceCount).toBe(6); expect(first.players.map(p => p.score)).toEqual([0, 0]);
    _.random = () => 4;
    game.input('upgrade three');
    expect(hub.current().revision).toBe(first.revision + 1);
    expect(hub.current().dice).toEqual([1, 1, 2, 2, 4, 4]);
    expect(hub.current().upgrades.unused).toBe(false);
    expect(hub.current().legalActions.some(a => a.kind === 'upgrade')).toBe(false);
    game.input('one');
    expect(hub.current().turnPoints).toBe(100); expect(hub.current().takenDice).toEqual([1]);
    expect(hub.current().legalActions.some(a => a.command === 'roll')).toBe(true);
    const revision = hub.current().revision; game.input('unknown');
    expect(hub.current().revision).toBe(revision);
    expect(Object.isFrozen(hub.current().dice)).toBe(true);
    expect(Object.keys(hub.current()).sort()).toEqual(['type','version','rulesVersion','gameId','channelId','revision','phase',
      'currentPlayer','players','dice','diceCount','takenDice','turnPoints','target','upgrades','finalRound','legalActions','result'].sort());
  });

  test('final round retains the source ender tie-break and terminal snapshot', () => {
    const game = gameWithDice(), hub = new GameStateHub(); hub.begin(game, 'channel');
    game.turn.points = 3000; game.input('bank');
    expect(hub.current().phase).toBe('final-round');
    expect(hub.current().finalRound).toEqual({ active: true, enderId: 'p0' });
    expect(hub.current().currentPlayer.id).toBe('p1');
    game.turn.points = 3000; game.input('bank');
    expect(hub.current().phase).toBe('final-round'); // A losing tie cannot bank.
    game.players[1].score = 3000;
    game.turn = new Turn(game, [1, 2]); game.turn.points = 300;
    const beforeRoll = Game.roll; Game.roll = () => [2];
    try { game.input('one roll'); } finally { Game.roll = beforeRoll; }
    expect(hub.current().phase).toBe('ended');
    expect(hub.current().result).toEqual({ reason: 'final-round', winnerId: 'p0' });
    expect(hub.current().legalActions).toEqual([]); expect(hub.current().currentPlayer).toBeNull();
    const ended = hub.current(); hub.finish('finished'); expect(hub.current()).toBe(ended);
  });

  test('timeout changes are observed without a Discord message', async () => {
    Config.config.timeout_turn = 20;
    const game = new Game(() => {}, 'p0', 3000); games.push(game);
    game.join(new Player('p0', 'First', false)); game.join(new Player('p1', 'Second', false));
    const hub = new GameStateHub(); hub.begin(game, 'channel');
    const eliminated = new Promise<void>(resolve => hub.subscribe(s => {
      if (s.players[0]?.eliminated) resolve();
    }));
    game.start(); await eliminated;
    expect(hub.current().players[0].eliminated).toBe(true);
    expect(hub.current().currentPlayer?.id).toBe('p1'); game.release();
  });

  test('legal commands execute on actual source for all 923 nonempty dice multisets', () => {
    const sets: number[][] = [];
    const enumerate = (dice: number[], start: number) => {
      if (dice.length) sets.push(dice);
      if (dice.length === 6) return;
      for (let face = start; face <= 6; face++) enumerate([...dice, face], face);
    };
    enumerate([], 1); expect(sets.length).toBe(923);
    let checked = 0;
    for (const dice of sets) {
      const initial = gameWithDice(dice, 100000); initial.turn.points = 400;
      for (const action of legalActions(initial)) {
        const actual = gameWithDice(dice, 100000); actual.turn.points = 400;
        const beforeScore = actual.player.score; actual.input(action.command);
        if (action.kind === 'bank') expect(actual.players[0].score - beforeScore).toBe(action.resultingTurnPoints);
        else if (action.kind === 'roll') expect(actual.turn.points).toBe(action.resultingTurnPoints);
        else expect(actual.turn.upgradable).toBe(false);
        actual.release(); checked++;
      }
      initial.release();
    }
    expect(checked).toBeGreaterThan(7000);
  }, 15000);
});

describe('decision validation is read-only', () => {
  test('game/channel/turn/revision/legal choice and duplicate guards', () => {
    const game = gameWithDice(), hub = new GameStateHub(); hub.begin(game, 'channel');
    const move = request(hub), before = hub.current();
    expect(hub.validate({ ...move, gameId: 'old' }).code).toBe('wrong_game');
    expect(hub.validate({ ...move, channelId: 'other' }).code).toBe('wrong_channel');
    expect(hub.validate({ ...move, revision: 0 }).code).toBe('stale_revision');
    expect(hub.validate({ ...move, playerId: 'p1' }).code).toBe('wrong_player');
    expect(hub.validate({ ...move, actionId: 'invented bank' }).code).toBe('illegal_action');
    expect(hub.validate({ ...move, revision: NaN }).code).toBe('invalid_request');
    expect(hub.validate({ ...move, version: 2 }).accepted).toBe(false);
    expect(hub.validate(move).accepted).toBe(true);
    expect(hub.validate(move).duplicate).toBe(true);
    expect(hub.validate({ ...move, actionId: before.legalActions[1].id }).code).toBe('request_id_conflict');
    expect(hub.current()).toBe(before); expect(game.turn.points).toBe(0);
    game.input('one'); expect(hub.validate(move).code).toBe('stale_revision');
    hub.begin(gameWithDice(), 'channel'); expect(hub.validate(move).code).toBe('wrong_game');
  });
});

function connect(url: string, options?: any) {
  const socket = new WebSocket(url, options), queue: any[] = [], waiters: ((message: any) => void)[] = [];
  socket.on('message', raw => {
    const message = JSON.parse(raw.toString()), waiter = waiters.shift();
    if (waiter) waiter(message); else queue.push(message);
  });
  const opened = new Promise<void>((resolve, reject) => { socket.once('open', () => resolve()); socket.once('error', reject); });
  const next = () => queue.length ? Promise.resolve(queue.shift()) : new Promise<any>(resolve => waiters.push(resolve));
  return { socket, opened, next };
}

describe('loopback WebSocket transport', () => {
  test('container bind is explicit, validated and leaves the default loopback-only', () => {
    expect(stateWebSocketBindHost()).toBe('127.0.0.1');
    expect(stateWebSocketBindHost('0.0.0.0')).toBe('0.0.0.0');
    expect(() => stateWebSocketBindHost('external.example')).toThrow('bind host');
    // This test selects configuration only; it never opens an all-interface listener.
  });
  test('connect/update/reconnect/sync and validation never move the game', async () => {
    const hub = new GameStateHub(), server = await startStateWebSocket(hub, 0);
    let client = connect(server.url);
    try {
      await client.opened; expect((await client.next()).phase).toBe('idle');
      const game = gameWithDice(); hub.begin(game, 'channel');
      const first = await client.next(); expect(first.gameId).toBe(hub.current().gameId);
      const move = request(hub); client.socket.send(JSON.stringify(move));
      expect((await client.next()).accepted).toBe(true); expect(game.turn.points).toBe(0);
      client.socket.terminate(); client = connect(server.url); await client.opened;
      expect(await client.next()).toEqual(hub.current());
      client.socket.send(JSON.stringify(move)); expect((await client.next()).duplicate).toBe(true);
      game.input('one'); const changed = await client.next(); expect(changed.revision).toBe(first.revision + 1);
      expect(changed.turnPoints).toBe(100);
      client.socket.send(JSON.stringify({ type: 'sync', version: 1 })); expect(await client.next()).toEqual(hub.current());
      client.socket.send('{broken'); expect((await client.next()).code).toBe('invalid_json');
      client.socket.send(JSON.stringify(move)); expect((await client.next()).code).toBe('stale_revision');
      const endpoint = new URL(server.url.replace('ws:', 'http:')); endpoint.pathname = '/';
      expect((await fetch(endpoint)).status).toBe(404);
    } finally { client.socket.terminate(); await server.close(); }
  });

  test('rejects external origins, unexpected Host, wrong route and binary input', async () => {
    const server = await startStateWebSocket(new GameStateHub(), 0);
    try {
      for (const [url, headers] of [[server.url, { Origin: 'https://external.example' }],
        [server.url, { Host: 'external.example' }], [server.url.replace('/state', '/other'), {}]] as any[]) {
        const status = await new Promise<number>((resolve, reject) => {
          const upgrade = httpRequest(url.replace('ws:', 'http:'), { headers: {
            Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': 'cHVibGljLW9mZmxpbmUtdA==', ...headers } });
          upgrade.on('response', response => { response.resume(); resolve(response.statusCode); });
          upgrade.on('upgrade', (_response, socket) => { socket.destroy(); resolve(101); });
          upgrade.on('error', reject); upgrade.end();
        });
        expect(status).toBe(403);
      }
      const client = connect(server.url); await client.opened; await client.next();
      const closed = new Promise<number>(resolve => client.socket.once('close', code => resolve(code)));
      client.socket.send(Buffer.from('binary')); expect(await closed).toBe(1003);
      const oversized = connect(server.url); await oversized.opened; await oversized.next();
      const sizeClosed = new Promise<number>(resolve => oversized.socket.once('close', code => resolve(code)));
      oversized.socket.send('x'.repeat(16 * 1024 + 1)); expect(await sizeClosed).toBe(1009);
    } finally { await server.close(); }
  });
});
