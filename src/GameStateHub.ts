import { randomUUID } from 'node:crypto';
import Game, { Game_Event } from './Game';
import { publicGameState, PublicGameState } from './PublicGameState';

export type ActionRequest = { type: 'validate_action' | 'validate_join'; version: 1; requestId: string;
  gameId: string; channelId: string; revision: number; playerId: string; actionId: string };
export type ActionValidation = { type: 'action_validation'; version: 1; requestId: string;
  accepted: boolean; code: string; duplicate?: boolean; gameId: string | null;
  revision: number; command?: string };

function freeze<T>(object: T): T {
  if (object && typeof object === 'object') {
    Object.values(object).forEach(value => freeze(value)); Object.freeze(object);
  }
  return object;
}

/** Public snapshots and a synchronous arrival guard; WebSocket validation is read-only. */
export default class GameStateHub {
  private game: Game | null = null;
  private gameId: string | null = null;
  private channelId: string | null = null;
  private result: PublicGameState['result'] = null;
  private snapshot = freeze(publicGameState(null, null, null, 0));
  private published = this.snapshot;
  private listeners = new Set<(state: PublicGameState) => void>();
  private requests = new Map<string, { fingerprint: string; response: ActionValidation; expires: number }>();
  private consumed = new Map<string, { fingerprint: string; expires: number }>();

  constructor(private publication?: (state: PublicGameState, publish: () => void) => void) {}

  current(): PublicGameState { return this.published; }

  subscribe(listener: (state: PublicGameState) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  begin(game: Game, channelId: string): void {
    this.game = game; this.gameId = randomUUID(); this.channelId = channelId;
    this.result = null; this.requests.clear(); this.consumed.clear();
    game.registerCallback(Game_Event.STATE, () => {
      if (this.game === game && !this.result) this.publish();
    });
    game.registerCallback(Game_Event.END, data => {
      if (this.game === game) this.finish(data.reason ?? 'finished', data.winnerId ?? null);
    });
    this.snapshot = freeze(publicGameState(game, this.gameId, channelId, 1));
    this.broadcast();
  }

  finish(reason: string, winnerId: string | null = null): void {
    if (!this.game || this.result) return;
    this.result = { reason, winnerId }; this.publish();
  }

  private publish(): void {
    const next = publicGameState(this.game, this.gameId, this.channelId, this.snapshot.revision, this.result);
    if (JSON.stringify(next) === JSON.stringify(this.snapshot)) return;
    next.revision++; this.snapshot = freeze(next); this.broadcast();
  }

  private broadcast(): void {
    const state = this.snapshot;
    const publish = () => { this.published = state; for (const listener of this.listeners) listener(state); };
    if (this.publication) this.publication(state, publish); else publish();
  }

  validate(input: unknown): ActionValidation {
    const request = input as Partial<ActionRequest>, state = this.snapshot;
    const requestId = typeof request?.requestId === 'string' ? request.requestId.slice(0, 128) : '';
    const reply = (code: string, command?: string): ActionValidation => ({ type: 'action_validation', version: 1,
      requestId, accepted: code === 'ok', code, gameId: state.gameId, revision: state.revision,
      ...(command ? { command } : {}) });
    if (!request || !['validate_action', 'validate_join'].includes(request.type) || request.version !== 1) return reply('unsupported_message');
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(request.requestId ?? '') ||
      !Number.isSafeInteger(request.revision) || typeof request.gameId !== 'string' ||
      typeof request.channelId !== 'string' || typeof request.playerId !== 'string' || typeof request.actionId !== 'string')
      return reply('invalid_request');
    const fingerprint = this.fingerprint(request as ActionRequest);
    const now = Date.now();
    for (const [id, entry] of this.requests) if (entry.expires <= now) this.requests.delete(id);
    const previous = this.requests.get(request.requestId);
    if (previous && previous.fingerprint !== fingerprint) return reply('request_id_conflict');
    if (request.gameId !== state.gameId) return reply('wrong_game');
    if (request.channelId !== state.channelId) return reply('wrong_channel');
    // Lobby joins commute: another player's join may advance the revision without
    // invalidating this identity's join. Moves always require the exact revision.
    if (request.type === 'validate_join' ? request.revision < 1 || request.revision > state.revision : request.revision !== state.revision)
      return reply('stale_revision');
    if (request.type === 'validate_join') {
      if (state.phase !== 'lobby') return reply('game_not_lobby');
      if (state.players.some(p => p.id === request.playerId)) return reply('already_joined');
      if (request.actionId !== '!join') return reply('illegal_action');
    } else {
      if (state.phase !== 'playing' && state.phase !== 'final-round') return reply('game_not_active');
      if (request.playerId !== state.currentPlayer?.id) return reply('wrong_player');
    }
    const action = request.type === 'validate_join' ? { command: '!join' } : state.legalActions.find(a => a.id === request.actionId);
    if (!action) return reply('illegal_action');
    if (previous) return { ...previous.response, duplicate: true };
    const response = reply('ok', action.command);
    this.requests.set(request.requestId, { fingerprint, response: freeze({ ...response }), expires: now + 120000 });
    if (this.requests.size > 1000) this.requests.delete(this.requests.keys().next().value);
    return response;
  }

  private fingerprint(request: ActionRequest): string {
    return JSON.stringify([request.type, request.gameId, request.channelId, request.revision, request.playerId, request.actionId]);
  }

  /** Called only at Discord arrival. No await between validation, consumption and the source mutation. */
  execute(request: ActionRequest, authorId: string, channelId: string, command: string, apply: () => void): ActionValidation {
    const fail = (code: string): ActionValidation => ({ type: 'action_validation', version: 1,
      requestId: typeof request?.requestId === 'string' ? request.requestId : '', accepted: false,
      code, gameId: this.snapshot.gameId, revision: this.snapshot.revision });
    if (!request || request.playerId !== authorId) return fail('wrong_author');
    if (request.channelId !== channelId) return fail('wrong_channel');
    const now = Date.now();
    for (const [id, entry] of this.consumed) if (entry.expires <= now) this.consumed.delete(id);
    const fingerprint = this.fingerprint(request), previous = this.consumed.get(request.requestId);
    if (previous) return fail(previous.fingerprint === fingerprint ? 'duplicate_action' : 'request_id_conflict');
    const validation = this.validate(request);
    if (!validation.accepted) return validation;
    if (command !== validation.command) return fail('command_mismatch');
    this.consumed.set(request.requestId, { fingerprint, expires: now + 120000 });
    if (this.consumed.size > 1000) this.consumed.delete(this.consumed.keys().next().value);
    apply();
    return validation;
  }
}
