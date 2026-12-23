// La lettura del registro errori via WebSocket, contro un server che parla come Home Assistant.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { homeAssistant } from '../costa_bridge/src/ha.ts';

/** Basta per messaggi sotto i 126 byte: intestazione di 2 byte, maschera nei messaggi del client. */
async function server(t: TestContext, answer: (message: any) => object) {
  const paths: string[] = [];
  const http = createServer();
  http.on('upgrade', (request, socket) => {
    paths.push(request.url!);
    const key = `${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`;
    const accept = createHash('sha1').update(key).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const send = (message: object) => {
      const text = Buffer.from(JSON.stringify(message));
      socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
    };
    send({ type: 'auth_required' });
    socket.on('error', () => {});
    socket.on('data', (frame: Buffer) => {
      if ((frame[0] & 15) !== 1) return void socket.end();
      const mask = frame.subarray(2, 6);
      const text = frame.subarray(6, 6 + (frame[1] & 127)).map((byte, i) => byte ^ mask[i % 4]);
      send(answer(JSON.parse(Buffer.from(text).toString())));
    });
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => http.close());
  const { port } = http.address() as AddressInfo;
  return { ha: homeAssistant(`http://127.0.0.1:${port}/core`, 'chiave'), paths };
}

test('il registro degli errori si legge dopo l’accesso', async t => {
  const { ha, paths } = await server(t, message =>
    message.type === 'auth'
      ? { type: message.access_token === 'chiave' ? 'auth_ok' : 'auth_invalid' }
      : { id: message.id, type: 'result', success: true, result: [{ name: message.type }] }
  );
  assert.deepEqual(await ha.failures(), [{ name: 'system_log/list' }]);
  assert.deepEqual(paths, ['/core/api/websocket']);
});

test('accesso negato: errore esplicito, non un registro vuoto', async t => {
  const { ha } = await server(t, () => ({ type: 'auth_invalid' }));
  await assert.rejects(ha.failures(), /rifiutato/);
});
