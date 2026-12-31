import { expect, mock, test } from 'bun:test';
import Config from '../src/Config';
import Game from '../src/Game';

class OfflineClient {
  application = { id: 'host' };
  login() { return Promise.resolve('offline'); }
  on() { return this; }
}
mock.module('discord.js', () => ({ Client: OfflineClient,
  GatewayIntentBits: { Guilds: 1, GuildMessages: 2, MessageContent: 3 } }));
const { Bot_Host } = await import('../src/Bot');

test('host binds original channel, publishes lobby/actions/reset and ignores other channels', async () => {
  Config.config = { channels: ['channel'], admins: ['p0'], Bot_Host: 'offline',
    timeout_gather: 60000, timeout_turn: 60000, alert_ending: false, alert_zilch: false };
  const oldPort = process.env.ZILCH_STATE_WS_PORT; delete process.env.ZILCH_STATE_WS_PORT;
  const host = new Bot_Host(0), roll = Game.roll;
  Game.roll = count => Array(count).fill(1);
  const message = (content: string, id = 'p0', channelId = 'channel') => ({ content, channelId,
    author: { id, username: id, bot: false }, channel: { send() {} } });
  try {
    await host.onMessage(message('!rapid'));
    expect(host.stateHub.current().phase).toBe('lobby'); expect(host.stateHub.current().channelId).toBe('channel');
    const initialId = host.stateHub.current().gameId;
    await host.onMessage(message('!join', 'p1'));
    await host.onMessage(message('!goes'));
    expect(host.stateHub.current().phase).toBe('playing'); expect(host.stateHub.current().currentPlayer.id).toBe('p0');
    const before = host.stateHub.current(); await host.onMessage(message('one', 'p0', 'elsewhere'));
    expect(host.stateHub.current()).toBe(before);
    await host.onMessage(message('one'));
    expect(host.stateHub.current().turnPoints).toBe(0); // No Discord send acknowledged for a partial selection.
    expect((host as any).game.turn.points).toBe(100);
    await host.onMessage(message('roll'));
    expect(host.stateHub.current().turnPoints).toBe(100);
    await host.onMessage(message('!reset'));
    const opening = host.enableStateWebSocket(0);
    await expect(host.enableStateWebSocket(0)).rejects.toThrow('already enabled');
    expect(await opening).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/state$/);
    expect(host.stateHub.current().result.reason).toBe('reset');
    await host.onMessage(message('!turbo'));
    expect(host.stateHub.current().gameId).not.toBe(initialId);
    expect(host.stateHub.current().target).toBe(500);
    await host.onMessage(message('!reset'));
  } finally {
    Game.roll = roll;
    if (oldPort !== undefined) process.env.ZILCH_STATE_WS_PORT = oldPort;
    await host.closeStateWebSocket();
  }
});
