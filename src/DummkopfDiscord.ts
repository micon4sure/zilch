import { Client, GatewayIntentBits } from 'discord.js';
import { DummkopfController, PersistentStateConnection } from './DummkopfController';
import { NeuralDecision } from './NeuralDecision';
import type { InstanceEnvironment } from './DummkopfEnvironment';

/** The message bridge can also be attached to an existing client; it never logs in a second one. */
export function attachDummkopfToDiscord(client: Client, instance: InstanceEnvironment,
  report: (event: string, details?: Record<string, unknown>) => void = () => {}, replyDelayMs = 1000) {
  const model = new NeuralDecision(instance.routes);
  const controller = new DummkopfController({ ...instance, replyDelayMs, choose: state => model.choose(state), report,
    delivery: { async send(channelId, content, canSend) {
      if (instance.dryRun || !canSend?.() || client.user?.id !== instance.playerId) return false;
      const channel = await client.channels.fetch(channelId);
      if (!canSend() || !channel || !channel.isTextBased() || !('guildId' in channel) || channel.guildId !== instance.guildId)
        return false;
      await channel.send({ content, allowedMentions: { parse: [] } });
      return true;
    } } });
  const connection = new PersistentStateConnection(instance.wsUrl, controller);
  const ready = () => {
    const matches = client.user?.id === instance.playerId;
    controller.setDiscordReady(matches);
    report(matches ? 'discord_ready' : 'discord_identity_mismatch', { name: instance.name });
  };
  const disconnected = () => controller.setDiscordReady(false);
  const message = input => { if (client.isReady()) controller.onDiscord(input); };
  const discordError = () => report('discord_error', { name: instance.name });
  client.on('ready', ready); client.on('shardResume', ready); client.on('shardReady', ready);
  client.on('shardDisconnect', disconnected); client.on('invalidated', disconnected);
  client.on('error', discordError); client.on('messageCreate', message);
  connection.start(); if (client.isReady()) ready();
  return { controller, connection, stop() {
    connection.stop(); controller.setDiscordReady(false);
    client.off('ready', ready); client.off('shardResume', ready); client.off('shardReady', ready);
    client.off('shardDisconnect', disconnected); client.off('invalidated', disconnected);
    client.off('error', discordError); client.off('messageCreate', message);
  } };
}

/** Called only by explicitly selected live mode; dry-run never constructs or logs in a Discord client. */
export async function startDiscordInstance(instance: InstanceEnvironment, report: (event: string, details?: Record<string, unknown>) => void) {
  if (instance.dryRun || !instance.token) throw Error('Live Discord startup requires an explicit token and --live');
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });
  const bridge = attachDummkopfToDiscord(client, instance, report);
  try { await client.login(instance.token); }
  catch { bridge.stop(); client.destroy(); throw Error(`Discord login failed for instance ${instance.name}`); }
  return { ...bridge, stop() { bridge.stop(); client.destroy(); } };
}
