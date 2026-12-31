import { WebSocket } from 'ws';
import type { PublicGameState } from './PublicGameState';
import type { Decision } from './NeuralDecision';

export type BotScope = { name: string; playerId: string; guildId: string; channelId: string; ownerId: string };
export type DiscordInput = { id: string; guildId: string; channelId: string; content: string; author: { id: string; bot: boolean } };
export type Delivery = { send(channelId: string, content: string, canSend?: () => boolean): Promise<unknown> };
export type ControllerOptions = BotScope & { dryRun: boolean; choose(state: PublicGameState): Decision;
  delivery: Delivery; report?(event: string, details?: Record<string, unknown>): void; replyDelayMs?: number };
type Pending = { state: PublicGameState; epoch: number; receivedAt: number; timer: ReturnType<typeof setTimeout> };

/** One ordinary Discord command per acknowledged server revision, after a reply delay. */
export class DummkopfController {
  private socket: WebSocket | null = null;
  private state: PublicGameState | null = null;
  private stateReceivedAt = 0;
  private activationAt = 0;
  private epoch = 0;
  private activation: string | null = null;
  private pending: Pending | null = null;
  private awaiting: { gameId: string; revision: number } | null = null;
  private attempted = new Set<string>();
  private messages = new Set<string>();
  private joinedGames = new Set<string>();
  private sending = false;
  private discordReady = false;
  constructor(private options: ControllerOptions) {}
  private report(event: string, details = {}) { this.options.report?.(event, { name: this.options.name, ...details }); }
  get activeGameId() { return this.activation; }
  get currentState() { return this.state; }
  get connected() { return Boolean(this.socket?.readyState === WebSocket.OPEN); }
  setDiscordReady(ready: boolean) { this.discordReady = ready; if (!ready) this.cancel(); else this.consider(); }
  attach(socket: WebSocket) {
    this.disconnect(); this.socket = socket;
    const epoch = this.epoch;
    socket.on('message', raw => {
      if (epoch !== this.epoch) return;
      try { this.receive(JSON.parse(raw.toString())); }
      catch { this.report('invalid_ws_message'); this.cancel(); this.state = null; }
    });
    socket.on('close', () => { if (epoch === this.epoch) this.disconnect(); });
    socket.on('error', () => { if (epoch === this.epoch) this.report('ws_error'); });
    socket.on('open', () => { if (epoch === this.epoch) socket.send(JSON.stringify({ type: 'sync', version: 1 })); });
  }
  disconnect() { this.cancel(); this.socket = null; this.state = null; this.epoch++; }
  private cancel() { if (this.pending) clearTimeout(this.pending.timer); this.pending = null; }
  private key(s: PublicGameState) { return `${s.gameId}:${s.revision}:${this.options.playerId}`; }
  private boundedAdd(set: Set<string>, key: string) { set.add(key); if (set.size > 1000) set.delete(set.values().next().value); }
  onDiscord(message: DiscordInput): void {
    const o = this.options;
    if (message.author.bot || message.author.id !== o.ownerId || message.guildId !== o.guildId || message.channelId !== o.channelId || this.messages.has(message.id)) return;
    const chunks = message.content.trim().toLowerCase().split(/\s+/);
    if (chunks.shift() !== '!bot') return;
    let target = chunks.shift(), mode = chunks.shift();
    if (['stop', 'off'].includes(target)) { mode = target; target = undefined; }
    if (chunks.length || (target && target !== 'all' && target !== o.name.toLowerCase()) || (mode && !['stop', 'off'].includes(mode))) return;
    if (!target && o.name.toLowerCase() !== 'dummkopf') return;
    this.boundedAdd(this.messages, message.id);
    if (mode) { this.activation = null; this.cancel(); this.report('deactivated'); return; }
    if (!this.connected || !this.discordReady || this.state?.channelId !== o.channelId || !this.state.gameId || !['lobby', 'playing', 'final-round'].includes(this.state.phase)) {
      this.report('activation_requires_current_game'); return;
    }
    if (this.activation !== this.state.gameId) { this.activation = this.state.gameId; this.activationAt = Date.now(); }
    this.report('activated', { gameId: this.activation }); this.consider();
  }
  private receive(message: PublicGameState) {
    if (message?.type !== 'state' || message.version !== 1) return;
    if (!Number.isSafeInteger(message.revision) || !Array.isArray(message.players) || !Array.isArray(message.legalActions)) throw Error('Malformed state');
    if (this.state?.gameId === message.gameId && message.revision <= this.state.revision) return;
    this.cancel(); this.state = message; this.stateReceivedAt = Date.now();
    if (this.awaiting && (message.gameId !== this.awaiting.gameId || message.revision > this.awaiting.revision)) this.awaiting = null;
    if (this.activation && (message.gameId !== this.activation || message.phase === 'ended' || message.phase === 'idle')) {
      this.activation = null; this.report('game_activation_cleared');
    }
    if (message.players.some(p => p.id === this.options.playerId && p.eliminated)) { this.activation = null; this.report('eliminated'); }
    this.consider();
  }
  private eligible(s: PublicGameState): boolean {
    const member = s.players.find(p => p.id === this.options.playerId);
    return s.phase === 'lobby' ? !member && !this.joinedGames.has(s.gameId) :
      Boolean(member && !member.eliminated && s.currentPlayer?.id === this.options.playerId && ['playing', 'final-round'].includes(s.phase));
  }
  private current(p: Pending): boolean {
    const s = this.state;
    return Boolean(s && this.connected && this.discordReady && p.epoch === this.epoch && this.activation === p.state.gameId &&
      s.gameId === p.state.gameId && s.channelId === this.options.channelId && s.revision === p.state.revision && this.eligible(s));
  }
  private consider() {
    const s = this.state, o = this.options;
    if (!s || !this.connected || !this.discordReady || this.sending || this.pending || this.activation !== s.gameId || s.channelId !== o.channelId || !this.eligible(s)) return;
    if (this.attempted.has(this.key(s)) || (this.awaiting?.gameId === s.gameId && s.revision <= this.awaiting.revision)) return;
    const receivedAt = Math.max(this.stateReceivedAt, this.activationAt);
    const p = { state: s, epoch: this.epoch, receivedAt, timer: null } as Pending;
    this.pending = p;
    p.timer = setTimeout(() => { if (this.pending === p) { this.pending = null; void this.deliver(p); } },
      Math.max(0, receivedAt + (o.replyDelayMs ?? 1000) - Date.now()));
  }
  private async deliver(p: Pending) {
    if (!this.current(p) || this.sending) return;
    const s = p.state, key = this.key(s);
    let command: string;
    try {
      if (s.phase === 'lobby') command = '!join';
      else {
        const decision = this.options.choose(s); command = decision.action.command;
        if (!s.legalActions.some(a => a.command === command)) throw Error('Decision is not legal in the current state');
        this.report('decision', { gameId: s.gameId, revision: s.revision, command, profile: decision.profile,
          games: decision.games, updates: decision.updates, parameters: decision.parameters,
          trainingRulesVersion: decision.trainingRulesVersion, runtimeRulesVersion: decision.runtimeRulesVersion,
          legacyRuleMask: decision.legacyRuleMask });
      }
    } catch (error) { this.boundedAdd(this.attempted, key); this.report('inference_rejected', { reason: error.message }); return; }
    this.boundedAdd(this.attempted, key);
    if (this.options.dryRun) { this.report('dry_run', { command, gameId: s.gameId, revision: s.revision }); return; }
    this.sending = true; this.awaiting = { gameId: s.gameId, revision: s.revision };
    try {
      const delivered = await this.options.delivery.send(s.channelId, command, () => this.current(p));
      if (delivered === false) {
        this.attempted.delete(key);
        if (this.awaiting?.gameId === s.gameId && this.awaiting.revision === s.revision) this.awaiting = null;
        this.report('delivery_cancelled'); return;
      }
      if (s.phase === 'lobby') this.boundedAdd(this.joinedGames, s.gameId);
      this.report('delivered', { gameId: s.gameId, revision: s.revision, command, waitedMs: Date.now() - p.receivedAt });
    } catch { this.report('delivery_failed'); }
    finally { this.sending = false; this.consider(); }
  }
}

/** One persistent WS connection per identity, bounded retry delay, fresh state on every reconnect. */
export class PersistentStateConnection {
  private socket: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private attempts = 0;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  constructor(private url: string, private controller: DummkopfController, private retryMs = 1000) {}
  start() { if (!this.stopped) return; this.stopped = false; this.connect(); }
  private connect() {
    if (this.stopped) return;
    const socket = new WebSocket(this.url, { handshakeTimeout: 5000, maxPayload: 1024 * 1024 });
    this.socket = socket; this.controller.attach(socket);
    let alive = true;
    socket.on('pong', () => { alive = true; });
    socket.on('open', () => {
      this.attempts = 0;
      this.heartbeat = setInterval(() => {
        if (!alive) { socket.terminate(); return; }
        alive = false; if (socket.readyState === WebSocket.OPEN) socket.ping();
      }, 15000);
    });
    socket.on('error', () => { socket.terminate(); });
    socket.on('close', () => {
      if (this.heartbeat) clearInterval(this.heartbeat); this.heartbeat = null;
      if (this.stopped) return;
      this.retry = setTimeout(() => this.connect(), Math.min(30000, this.retryMs * 2 ** Math.min(this.attempts++, 5)));
    });
  }
  stop() {
    this.stopped = true; if (this.retry) clearTimeout(this.retry); this.retry = null;
    if (this.heartbeat) clearInterval(this.heartbeat); this.heartbeat = null;
    this.controller.disconnect(); this.socket?.terminate(); this.socket = null;
  }
}
