import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import Config from '../src/Config';
import Game from '../src/Game';
import Turn from '../src/Turn';
import Player from '../src/Player';
import GameStateHub from '../src/GameStateHub';
import { stampCommand, parseCommand } from '../src/CorrelatedCommand';
import { NeuralDecision, simulatorState } from '../src/NeuralDecision';
import { instancesFromEnvironment } from '../src/DummkopfEnvironment';
import { DummkopfController, PersistentStateConnection } from '../src/DummkopfController';
import { publicGameState } from '../src/PublicGameState';
import { startStateWebSocket } from '../src/StateWebSocket';
import { NeuralPolicy, stateFeatures, actionFeatures, FEATURES_VERSION } from '../training/network.mjs';
import { RNG, Simulator, RULES_VERSION, legalActions as trainedActions } from '../training/engine.mjs';

class FakeDiscordClient extends EventEmitter {
  user: { id: string };
  ready = true;
  sent: { channelId: string; content: string; authorId: string }[] = [];
  handleSend: (content: string) => Promise<unknown> = async () => {};
  beforeFetch: (() => Promise<void>) | null = null;
  channels = { fetch: async (channelId: string) => {
    if (this.beforeFetch) await this.beforeFetch();
    return { guildId: 'guild', isTextBased: () => true, send: async payload => {
      this.sent.push({ channelId, content: payload.content, authorId: this.user.id });
      return this.handleSend(payload.content);
    } };
  } };
  constructor(id = 'host') { super(); this.user = { id }; }
  isReady() { return this.ready; }
  login() { return Promise.resolve('fake'); }
  destroy() {}
}
mock.module('discord.js', () => ({ Client: FakeDiscordClient,
  GatewayIntentBits: { Guilds: 1, GuildMessages: 2, MessageContent: 3 } }));
const { Bot_Host } = await import('../src/Bot');
const { attachDummkopfToDiscord } = await import('../src/DummkopfDiscord');

let directory: string, files: Record<string, string> = {}, log: ReturnType<typeof spyOn>;
const games: Game[] = [], cleanup: (() => Promise<void> | void)[] = [];
const roll = Game.roll;
const allTargets = [500, 1000, 3000, 10000];
const engineHash = createHash('sha256').update(readFileSync(new URL('../training/engine.mjs', import.meta.url))).digest('hex');
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'zilch-adapter-'));
  for (const [label, hidden] of [['tiny', [16]], ['medium', [32]], ['large', [64, 64]]] as const) {
    const rng = new RNG(915), model = new NeuralPolicy(rng, [...hidden]), simulator = new Simulator(rng, { target: 500 });
    simulator.dice = [1, 1, 1, 2, 3, 4];
    const record = model.select(simulator, rng, { temperature: 1 });
    model.learn(record, 1, .01); model.policy.update(.001, 1); model.value.update(.001, 1);
    const checkpoint = { schemaVersion: 3, network: model.weights(), optimizer: model.optimizer(), games: 8,
      rulesVersion: RULES_VERSION, featuresVersion: FEATURES_VERSION, engineHash, architecture: model.architecture(),
      config: { hidden: hidden[0], hiddenSizes: [...hidden], target: 3000, targets: allTargets } };
    files[label] = join(directory, label + '.json'); writeFileSync(files[label], JSON.stringify(checkpoint));
  }
});
beforeEach(() => {
  Config.config = { channels: ['channel', 'other-channel'], admins: ['owner'], Bot_Host: 'fake',
    timeout_gather: 60000, timeout_turn: 60000, alert_ending: false, alert_zilch: false };
  Game.roll = count => Array(count).fill(1);
  log = spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
  for (const game of games.splice(0)) game.release();
  Game.roll = roll; log.mockRestore();
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function gameWithDice(dice = [1, 1, 1, 2, 3, 4], target = 3000) {
  const game = new Game(() => {}, 'p0', target); games.push(game);
  game.join(new Player('p0', 'First', true)); game.join(new Player('p1', 'Second', true));
  game.start(); game.turn = new Turn(game, [...dice]); return game;
}
const features = (s, a) => actionFeatures(s, { ...a, remaining: a.remainingDice ?? a.remaining });
const actionKey = a => JSON.stringify([a.kind, a.points, [...(a.remainingDice ?? a.remaining)].sort(), a.free, a.upgradeFace ?? null]);
function ownerMessage(content: string, extra = {}) {
  return { id: 'message-' + Math.random(), guildId: 'guild', channelId: 'channel', content,
    author: { id: 'owner', bot: false }, ...extra };
}
function hostMessage(content: string, id = 'owner', channelId = 'channel') {
  return { ...ownerMessage(content), channelId, author: { id, username: id, bot: id !== 'owner' }, channel: { send() {} } };
}
function request(hub: GameStateHub, actionId = hub.current().legalActions[0]?.id, playerId = hub.current().currentPlayer?.id, type = 'validate_action') {
  const s = hub.current(); return { type, version: 1, requestId: 'r-' + Math.random(), gameId: s.gameId,
    channelId: s.channelId, revision: s.revision, playerId, actionId } as any;
}
async function until(predicate: () => boolean, timeout = 2500) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw Error('Timed out waiting for offline state');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

describe('shared trained CPU inference', () => {
  test('same encoder, legal features and deterministic choices for 930/1858/12034 models over all 923 dice multisets', () => {
    const sets: number[][] = [];
    const walk = (dice: number[], first: number) => {
      if (dice.length) sets.push(dice); if (dice.length === 6) return;
      for (let face = first; face <= 6; face++) walk([...dice, face], face);
    }; walk([], 1);
    const game = gameWithDice(), models = Object.entries(files).map(([label, file]) => ({ label,
      router: new NeuralDecision({ allrounder: file }), model: NeuralPolicy.load(JSON.parse(readFileSync(file, 'utf8')).network) }));
    let checked = 0;
    for (const dice of sets) {
      game.turn = new Turn(game, dice); game.turn.points = 400;
      game.players[0].score = -500; game.players[1].score = 2700; game.players[1].zilch = 4;
      const snapshot = publicGameState(game, 'game', 'channel', 1), s = simulatorState(snapshot);
      const simulator = new Simulator(new RNG(2), { target: 3000 }); Object.assign(simulator, s);
      expect(stateFeatures(simulator)).toEqual(stateFeatures(s));
      const trained = trainedActions(simulator), actual = snapshot.legalActions;
      expect(actual.map(actionKey).sort()).toEqual(trained.map(actionKey).sort());
      for (const a of actual) {
        expect(features(s, a)).toEqual(features(simulator, trained.find(t => actionKey(t) === actionKey(a)))); checked++;
      }
      for (const { router, model } of models) expect(actionKey(router.choose(snapshot).action)).toBe(actionKey(model.select(simulator, new RNG(7), { temperature: 0, epsilon: 0 }).action));
    }
    expect(sets.length).toBe(923); expect(checked).toBeGreaterThan(7000);
  }, 15000);

  test('legacy schema2, partial selections, final round and strongest opponent match shared features', () => {
    const c = JSON.parse(readFileSync(files.medium, 'utf8')); c.schemaVersion = 2; delete c.architecture;
    delete c.config.hiddenSizes; c.config.targets = [3000];
    const file = join(directory, 'legacy.json'); writeFileSync(file, JSON.stringify(c));
    const game = gameWithDice(), hub = new GameStateHub(); hub.begin(game, 'channel'); game.input('one');
    const snapshot = hub.current(), router = new NeuralDecision({ allrounder: file });
    expect(router.choose(snapshot).parameters).toBe(1858);
    expect(snapshot.legalActions.find(a => a.command === 'roll').points).toBe(0);
    game.join(new Player('p2', 'Third', true)); game.players[1].score = 600; game.players[2].score = 2400; game.ender = game.players[2];
    const s = simulatorState(publicGameState(game, 'game', 'channel', 2));
    expect(stateFeatures(s)[8]).toBe(.8); expect(s.ender).toBe(2);
  });

  test('target routing and fail-closed checkpoint/rules/features/untrained guards', () => {
    const router = new NeuralDecision({ allrounder: files.large, specialists: { 500: files.tiny, 1000: files.medium,
      3000: files.medium, 10000: files.large } });
    for (const [target, parameters] of [[500, 930], [1000, 1858], [3000, 1858], [10000, 12034]]) {
      const state = publicGameState(gameWithDice(undefined, target), 'game', 'channel', 1);
      expect(router.choose(state).parameters).toBe(parameters); expect(router.choose(state).profile).toBe('specialist-' + target);
    }
    const state = publicGameState(gameWithDice(), 'game', 'channel', 1);
    for (const [field, value] of [['featuresVersion', 999], ['rulesVersion', 'other'], ['engineHash', 'other'], ['games', 0]]) {
      const c = JSON.parse(readFileSync(files.medium, 'utf8')); c[field] = value;
      const file = join(directory, field + '.json'); writeFileSync(file, JSON.stringify(c));
      expect(() => new NeuralDecision({ allrounder: file }).choose(state)).toThrow();
    }
    const untrained = JSON.parse(readFileSync(files.medium, 'utf8')); untrained.optimizer.policy.t = 0;
    const file = join(directory, 'untrained.json'); writeFileSync(file, JSON.stringify(untrained));
    expect(() => new NeuralDecision({ allrounder: file }).choose(state)).toThrow('trained');
    const badArchitecture = JSON.parse(readFileSync(files.medium, 'utf8')); badArchitecture.architecture.parameters = 1;
    const architectureFile = join(directory, 'bad-architecture.json'); writeFileSync(architectureFile, JSON.stringify(badArchitecture));
    expect(() => new NeuralDecision({ allrounder: architectureFile }).choose(state)).toThrow('architecture');
    expect(() => new NeuralDecision({ specialists: { 3000: '/missing/checkpoint.json' }, allrounder: files.large }).choose(state)).toThrow();
    expect(new NeuralDecision({ specialists: { 3000: '/missing/checkpoint.json' }, allrounder: files.large,
      allowAllrounderFallback: true }).choose(state).profile).toBe('allrounder-fallback');
    expect(() => new NeuralDecision({ allrounder: files.large }).choose(publicGameState(gameWithDice(undefined, 700), 'game', 'channel', 1))).toThrow('target');
  });

  test('coordinator manifest routes trained specialists and supports a pinned allrounder/profile', () => {
    const specs = [['tiny-500', [500], files.tiny], ['medium-1000-3000', [1000, 3000], files.medium], ['large-10000', [10000], files.large]];
    const profiles = specs.map(([id, targets, file]: any) => {
      const folder = join(directory, 'profiles', id); mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'checkpoint-00000008.json'), readFileSync(file));
      return { id, targets, directory: 'profiles/' + id };
    });
    const file = join(directory, 'profiles.json');
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, mode: 'specialist-coordinator', profiles,
      routing: { 500: 'tiny-500', 1000: 'medium-1000-3000', 3000: 'medium-1000-3000', 10000: 'large-10000' },
      allrounder: { checkpoint: files.large } }));
    const router = new NeuralDecision({ manifest: file });
    for (const [target, parameters] of [[500, 930], [1000, 1858], [3000, 1858], [10000, 12034]])
      expect(router.choose(publicGameState(gameWithDice(undefined, target), 'game', 'channel', 1)).parameters).toBe(parameters);
    const state = publicGameState(gameWithDice(), 'game', 'channel', 1);
    expect(new NeuralDecision({ manifest: file, profile: 'allrounder' }).choose(state).profile).toBe('allrounder');
    expect(new NeuralDecision({ manifest: file, profile: 'medium-1000-3000' }).choose(state).parameters).toBe(1858);
    expect(() => new NeuralDecision({ manifest: file, profile: 'tiny-500' }).choose(state)).toThrow('target');
    const untrainedTarget = JSON.parse(readFileSync(files.medium, 'utf8')); untrainedTarget.targetGames = { 1000: 0, 3000: 8 };
    const untrainedFile = join(directory, 'untrained-target.json'); writeFileSync(untrainedFile, JSON.stringify(untrainedTarget));
    expect(() => new NeuralDecision({ allrounder: untrainedFile }).choose(publicGameState(gameWithDice(undefined, 1000), 'game', 'channel', 1))).toThrow('training games');
  });

  test('versioned inference-only exports retain source weights and shared CPU selection without optimizer/RNG files', () => {
    const manifestFile = new URL('../models/manifest.json', import.meta.url), manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    const router = new NeuralDecision({ manifest: manifestFile.pathname }), rng = new RNG(82);
    let compared = 0;
    for (const record of manifest.models) {
      const bytes = readFileSync(new URL('../models/' + record.file, import.meta.url)), exported = JSON.parse(bytes.toString());
      expect(bytes.length).toBe(record.bytes); expect(createHash('sha256').update(bytes).digest('hex')).toBe(record.sha256);
      for (const field of ['optimizer', 'rngState', 'pendingRecords', 'history']) expect(exported[field]).toBeUndefined();
      if (existsSync(exported.source.checkpoint)) {
        const originalBytes = readFileSync(exported.source.checkpoint), full = JSON.parse(originalBytes.toString());
        expect(createHash('sha256').update(originalBytes).digest('hex')).toBe(exported.source.sha256);
        expect(exported.network).toEqual(full.network);
      }
      const shared = NeuralPolicy.load(exported.network), target = exported.targets[0];
      const selected = record.id === 'allrounder' ? new NeuralDecision({ manifest: manifestFile.pathname, profile: 'allrounder' }) : router;
      const game = gameWithDice(undefined, target);
      for (let n = 0; n < 60; n++) {
        game.turn = new Turn(game, Array.from({ length: 6 }, () => rng.int(6) + 1)); game.turn.points = 400;
        const state = publicGameState(game, 'game', 'channel', n + 1), s = simulatorState(state);
        expect(actionKey(selected.choose(state).action)).toBe(actionKey(shared.select(s, rng, { temperature: 0, epsilon: 0 }).action)); compared++;
      }
    }
    expect(compared).toBe(240);
    expect(manifest.models.find(m => m.id === 'tiny-500').status).toBe('final-stopped-training-snapshot');
    const bad = JSON.parse(readFileSync(new URL('../models/tiny-500.json', import.meta.url), 'utf8'));
    bad.source.updates = 0; const file = join(directory, 'bad-inference.json'); writeFileSync(file, JSON.stringify(bad));
    expect(() => new NeuralDecision({ allrounder: file }).choose(publicGameState(gameWithDice(undefined, 500), 'game', 'channel', 1))).toThrow('trained');
    const wrongEngine = { ...bad, source: { ...bad.source, updates: 1 }, engineHash: 'wrong' };
    const badFile = join(directory, 'bad-inference-engine.json'); writeFileSync(badFile, JSON.stringify(wrongEngine));
    expect(() => new NeuralDecision({ allrounder: badFile }).choose(publicGameState(gameWithDice(undefined, 500), 'game', 'channel', 1))).toThrow('engine');
    const tampered = { ...manifest, models: manifest.models.map(m => ({ ...m, file: new URL('../models/' + m.file, import.meta.url).pathname, sha256: '0'.repeat(64) })) };
    const badManifest = join(directory, 'tampered-model-manifest.json'); writeFileSync(badManifest, JSON.stringify(tampered));
    expect(() => new NeuralDecision({ manifest: badManifest }).choose(publicGameState(gameWithDice(undefined, 500), 'game', 'channel', 1))).toThrow('hash');
  });
});

describe('atomic real Discord arrival', () => {
  test('stale after successful validation, wrong author/channel/command, malformed stamp and duplicate delivery cannot mutate game', async () => {
    const host = new Bot_Host(0); cleanup.push(() => { if ((host as any).game) host.cleanup('test'); });
    await host.onMessage(hostMessage('!rapid')); await host.onMessage(hostMessage('!join', 'p0')); await host.onMessage(hostMessage('!goes'));
    const initial = host.stateHub.current(), move = request(host.stateHub, initial.legalActions[0].id, 'owner');
    expect(host.stateHub.validate(move).accepted).toBe(true);
    expect((await host.onMessage(hostMessage(stampCommand(move.actionId, move), 'p0'))).code).toBe('wrong_author');
    expect((await host.onMessage(hostMessage(stampCommand(move.actionId, move), 'owner', 'other-channel'))).code).toBe('wrong_channel');
    expect((await host.onMessage(hostMessage(stampCommand('bank', move)))).code).toBe('command_mismatch');
    expect(host.stateHub.current()).toBe(initial);
    await host.onMessage(hostMessage('one')); const partial = host.stateHub.current();
    expect((await host.onMessage(hostMessage(stampCommand(move.actionId, move)))).code).toBe('stale_revision');
    await host.onMessage(hostMessage('ones bank\n||zilch-action:v2:broken||')); expect(host.stateHub.current()).toBe(partial);
    const fresh = { ...request(host.stateHub, 'one roll', 'owner'), revision: (host.stateHub as any).snapshot.revision }, stamped = stampCommand('one roll', fresh);
    expect((await host.onMessage(hostMessage(stamped))).accepted).toBe(true);
    const after = host.stateHub.current(); expect(after.revision).toBeGreaterThan(partial.revision);
    expect((await host.onMessage(hostMessage(stamped))).code).toBe('duplicate_action'); expect(host.stateHub.current()).toBe(after);
    expect(parseCommand('151r')).toBeNull(); expect(parseCommand('bank\n||zilch-action:v1:broken||')).toBe('invalid');
  });
});

describe('owner activation, persistent connections and visible bot self-play', () => {
  test('two persistent fake Discord clients stay passive, join once, legally play each other and clear activation at game end', async () => {
    const host = new Bot_Host(0); cleanup.push(() => { if ((host as any).game) host.cleanup('test'); });
    await host.onMessage(hostMessage('!custom 500'));
    const server = await startStateWebSocket(host.stateHub, 0); cleanup.push(() => server.close());
    const clients = [new FakeDiscordClient('p0'), new FakeDiscordClient('p1')];
    const bridges = clients.map((client, index) => {
      client.handleSend = content => host.onMessage(hostMessage(content, client.user.id));
      return attachDummkopfToDiscord(client as any, { name: index ? 'challenger' : 'dummkopf', playerId: client.user.id,
        guildId: 'guild', channelId: 'channel', ownerId: 'owner', wsUrl: server.url, token: undefined, dryRun: false,
        routes: { allrounder: files.medium } }, () => {}, 10);
    }); cleanup.push(() => bridges.forEach(b => b.stop()));
    await until(() => bridges.every(b => b.controller.currentState?.gameId === host.stateHub.current().gameId));
    expect(clients.flatMap(c => c.sent)).toHaveLength(0);
    const wrong = [ownerMessage('!bot all', { guildId: 'wrong' }), ownerMessage('!bot all', { channelId: 'wrong' }),
      ownerMessage('!bot all', { author: { id: 'someone', bot: false } }), ownerMessage('!bot all', { author: { id: 'owner', bot: true } })];
    for (const message of wrong) clients.forEach(c => c.emit('messageCreate', message));
    await new Promise(resolve => setTimeout(resolve, 20)); expect(clients.flatMap(c => c.sent)).toHaveLength(0);
    const activation = ownerMessage('!bot all'); clients.forEach(c => c.emit('messageCreate', activation));
    await until(() => host.stateHub.current().players.length === 3);
    clients.forEach(c => c.emit('messageCreate', activation));
    expect(clients.flatMap(c => c.sent).filter(m => m.content === '!join')).toHaveLength(2);
    // Remove the owner from this test lobby so the two fake Discord identities play each other.
    const game: Game = (host as any).game; game.players = game.players.filter(p => p.id !== 'owner');
    await host.onMessage(hostMessage('!goes', 'p0'));
    await until(() => host.stateHub.current().phase === 'ended');
    expect(host.stateHub.current().players.map(p => p.id).sort()).toEqual(['p0', 'p1']);
    for (const client of clients) expect(client.sent.some(m => m.content !== '!join' && !m.content.includes('zilch-action'))).toBe(true);
    await until(() => bridges.every(b => b.controller.activeGameId === null));
    const count = clients.flatMap(c => c.sent).length;
    await host.onMessage(hostMessage('!custom 500')); await new Promise(resolve => setTimeout(resolve, 25));
    expect(clients.flatMap(c => c.sent)).toHaveLength(count);
  }, 10000);

  test('stop/off cancels pending async delivery; Discord reconnect only resumes an explicitly activated game', async () => {
    const game = gameWithDice(), hub = new GameStateHub(); hub.begin(game, 'channel');
    const server = await startStateWebSocket(hub, 0); cleanup.push(() => server.close());
    const client = new FakeDiscordClient('p0'); let release: () => void;
    client.beforeFetch = () => new Promise<void>(resolve => { release = resolve; });
    client.handleSend = async content => {
      if (game.isActivePlayer('p0')) game.input(content);
    };
    const bridge = attachDummkopfToDiscord(client as any, { name: 'dummkopf', playerId: 'p0', guildId: 'guild',
      channelId: 'channel', ownerId: 'owner', wsUrl: server.url, token: undefined, dryRun: false, routes: { allrounder: files.medium } }, () => {}, 10);
    cleanup.push(() => bridge.stop()); await until(() => !!bridge.controller.currentState);
    client.emit('messageCreate', ownerMessage('!bot')); await until(() => !!release);
    client.emit('messageCreate', ownerMessage('!bot off')); release(); await new Promise(resolve => setTimeout(resolve, 20));
    expect(client.sent).toHaveLength(0); expect(bridge.controller.activeGameId).toBeNull();
    client.ready = false; client.emit('shardDisconnect'); client.ready = true; client.emit('shardResume');
    await new Promise(resolve => setTimeout(resolve, 20)); expect(client.sent).toHaveLength(0);
    client.beforeFetch = null; client.emit('messageCreate', ownerMessage('!bot'));
    const before = hub.current().revision;
    await until(() => client.sent.length > 0); expect(hub.current().revision).toBeGreaterThan(before);
  });

  test('Discord interruption cancels unsent work and resumes only the activated game', async () => {
    const game = gameWithDice(), hub = new GameStateHub(); hub.begin(game, 'channel');
    const server = await startStateWebSocket(hub, 0); cleanup.push(() => server.close());
    const client = new FakeDiscordClient('p0'); let release: () => void;
    client.beforeFetch = () => new Promise<void>(resolve => { release = resolve; });
    const bridge = attachDummkopfToDiscord(client as any, { name: 'dummkopf', playerId: 'p0', guildId: 'guild', channelId: 'channel', ownerId: 'owner',
      wsUrl: server.url, token: undefined, dryRun: false, routes: { allrounder: files.medium } }, () => {}, 10);
    cleanup.push(() => bridge.stop()); await until(() => !!bridge.controller.currentState);
    client.emit('messageCreate', ownerMessage('!bot')); await until(() => !!release);
    client.ready = false; client.emit('shardDisconnect'); release();
    await new Promise(resolve => setTimeout(resolve, 30)); expect(client.sent).toHaveLength(0);
    expect(bridge.controller.activeGameId).toBe(hub.current().gameId);
    client.beforeFetch = null; client.ready = true; client.emit('shardResume');
    await until(() => client.sent.length === 1);
    expect(client.sent[0].content).not.toContain('zilch-action');
    await new Promise(resolve => setTimeout(resolve, 40)); expect(client.sent).toHaveLength(1);
  });

  test('reconnect and duplicate sync cannot repeat a sent revision; new state acknowledges progress; dry-run stays silent', async () => {
    const game = gameWithDice(), hub = new GameStateHub(); hub.begin(game, 'channel');
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>(resolve => server.once('listening', resolve));
    cleanup.push(() => new Promise<void>(resolve => { for (const s of server.clients) s.terminate(); server.close(() => resolve()); }));
    let connections = 0, delivered = 0; const outbound: string[] = [];
    server.on('connection', socket => { connections++; socket.send(JSON.stringify(hub.current()));
      socket.on('message', raw => { const message = JSON.parse(raw.toString()); outbound.push(message.type);
        if (message.type === 'sync') socket.send(JSON.stringify(hub.current())); }); });
    const options = { name: 'dummkopf', playerId: 'p0', guildId: 'guild', channelId: 'channel', ownerId: 'owner', replyDelayMs: 30,
      dryRun: false, choose: state => new NeuralDecision({ allrounder: files.medium }).choose(state), delivery: { async send(_channel, content) {
        expect(content).not.toContain('zilch-action'); expect(content).not.toContain('\n'); delivered++; } } };
    const controller = new DummkopfController(options); controller.setDiscordReady(true);
    const url = `ws://127.0.0.1:${(server.address() as any).port}/state`, connection = new PersistentStateConnection(url, controller, 10);
    connection.start(); cleanup.push(() => connection.stop()); await until(() => !!controller.currentState);
    controller.onDiscord(ownerMessage('!bot')); await until(() => delivered === 1);
    for (const socket of server.clients) socket.terminate(); await until(() => connections === 2 && !!controller.currentState);
    await new Promise(resolve => setTimeout(resolve, 70)); expect(delivered).toBe(1);
    game.input('one roll'); for (const socket of server.clients) socket.send(JSON.stringify(hub.current()));
    await until(() => delivered === 2);
    for (const socket of server.clients) socket.send(JSON.stringify(hub.current()));
    await new Promise(resolve => setTimeout(resolve, 70)); expect(delivered).toBe(2);
    expect(outbound.every(type => type === 'sync')).toBe(true);
    const reports: any[] = [], dry = new DummkopfController({ ...options, dryRun: true, report: (event, details) => reports.push({ event, ...details }) });
    dry.setDiscordReady(true); const socket = new WebSocket(url); dry.attach(socket); cleanup.push(() => { dry.disconnect(); socket.terminate(); });
    await until(() => !!dry.currentState); dry.onDiscord(ownerMessage('!bot')); await until(() => reports.some(r => r.event === 'dry_run'));
    expect(delivered).toBe(2);
  });

});

test('plain command waits about one second, cancels stale work and waits for a distinct server revision', async () => {
  const game = gameWithDice(), state = publicGameState(game, 'delay-game', 'channel', 1);
  class Socket extends EventEmitter { readyState = WebSocket.OPEN; send() {} }
  const socket = new Socket(), sent: { content: string; at: number }[] = [], reports: any[] = [];
  const controller = new DummkopfController({ name: 'dummkopf', playerId: 'p0', guildId: 'guild', channelId: 'channel', ownerId: 'owner',
    dryRun: false, choose: s => new NeuralDecision({ allrounder: files.medium }).choose(s), report: (event, details) => reports.push({ event, ...details }),
    delivery: { async send(_channel, content, canSend) { if (!canSend()) return false; sent.push({ content, at: Date.now() }); } } });
  cleanup.push(() => controller.disconnect()); controller.setDiscordReady(true); controller.attach(socket as any);
  const publish = s => socket.emit('message', Buffer.from(JSON.stringify(s)));
  publish(state); const arrival = Date.now(); controller.onDiscord(ownerMessage('!bot'));
  await new Promise(resolve => setTimeout(resolve, 300)); publish(state); expect(sent).toHaveLength(0);
  await until(() => sent.length === 1, 1800); const delay = sent[0].at - arrival;
  expect(delay).toBeGreaterThanOrEqual(990); expect(delay).toBeLessThan(2000);
  expect(sent[0].content).not.toMatch(/zilch-action|\|\||\n/);
  publish(state); await new Promise(resolve => setTimeout(resolve, 100)); expect(sent).toHaveLength(1);
  publish({ ...state, revision: 2 }); await new Promise(resolve => setTimeout(resolve, 200));
  publish({ ...state, revision: 3, currentPlayer: { id: 'p1', seat: 1 } });
  await new Promise(resolve => setTimeout(resolve, 1050)); expect(sent).toHaveLength(1);
  publish({ ...state, revision: 4 }); await until(() => sent.length === 2, 1800);
  expect(reports.filter(r => r.event === 'delivered').map(r => r.revision)).toEqual([1, 4]);
  writeFileSync('/tmp/zilch-plain-reply-timing.json', JSON.stringify({ firstReplyMs: delay,
    commands: sent.map(s => s.content), deliveredRevisions: [1, 4], plainText: true, staleDelayCancelled: true, duplicateStateIgnored: true }));
}, 7000);

test('Discord ACK gates snapshots, reconnect sees last ACK and join/end publications stay in order', async () => {
  const host = new Bot_Host(0), pending: { text: string; resolve(value: unknown): void }[] = [], published: any[] = [];
  cleanup.push(() => { if ((host as any).game) host.cleanup('test'); });
  host.stateHub.subscribe(s => published.push(s));
  const channel = { send(text) { return new Promise(resolve => pending.push({ text, resolve })); } };
  const message = (content, id = 'owner') => ({ ...hostMessage(content, id), channel });
  const opening = host.onMessage(message('!rapid')); await until(() => pending.length === 1);
  expect(host.stateHub.current().phase).toBe('idle');
  const ws = await host.enableStateWebSocket(0); cleanup.push(() => host.closeStateWebSocket());
  const connectedState = () => new Promise<any>((resolve, reject) => {
    const socket = new WebSocket(ws); socket.once('error', reject);
    socket.once('message', raw => { socket.close(); resolve(JSON.parse(raw.toString())); });
  });
  expect((await connectedState()).phase).toBe('idle');
  const joining = host.onMessage(message('!join', 'p0')); await until(() => pending.length === 2);
  pending[1].resolve({ id: 'join-ack' }); await new Promise(resolve => setTimeout(resolve, 20)); expect(published).toHaveLength(0);
  pending[0].resolve({ id: 'start-ack' }); await Promise.all([opening, joining]);
  expect(published.map(s => s.players.length)).toEqual([1, 2]);
  expect((await connectedState()).players).toHaveLength(2);
  const oldGame = host.stateHub.current().gameId, resetting = host.onMessage(message('!reset'));
  await until(() => pending.length === 3); expect(host.stateHub.current().phase).toBe('lobby');
  pending[2].resolve({ id: 'end-ack' }); await resetting; expect(host.stateHub.current().phase).toBe('ended');
  const next = host.onMessage(message('!turbo')); await until(() => pending.length === 4);
  expect((await connectedState()).gameId).toBe(oldGame);
  pending[3].resolve({ id: 'new-start-ack' }); await next;
  expect(host.stateHub.current().gameId).not.toBe(oldGame); expect(host.stateHub.current().phase).toBe('lobby');
});

test('a rejected Discord game send never publishes its playable snapshot', async () => {
  const host = new Bot_Host(0); let rejectSend = false;
  cleanup.push(() => { if ((host as any).game) host.cleanup('test'); });
  const channel = { send() { return rejectSend ? Promise.reject(Error('offline Discord failure')) : Promise.resolve({ id: 'ack' }); } };
  const message = (content, id = 'owner') => ({ ...hostMessage(content, id), channel });
  await host.onMessage(message('!rapid')); await host.onMessage(message('!join', 'p0')); await host.onMessage(message('!goes'));
  const acknowledged = host.stateHub.current(); rejectSend = true;
  await host.onMessage(message('one roll')); expect(host.stateHub.current()).toBe(acknowledged);
  expect((host as any).game.turn.points).toBe(100);
  rejectSend = false; await host.onMessage(message('one roll'));
  expect(host.stateHub.current().turnPoints).toBe(200); expect(host.stateHub.current().revision).toBeGreaterThan(acknowledged.revision);
});

test('ordinary bot commands use the real host turn/channel rules and Discord message IDs deduplicate delivery', async () => {
  const host = new Bot_Host(0); cleanup.push(() => { if ((host as any).game) host.cleanup('test'); });
  await host.onMessage(hostMessage('!rapid')); await host.onMessage(hostMessage('!join', 'p0')); await host.onMessage(hostMessage('!goes'));
  const before = host.stateHub.current();
  await host.onMessage(hostMessage('one roll', 'p0')); expect(host.stateHub.current()).toBe(before);
  await host.onMessage(hostMessage('one roll', 'owner', 'unconfigured-channel')); expect(host.stateHub.current()).toBe(before);
  const command = hostMessage('one roll'); await host.onMessage(command);
  const after = host.stateHub.current(); expect(after.turnPoints).toBe(100);
  await host.onMessage(command); expect(host.stateHub.current()).toBe(after);
  await host.onMessage(hostMessage('one roll')); expect(host.stateHub.current().turnPoints).toBe(200);
});

test('host ignores its own Discord alerts and commands while other bot players still join and move', async () => {
  const host = new Bot_Host(0), sent: string[] = [];
  (host as any).client.user = { id: 'host' };
  cleanup.push(() => { if ((host as any).game) host.cleanup('test'); });
  const channel = { async send(text: string) { sent.push(text); return { id: 'ack-' + sent.length }; } };
  const message = (content: string, id = 'owner') => ({ ...hostMessage(content, id), channel });
  await host.onMessage(message('!rapid')); const lobby = host.stateHub.current(), initialSent = sent.length;
  await host.onMessage(message('!join', 'host'));
  expect(host.stateHub.current()).toBe(lobby); expect(sent).toHaveLength(initialSent);
  await host.onMessage(message('!join', 'p0')); expect(host.stateHub.current().players).toHaveLength(2);
  await host.onMessage(message('!goes')); const before = host.stateHub.current(), count = sent.length;
  for (const text of ['! **4** ZILCH!', '!! **3 4 2 3** ZILCH!', 'unknown command. try `!help`.', '!help', '!reset']) {
    await host.onMessage(message(text, 'host'));
    expect(host.stateHub.current()).toBe(before); expect(sent).toHaveLength(count);
  }
  await host.onMessage(message('ones bank')); expect(host.stateHub.current().currentPlayer.id).toBe('p0');
  await host.onMessage(message('one roll', 'p0')); expect(host.stateHub.current().turnPoints).toBe(100);
  expect(sent.some(text => text === 'unknown command. try `!help`.')).toBe(false);
});

test('plus repeats the previous scoring roll, clears at a new turn and never enters the bang-command parser', async () => {
  const host = new Bot_Host(0), sent: string[] = [];
  cleanup.push(() => { if ((host as any).game) host.cleanup('test'); });
  const channel = { async send(text: string) { sent.push(text); return { id: 'ack-' + sent.length }; } };
  const message = (content: string, id = 'owner') => ({ ...hostMessage(content, id), channel });
  await host.onMessage(message('!rapid')); await host.onMessage(message('!join', 'p0')); await host.onMessage(message('!goes'));
  await host.onMessage(message('one roll')); await host.onMessage(message('+'));
  expect(host.stateHub.current().turnPoints).toBe(200); expect(host.stateHub.current().dice).toHaveLength(4);
  await host.onMessage(message('one bank')); const next = host.stateHub.current();
  await host.onMessage(message('+', 'p0')); expect(host.stateHub.current()).toBe(next);
  const game = (host as any).game; game.state = 2; game.ender = game.players[0]; game.players[0].score = 3800;
  await host.onMessage(message('one roll', 'p0')); await host.onMessage(message('+', 'p0'));
  expect(host.stateHub.current().turnPoints).toBe(200); expect(host.stateHub.current().phase).toBe('final-round');
  expect(sent.some(text => text === 'unknown command. try `!help`.')).toBe(false);
});

test('environment-only endpoints/tokens, distinct identities, per-instance model routes and dry-run default', () => {
  const scope = { DUMMKOPF_BOT_ID: '100000000000000001', DUMMKOPF_GUILD_ID: '100000000000000002',
    DUMMKOPF_CHANNEL_ID: '100000000000000003', DUMMKOPF_OWNER_ID: '100000000000000004' };
  const base = { ...scope, DUMMKOPF_WS_URL: 'ws://localhost:12345/state', DUMMKOPF_CHECKPOINT: files.large };
  expect(instancesFromEnvironment(base, false)[0].dryRun).toBe(true);
  expect(instancesFromEnvironment({ ...scope, DUMMKOPF_WS_URL: base.DUMMKOPF_WS_URL }, false)[0].routes.manifest).toEndWith('/models/manifest.json');
  expect(() => instancesFromEnvironment(base, true)).toThrow('TOKEN');
  for (const id of Object.keys(scope)) expect(() => instancesFromEnvironment({ ...base, [id]: undefined }, false)).toThrow('BOT_ID');
  expect(() => instancesFromEnvironment({ ...base, DUMMKOPF_WS_URL: 'ws://token:secret@localhost/state' }, false)).toThrow('credentials');
  const env = { ...base, DUMMKOPF_INSTANCES: 'dummkopf,challenger', DUMMKOPF_CHALLENGER_BOT_ID: '123456789012345678',
    DUMMKOPF_CHALLENGER_CHECKPOINT: files.medium, DUMMKOPF_TOKEN: 'fake-one', DUMMKOPF_CHALLENGER_TOKEN: 'fake-two' };
  const instances = instancesFromEnvironment(env, true); expect(instances).toHaveLength(2);
  expect(instances[1].routes.allrounder).toBe(files.medium);
  expect(() => instancesFromEnvironment({ ...env, DUMMKOPF_CHALLENGER_BOT_ID: instances[0].playerId }, true)).toThrow('identities');
  expect(() => instancesFromEnvironment({ ...env, DUMMKOPF_CHALLENGER_TOKEN: 'fake-one' }, true)).toThrow('tokens');
});
