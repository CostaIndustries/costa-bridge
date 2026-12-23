import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApi } from '../costa_bridge/src/api.ts';
import type { Bridge } from '../costa_bridge/src/bridge.ts';
import type { Store } from '../costa_bridge/src/store.ts';

const KEY = 'k'.repeat(32);
const SIGNATURE = 'a'.repeat(64);
const seen: [string, string][] = [];
let answer: () => boolean = () => true;
const bridge = {
  netatmo: async (body: string, signature: string) => {
    seen.push([body, signature]);
    return answer();
  },
  snapshot: () => ({ devices: [] }),
} as unknown as Bridge;

const server = createApi({ apiKey: KEY, version: 'test', bridge, store: {} as Store });
let base = '';
before(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const notify = (body: string, signature: string | null = SIGNATURE, path = '/v1/netatmo') =>
  fetch(base + path, {
    method: 'POST',
    body,
    headers: signature ? { 'X-Netatmo-secret': signature } : {},
  }).then(response => response.status);

test('la notifica di Netatmo entra senza chiave e arriva com’è, tutto il resto no', async () => {
  const body = '{ "home_name": "Casa è mia" }';
  assert.equal(await notify(body), 200);
  assert.deepEqual(seen, [[body, SIGNATURE]]);
  assert.equal(await notify('{}', SIGNATURE, '/v1/commands'), 401);
  assert.equal(await notify('{}', SIGNATURE, '/v1/netatmo?x=1'), 401);
  assert.equal((await fetch(`${base}/v1/netatmo`)).status, 401);
  assert.equal((await fetch(`${base}/v1/devices`)).status, 401);
  const headers = { Authorization: `Bearer ${KEY}` };
  assert.equal((await fetch(`${base}/v1/devices`, { headers })).status, 200);
});

test('notifica senza firma, con firma falsa, troppo grande o senza Home Assistant', async () => {
  const before = seen.length;
  assert.equal(await notify('{}', null), 403);
  assert.equal(await notify('{}', 'zz'), 403);
  assert.equal(await notify('x'.repeat(70_000)), 413);
  assert.equal(seen.length, before, 'nessuna di queste arriva a Home Assistant');
  answer = () => false;
  assert.equal(await notify('{}'), 403);
  answer = () => {
    throw new Error('spento');
  };
  // Un errore fa riprovare Netatmo.
  assert.equal(await notify('{}'), 502);
  answer = () => true;
});

test('troppe notifiche in un minuto si fermano al bridge', async () => {
  // Più del doppio del limite: basta anche se il minuto cambia a metà.
  const statuses = [];
  for (let i = 0; i < 130; i++) statuses.push(await notify('{}'));
  assert.ok(statuses.includes(429));
});
