import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { instancesFromEnvironment } from './src/DummkopfEnvironment';
import { NeuralDecision } from './src/NeuralDecision';
import { DummkopfController, PersistentStateConnection } from './src/DummkopfController';
import { startDiscordInstance } from './src/DummkopfDiscord';

const args = process.argv.slice(2), live = args.includes('--live');
const unknown = args.filter(a => !['--live', '--dry-run', '--state'].includes(a) && (args[args.indexOf(a) - 1] !== '--state'));
if (unknown.length || (live && args.includes('--dry-run'))) throw Error('Usage: bun run dummkopf [--dry-run | --live] [--state snapshot.json]');
const instances = instancesFromEnvironment(process.env, live);
const report = (event: string, details = {}) => console.log(JSON.stringify({ event, ...details }));
const stateFile = args[args.indexOf('--state') + 1];
if (args.includes('--state')) {
  if (live || !stateFile) throw Error('--state is offline dry-run only and requires a snapshot path');
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  for (const instance of instances) {
    const decision = new NeuralDecision(instance.routes).choose(state);
    report('offline_decision', { name: instance.name, command: decision.action.command, profile: decision.profile,
      games: decision.games, updates: decision.updates, parameters: decision.parameters });
  }
} else {
  const running: { stop(): void }[] = [];
  try {
    for (const instance of instances) {
      if (live) running.push(await startDiscordInstance(instance, report));
      else {
        const model = new NeuralDecision(instance.routes);
        const controller = new DummkopfController({ ...instance, report, choose: s => model.choose(s), delivery: { async send() {} } });
        controller.setDiscordReady(true);
        const connection = new PersistentStateConnection(instance.wsUrl, controller); connection.start();
        // Development-only fake owner messages via stdin; no real Discord client or login.
        const input = createInterface({ input: process.stdin });
        let index = 0;
        input.on('line', content => controller.onDiscord({ id: `stdin-${index++}`, content, guildId: instance.guildId,
          channelId: instance.channelId, author: { id: instance.ownerId, bot: false } }));
        running.push({ stop() { input.close(); connection.stop(); } });
      }
    }
    report('started', { mode: live ? 'live' : 'dry-run', instances: instances.map(i => i.name) });
    const stop = () => { for (const item of running) item.stop(); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  } catch (error) { for (const item of running) item.stop(); throw error; }
}
