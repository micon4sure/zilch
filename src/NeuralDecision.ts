import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { NeuralPolicy, stateFeatures, actionFeatures, FEATURES_VERSION } from '../training/network.mjs';
import { RULES_VERSION } from '../training/engine.mjs';
import type { LegalAction, PublicGameState } from './PublicGameState';

const engineHash = createHash('sha256').update(readFileSync(new URL('../training/engine.mjs', import.meta.url))).digest('hex');
const legacyRulesVersion = 'zilch-local-upgrade-v2';
const legacyEngineHash = 'c39a152c2bcd23c4a6ecac02c06a41666ce5a06b2d9e761ef46508fd05f976c7';
export type ModelRoutes = { allrounder?: string; specialists?: Record<string, string>; allowAllrounderFallback?: boolean;
  manifest?: string; profile?: string };
export type Decision = { action: LegalAction; profile: string; games: number; updates: number; parameters: number;
  trainingRulesVersion: string; runtimeRulesVersion: string; legacyRuleMask: boolean };

export function simulatorState(state: PublicGameState) {
  if (state?.type !== 'state' || state.version !== 1 || state.rulesVersion !== RULES_VERSION || !['playing', 'final-round'].includes(state.phase) ||
    !Number.isSafeInteger(state.revision) || state.revision < 1 || !state.gameId || !state.channelId ||
    !Number.isSafeInteger(state.target) || state.target < 1 || !Number.isFinite(state.turnPoints) || state.turnPoints < 0 ||
    !Array.isArray(state.players) || state.players.length < 2 || state.players.length > 6 ||
    !Array.isArray(state.dice) || state.dice.length > 6 || state.dice.some(d => !Number.isInteger(d) || d < 1 || d > 6) ||
    !Array.isArray(state.takenDice) || state.takenDice.some(d => !Number.isInteger(d) || d < 1 || d > 6) ||
    !state.currentPlayer || state.players[state.currentPlayer.seat]?.id !== state.currentPlayer.id ||
    state.players.some((p, seat) => p.seat !== seat || !Number.isFinite(p.score) || !Number.isSafeInteger(p.zilches) || p.zilches < 0 ||
      typeof p.eliminated !== 'boolean') || typeof state.upgrades?.unused !== 'boolean' || !state.finalRound)
    throw Error('Invalid authoritative state');
  const ender = state.finalRound.enderId === null ? null : state.players.findIndex(p => p.id === state.finalRound.enderId);
  if (ender === -1) throw Error('Unknown final-round ender');
  return { dice: [...state.dice], takenDice: [...state.takenDice], turnPoints: state.turnPoints, target: state.target,
    players: state.players.map(p => ({ score: p.score, zilch: p.zilches, eliminated: p.eliminated })),
    current: state.currentPlayer.seat, ender, upgradable: state.upgrades.unused,
    upgrades: state.upgrades.enabled, done: false };
}

/** CPU inference from the exact trained encoder/MLP, over authoritative legal choices. */
export class NeuralDecision {
  private cache = new Map<string, { model: any; checkpoint: any }>();
  private manifest: any;
  private selectedFiles = new Map<string, string>();
  constructor(private routes: ModelRoutes) {}

  private load(file: string) {
    if (this.cache.has(file)) return this.cache.get(file);
    const c = JSON.parse(readFileSync(file, 'utf8'));
    const inference = c.schemaVersion === 1 && c.format === 'zilch-neural-inference';
    const legacyRuleMask = c.rulesVersion === legacyRulesVersion && c.engineHash === legacyEngineHash;
    const currentRules = c.rulesVersion === RULES_VERSION && c.engineHash === engineHash;
    if ((!inference && ![2, 3].includes(c.schemaVersion)) || c.featuresVersion !== FEATURES_VERSION || (!currentRules && !legacyRuleMask))
      throw Error('Checkpoint rules/features/engine mismatch');
    const games = inference ? c.source?.trainingGames : c.games, updates = inference ? c.source?.updates : c.optimizer?.policy?.t;
    if (!Number.isSafeInteger(games) || games < 1 || !Number.isSafeInteger(updates) || updates < 1)
      throw Error('Checkpoint has no trained policy updates');
    if (inference && (!/^[a-f0-9]{64}$/.test(c.source?.sha256 ?? '') || typeof c.upgrades !== 'boolean' ||
      !Number.isInteger(c.players) || c.players < 2 || c.players > 6 || !c.profile?.id)) throw Error('Invalid inference provenance');
    const model = NeuralPolicy.load(c.network, inference ? null : c.optimizer);
    if ((inference || c.schemaVersion === 3) && JSON.stringify(c.architecture) !== JSON.stringify(model.architecture()))
      throw Error('Checkpoint architecture mismatch');
    const hidden = c.config?.hiddenSizes ?? [c.config?.hidden];
    if (!inference && (JSON.stringify(hidden) !== JSON.stringify(model.policy.hiddenSizes) || JSON.stringify(hidden) !== JSON.stringify(model.value.hiddenSizes)))
      throw Error('Checkpoint config/network mismatch');
    const targets = inference ? c.targets : c.config?.targets ?? [c.config?.target];
    if (!Array.isArray(targets) || !targets.length || targets.some(t => !Number.isSafeInteger(t) || t < 1))
      throw Error('Checkpoint lacks valid training targets');
    const loaded = { model, checkpoint: { games, updates, targets, targetGames: c.targetGames,
      upgrades: inference ? c.upgrades : c.config.upgrades, trainingRulesVersion: c.rulesVersion, legacyRuleMask } };
    this.cache.set(file, loaded); return loaded;
  }

  choose(state: PublicGameState): Decision {
    const s = simulatorState(state), sources = this.sources(s.target), specialist = sources.specialist;
    let loaded, profile: string;
    try {
      if (specialist) { loaded = this.load(specialist); profile = `specialist-${s.target}`; }
      else if (sources.allrounder) { loaded = this.load(sources.allrounder); profile = 'allrounder'; }
      else throw Error('No configured trained checkpoint for target');
      if (!loaded.checkpoint.targets.includes(s.target)) throw Error('Checkpoint was not trained for this target');
      this.checkTargetGames(loaded.checkpoint, s.target);
      if (loaded.checkpoint.upgrades !== undefined && loaded.checkpoint.upgrades !== s.upgrades) throw Error('Checkpoint upgrade rules mismatch');
      const expected = ({ 500: 930, 1000: 1858, 3000: 1858, 10000: 12034 })[s.target];
      if (specialist && expected && loaded.model.parameterCount !== expected) throw Error('Specialist capacity differs from target profile');
    } catch (error) {
      if (!specialist || !this.routes.allowAllrounderFallback || !sources.allrounder) throw error;
      loaded = this.load(sources.allrounder); profile = 'allrounder-fallback';
      if (!loaded.checkpoint.targets.includes(s.target)) throw Error('Fallback was not trained for this target');
      this.checkTargetGames(loaded.checkpoint, s.target);
      if (loaded.checkpoint.upgrades !== undefined && loaded.checkpoint.upgrades !== s.upgrades) throw Error('Fallback upgrade rules mismatch');
    }
    if (!Array.isArray(state.legalActions) || !state.legalActions.length) throw Error('No authoritative legal actions');
    const sf = stateFeatures(s);
    let best: LegalAction, maximum = -Infinity;
    for (const a of state.legalActions) {
      if (!a || typeof a.id !== 'string' || a.id !== a.command || !['roll', 'bank', 'upgrade'].includes(a.kind) ||
        typeof a.free !== 'boolean' || !Number.isFinite(a.points) || a.points < 0 || !Array.isArray(a.remainingDice))
        throw Error('Invalid authoritative legal action');
      const features = actionFeatures(s, { ...a, remaining: a.remainingDice }, sf);
      if (features.some(x => !Number.isFinite(x))) throw Error('Invalid action features');
      const score = loaded.model.policy.forward(features).y;
      if (score > maximum) { maximum = score; best = a; }
    }
    return { action: best, profile, games: loaded.checkpoint.games, updates: loaded.checkpoint.updates,
      parameters: loaded.model.parameterCount, trainingRulesVersion: loaded.checkpoint.trainingRulesVersion,
      runtimeRulesVersion: RULES_VERSION, legacyRuleMask: loaded.checkpoint.legacyRuleMask };
  }

  private checkTargetGames(checkpoint: any, target: number) {
    if (checkpoint.targetGames !== undefined && (!Number.isSafeInteger(checkpoint.targetGames?.[target]) || checkpoint.targetGames[target] < 1))
      throw Error('Checkpoint has no completed training games for this target');
  }

  private sources(target: number): { specialist?: string; allrounder?: string } {
    if (!this.routes.manifest) return { specialist: this.routes.specialists?.[target], allrounder: this.routes.allrounder };
    this.manifest ??= JSON.parse(readFileSync(this.routes.manifest, 'utf8'));
    const m = this.manifest;
    if (m.schemaVersion === 1 && m.format === 'zilch-neural-model-manifest') {
      if (m.runtimeRulesVersion !== undefined && m.runtimeRulesVersion !== RULES_VERSION) throw Error('Model manifest runtime rules mismatch');
      if (!Array.isArray(m.models) || !m.routing || typeof m.allrounder !== 'string') throw Error('Invalid versioned model manifest');
      const resolveModel = (id: string) => {
        const record = m.models.find(model => model.id === id);
        if (!record || typeof record.file !== 'string' || !/^[a-f0-9]{64}$/.test(record.sha256 ?? '')) throw Error('Unknown versioned model');
        const file = resolve(dirname(this.routes.manifest), record.file);
        if (!this.selectedFiles.has(id)) {
          const bytes = readFileSync(file);
          if (bytes.length !== record.bytes || createHash('sha256').update(bytes).digest('hex') !== record.sha256)
            throw Error('Versioned model artifact hash mismatch');
          this.selectedFiles.set(id, file);
        }
        return this.selectedFiles.get(id);
      };
      const allrounder = this.routes.allrounder ?? resolveModel(m.allrounder);
      if (this.routes.profile === 'allrounder') return { allrounder };
      const id = this.routes.profile ?? m.routing[target], record = m.models.find(model => model.id === id);
      if (!record?.targets?.includes(target)) throw Error('Versioned profile does not cover target');
      return { specialist: this.routes.specialists?.[target] ?? resolveModel(id), allrounder };
    }
    if (m.schemaVersion !== 1 || m.mode !== 'specialist-coordinator' || !Array.isArray(m.profiles) || !m.routing ||
      typeof m.allrounder?.checkpoint !== 'string') throw Error('Unsupported specialist profile manifest');
    const allrounder = this.routes.allrounder ?? m.allrounder.checkpoint;
    if (this.routes.profile === 'allrounder') return { allrounder };
    const id = this.routes.profile ?? m.routing[target], spec = m.profiles.find(p => p.id === id);
    if (!spec || !Array.isArray(spec.targets) || !spec.targets.includes(target) || typeof spec.directory !== 'string')
      throw Error('Profile does not cover requested target');
    let specialist = this.routes.specialists?.[target] ?? this.selectedFiles.get(id);
    if (!specialist) {
      const directory = resolve(dirname(this.routes.manifest), spec.directory);
      const names = readdirSync(directory).filter(name => /^checkpoint-\d{8,}\.json$/.test(name)).sort();
      if (!names.length) throw Error('Profile has no full checkpoint');
      specialist = resolve(directory, names.at(-1)); this.selectedFiles.set(id, specialist);
    }
    return { specialist, allrounder };
  }
}
