import type { BotScope } from './DummkopfController';
import type { ModelRoutes } from './NeuralDecision';
import { fileURLToPath } from 'node:url';

const bundledManifest = fileURLToPath(new URL('../models/manifest.json', import.meta.url));

export type InstanceEnvironment = BotScope & { token: string | undefined; wsUrl: string; routes: ModelRoutes; dryRun: boolean };
type Environment = Record<string, string | undefined>;

/** Tokens and server addresses only enter through environment variables, never committed config files. */
export function instancesFromEnvironment(env: Environment, live: boolean): InstanceEnvironment[] {
  const names = (env.DUMMKOPF_INSTANCES ?? 'dummkopf').split(',').map(s => s.trim().toLowerCase());
  if (!names.length || names.some(n => !/^[a-z][a-z0-9_-]{0,31}$/.test(n)) || new Set(names).size !== names.length)
    throw Error('Invalid or duplicate DUMMKOPF_INSTANCES names');
  const instances = names.map(name => {
    const prefix = name === 'dummkopf' ? 'DUMMKOPF_' : `DUMMKOPF_${name.toUpperCase().replace(/-/g, '_')}_`;
    const own = (field: string) => env[prefix + field];
    const scoped = (field: string) => own(field) ?? env['DUMMKOPF_' + field] ?? '';
    const playerId = own('BOT_ID') ?? '';
    const guildId = scoped('GUILD_ID'), channelId = scoped('CHANNEL_ID');
    const ownerId = scoped('OWNER_ID');
    if (![playerId, guildId, channelId, ownerId].every(id => /^\d{17,20}$/.test(id))) throw Error('Each instance needs valid BOT_ID, GUILD_ID, CHANNEL_ID and OWNER_ID settings');
    const wsUrl = own('WS_URL') ?? env.DUMMKOPF_WS_URL;
    if (!wsUrl) throw Error('DUMMKOPF_WS_URL is required');
    let endpoint: URL;
    try { endpoint = new URL(wsUrl); } catch { throw Error('Invalid WS_URL'); }
    if (!['ws:', 'wss:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/state')
      throw Error('WS_URL must be a ws/wss /state endpoint without credentials or query');
    const token = own('TOKEN');
    if (live && !token?.trim()) throw Error('Each live instance needs its own TOKEN');
    const specialists: Record<string, string> = {};
    for (const target of [500, 1000, 3000, 10000]) if (own(`CHECKPOINT_${target}`)) specialists[target] = own(`CHECKPOINT_${target}`);
    const allrounder = own('CHECKPOINT');
    const manifest = own('PROFILE_MANIFEST') ?? (!allrounder && !Object.keys(specialists).length ? bundledManifest : undefined), profile = own('PROFILE');
    if (profile && !manifest) throw Error('PROFILE requires PROFILE_MANIFEST');
    if (!allrounder && !Object.keys(specialists).length && !manifest) throw Error('Each instance needs an explicit trained CHECKPOINT route or PROFILE_MANIFEST');
    return { name, playerId, guildId, channelId, ownerId, wsUrl, token, dryRun: !live,
      routes: { allrounder, specialists, manifest, profile, allowAllrounderFallback: own('ALLOW_FALLBACK') === 'true' } };
  });
  if (new Set(instances.map(i => i.playerId)).size !== instances.length) throw Error('Instances must have distinct Discord bot identities');
  const tokens = instances.map(i => i.token).filter(Boolean);
  if (new Set(tokens).size !== tokens.length) throw Error('Instances must have distinct tokens');
  return instances;
}
