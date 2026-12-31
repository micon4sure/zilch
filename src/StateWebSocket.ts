import { createServer, Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import GameStateHub from './GameStateHub';

/** Opt-in loopback transport. No gameplay or credentials are available over WS. */
export function stateWebSocketBindHost(host = '127.0.0.1'): '127.0.0.1' | '0.0.0.0' {
  if (host !== '127.0.0.1' && host !== '0.0.0.0') throw new Error('Invalid WebSocket bind host');
  return host;
}

export async function startStateWebSocket(hub: GameStateHub, port = 8766, host = '127.0.0.1'): Promise<{
  url: string; close(): Promise<void>;
}> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid WebSocket port');
  const bindHost = stateWebSocketBindHost(host);
  const http: Server = createServer((_request, response) => {
    response.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify({ error: 'WebSocket endpoint: /state' }));
  });
  const ws = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, perMessageDeflate: false });
  const send = (client: WebSocket, payload: unknown) => {
    if (client.readyState !== WebSocket.OPEN) return;
    if (client.bufferedAmount > 1024 * 1024) { client.close(1013, 'State reader is too slow'); return; }
    client.send(JSON.stringify(payload));
  };
  const unsubscribe = hub.subscribe(state => { for (const client of ws.clients) send(client, state); });
  http.on('upgrade', (request, socket, head) => {
    const host = request.headers.host ?? '';
    const origin = request.headers.origin;
    const actualPort = (http.address() as { port: number }).port;
    const allowedHosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];
    let allowedOrigin = !origin;
    if (origin) {
      try { const url = new URL(origin); allowedOrigin = url.protocol === 'http:' &&
        ['127.0.0.1', 'localhost'].includes(url.hostname) && !url.username && !url.password; } catch {}
    }
    if (request.url !== '/state' || !allowedHosts.includes(host) || !allowedOrigin || ws.clients.size >= 32) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    ws.handleUpgrade(request, socket, head, client => { ws.emit('connection', client, request); });
  });
  ws.on('connection', client => {
    send(client, hub.current());
    client.on('error', () => {});
    client.on('message', (raw, binary) => {
      const bytes = Array.isArray(raw) ? raw.reduce((sum, buffer) => sum + buffer.byteLength, 0) : raw.byteLength;
      if (bytes > 16 * 1024) { client.close(1009, 'JSON message is too large'); return; }
      if (binary) { client.close(1003, 'JSON text required'); return; }
      let message;
      try { message = JSON.parse(raw.toString()); } catch { send(client, { type: 'error', version: 1, code: 'invalid_json' }); return; }
      if (message?.type === 'sync' && message.version === 1) send(client, hub.current());
      else send(client, hub.validate(message));
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(port, bindHost, () => { http.off('error', reject); resolve(); });
    });
  } catch (error) { unsubscribe(); ws.close(); throw error; }
  const actualPort = (http.address() as { port: number }).port;
  return { url: `ws://127.0.0.1:${actualPort}/state`, close: async () => {
    unsubscribe(); for (const client of ws.clients) client.terminate();
    await new Promise<void>(resolve => ws.close(() => resolve()));
    await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
  } };
}
