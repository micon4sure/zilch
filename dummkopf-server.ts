import { readFileSync } from 'node:fs';
import { REST, Routes } from 'discord.js';
import { instancesFromEnvironment } from './src/DummkopfEnvironment';
import { startDiscordInstance } from './src/DummkopfDiscord';

// This entry point reads an existing server-local credential at normal startup.
// It never writes, logs or transfers the credential to another machine.
const environment = { ...process.env };
if (!environment.DUMMKOPF_TOKEN && environment.DUMMKOPF_TOKEN_FILE) {
  try { environment.DUMMKOPF_TOKEN = readFileSync(environment.DUMMKOPF_TOKEN_FILE, 'utf8').trim(); }
  catch { throw Error('Cannot load the existing server-local Dummkopf credential'); }
}
const instances = instancesFromEnvironment(environment, true);
if (instances.length !== 1) throw Error('Server deployment runs exactly one Dummkopf identity');
const instance = instances[0];
const report = (event: string, details: Record<string, unknown> = {}) => console.log(JSON.stringify({ event, ...details }));
let identity: { id: string; bot?: boolean };
try {
  identity = await new REST({ version: '10', timeout: 10000 }).setToken(instance.token)
    .get(Routes.user('@me')) as typeof identity;
} catch { throw Error('Existing server-local Dummkopf credential could not be verified'); }
if (identity.id !== instance.playerId || identity.bot !== true)
  throw Error('Existing server-local credential does not belong to the configured Dummkopf bot');
report('credential_identity_verified', { botId: identity.id });

const runtime = await startDiscordInstance(instance, report);
report('server_player_started', { botId: instance.playerId, guildId: instance.guildId,
  channelId: instance.channelId, ownerId: instance.ownerId, activation: 'owner !bot per game' });
let synchronized = false;
const status = setInterval(() => {
  const state = runtime.controller.currentState;
  if (runtime.controller.connected && state && !synchronized) {
    synchronized = true;
    report('ws_synced', { botId: instance.playerId, phase: state.phase, revision: state.revision,
      channelId: state.channelId, expectedChannel: state.channelId === instance.channelId });
  } else if (!runtime.controller.connected && synchronized) {
    synchronized = false;
    report('ws_disconnected', { botId: instance.playerId });
  }
}, 1000);
const stop = () => { clearInterval(status); runtime.stop(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
