import type { PublicGameState } from './PublicGameState';

/** Capture each state now, publish it only after its Discord sends acknowledge. */
export default class AcknowledgedStatePublisher {
  private states: { state: PublicGameState; publish(): void }[] = [];
  private sends: Promise<{ ok: boolean; message?: any }>[] = [];
  private scheduled = false;
  private tail = Promise.resolve();
  constructor(private report: (event: string, details: Record<string, unknown>) => void = () => {}) {}
  track<T>(send: Promise<T>): Promise<T> {
    this.sends.push(send.then(message => ({ ok: true, message }), () => ({ ok: false })));
    this.schedule(); return send;
  }
  stage(state: PublicGameState, publish: () => void) {
    const last = this.states.at(-1);
    if (last?.state.gameId === state.gameId) this.states[this.states.length - 1] = { state, publish };
    else this.states.push({ state, publish });
    this.schedule();
  }
  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true; queueMicrotask(() => { if (this.scheduled) this.flush(); });
  }
  flush(): Promise<void> {
    this.scheduled = false;
    const states = this.states.splice(0), sends = this.sends.splice(0);
    if (!states.length && !sends.length) return this.tail;
    this.tail = this.tail.then(async () => {
      const outcomes = await Promise.all(sends);
      if (!sends.length || outcomes.some(send => !send.ok)) {
        if (states.length && sends.length) this.report('discord_state_publish_failed', { states: states.length });
        return;
      }
      for (const entry of states) {
        entry.publish();
        this.report('state_published_after_discord', { gameId: entry.state.gameId, revision: entry.state.revision,
          acknowledgedAt: Date.now(), hostMessageId: outcomes.at(-1)?.message?.id ?? null });
      }
    });
    return this.tail;
  }
}
