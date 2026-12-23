import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { slotAt, weatherGroup, DEFAULT_PRESETS } from '../costa_bridge/src/ambient.ts';
import { createApi } from '../costa_bridge/src/api.ts';
import { commandJob } from '../costa_bridge/src/commands.ts';
import { createBridge } from '../costa_bridge/src/bridge.ts';
import type { ServiceCall } from '../costa_bridge/src/sender.ts';
import { buildDevices } from '../costa_bridge/src/devices.ts';
import { openStore } from '../costa_bridge/src/store.ts';

const KEY = 'k'.repeat(32);
const calls: ServiceCall[] = [];
const entity = (entity_id: string, device: string) => ({
  entity_id,
  device,
  area: 'Sala',
  name: device,
  model: null,
  manufacturer: null,
  firmware: null,
});
const ha = {
  entities: async () => [entity('light.a', 'lamp')],
  states: async () => [
    { entity_id: 'light.a', state: 'on', attributes: { brightness: 128 } },
    { entity_id: 'weather.casa', state: 'sunny', attributes: {} },
  ],
  call: async (call: ServiceCall) => void calls.push(call),
  image: async () => 'data:image/png;base64,AA==',
};
const store = openStore(':memory:');
const bridge = createBridge(ha, store, {
  gapMs: 0,
  pollMs: 1,
  carefulPollMs: 1,
  verifyMs: 0,
  retryMs: [],
});
const server = createApi({ apiKey: KEY, version: 't', bridge, store });
let base = '';

before(async () => {
  await bridge.refresh();
  await new Promise<void>(resolve => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const request = (path: string, init: RequestInit = {}, key = KEY) =>
  fetch(base + path, { ...init, headers: { Authorization: `Bearer ${key}` } });
const command = (action: string, params: object, device = 'lamp') =>
  request('/v1/commands', { method: 'POST', body: JSON.stringify({ device, action, params }) });

test('senza la chiave giusta non risponde', async () => {
  assert.equal((await request('/v1/devices', {}, 'x'.repeat(32))).status, 401);
  assert.throws(() => createApi({ apiKey: 'corta', version: '', bridge, store }));
});

test('dispositivi con tipo, stanza e valori', async () => {
  const { devices, weather } = await (await request('/v1/devices')).json();
  assert.equal(weather, 'sunny');
  assert.deepEqual(devices[0].state.values, { on: true, brightness: 50 });
  assert.equal(devices[0].kind, 'light');
  assert.equal(devices[0].entities, undefined);
});

test('uno scenario arriva a Home Assistant e sospende l’automatismo', async () => {
  const res = await command('apply_scene', { scene: 'focus', color: '#4da3ff', brightness: 85 });
  assert.equal(res.status, 200);
  assert.deepEqual(calls.at(-1), {
    service: 'light.turn_on',
    data: { entity_id: 'light.a', rgb_color: [77, 163, 255] },
  });
  assert.equal(store.manual().has('lamp'), true);
  await command('set_auto', {});
  assert.equal(store.manual().has('lamp'), false);
});

test('il comando dice se il dispositivo ha risposto', async () => {
  const reply = async (action: string, params: object) => (await command(action, params)).json();
  assert.equal((await reply('turn_on', {})).confirmed, true);
  const off = await reply('turn_off', {});
  assert.equal(off.confirmed, false);
  assert.deepEqual(off.values, { on: true, brightness: 50 });
});

test('un dispositivo che non risponde non sembra la casa spenta', async () => {
  const call = ha.call;
  ha.call = async () => {
    throw new Error('timeout');
  };
  const res = await command('turn_off', {});
  ha.call = call;
  assert.equal(res.status, 200);
  assert.equal((await res.json()).confirmed, false);
});

test('un Echo in italiano: annunci, non disturbare e solo i comandi che ha', () => {
  const ids = ['media_player.e', 'notify.e_parla', 'notify.e_annuncio', 'switch.e_non_disturbare'];
  const [echo] = buildDevices(
    ids.map(id => ({ ...entity(id, 'echo'), manufacturer: 'Amazon' })),
    ids.map(entity_id => ({ entity_id, state: 'off', attributes: { supported_features: 5644 } }))
  );
  assert.equal(echo.kind, 'speaker');
  assert.equal(echo.entities.notify, 'notify.e_annuncio');
  assert.equal(echo.entities.dnd, 'switch.e_non_disturbare');
  assert.equal(echo.state.values.media, undefined);
});

test('robot: mappa e pulizia delle sole stanze che conosce', () => {
  const ids = ['vacuum.r', 'camera.r_map', 'camera.r_map_1'];
  const rooms = {
    'Map 1': [
      { id: 1, name: 'Bagno' },
      { id: 3, name: 'Salotto' },
    ],
  };
  const [robot] = buildDevices(
    ids.map(id => entity(id, 'r')),
    ids.map(entity_id => ({
      entity_id,
      state: 'docked',
      attributes: { rooms, selected_map: 'Map 1' },
    }))
  );
  assert.equal(robot.entities.map, 'camera.r_map');
  assert.equal(robot.state.values.rooms, '1:Bagno|3:Salotto');
  assert.deepEqual(
    commandJob(robot, 'clean_rooms', { rooms: '1,3' })!.steps[0].data.segments,
    [1, 3]
  );
  assert.throws(() => commandJob(robot, 'clean_rooms', { rooms: '9' }));
});

test('fuori catalogo non arriva a Home Assistant', async () => {
  const before_ = calls.length;
  assert.equal((await command('unlock', {})).status, 400);
  assert.equal((await command('set_brightness', { value: 101 })).status, 400);
  assert.equal((await command('turn_on', {}, 'porta')).status, 404);
  assert.equal(calls.length, before_);
});

test('la tonalità intelligente agisce una volta sola e solo se accesa', async () => {
  const start = calls.length;
  await bridge.smartLight(9);
  assert.equal(calls.length, start);
  store.setSmart(true);
  await Promise.all(bridge.smartLight(9));
  await Promise.all(bridge.smartLight(9));
  assert.equal(calls.length, start + 3); // intensità, colore vicino, colore
  assert.equal(calls.at(-1)!.data.color_temp_kelvin, 4000);
});

test('riaccendendo la tonalità intelligente riprende le lampade regolate a mano', async () => {
  await command('set_brightness', { value: 90 });
  const start = calls.length;
  await bridge.smartLight(9);
  assert.equal(calls.length, start);
  bridge.setSmart(true);
  await Promise.all(bridge.smartLight(9));
  assert.equal(calls.length, start + 3);
});

test('tonalità: bianco in kelvin, ambra a colori sotto i 2700 K', async () => {
  await command('set_tone', { value: 4000 });
  assert.equal(calls.at(-1)!.data.color_temp_kelvin, 4000);
  await command('set_tone', { value: 1800 });
  assert.deepEqual(calls.at(-1)!.data.rgb_color, [255, 122, 26]);
});

test('preset: fasce, meteo e validazione', async () => {
  assert.deepEqual([slotAt(6), slotAt(7), slotAt(23)], ['notte', 'mattina', 'notte']);
  assert.equal(weatherGroup('exceptional'), null);
  assert.equal(DEFAULT_PRESETS.length, 15);
  const res = await request('/v1/ambient', { method: 'PUT', body: '{"slot":"x"}' });
  assert.equal(res.status, 400);
});

test('lo storico si aggrega e la compattazione non perde le medie', () => {
  const now = Date.UTC(2026, 11, 22, 12);
  const old = now - 100 * 24 * 3_600_000;
  store.addReading('s', 'temperature', 20, old + 60_000);
  store.addReading('s', 'temperature', 22, old + 120_000);
  store.compact(now);
  assert.deepEqual(
    store.history('s', 'temperature', '1y', now)!.map(({ min, avg, max }: any) => [min, avg, max]),
    [[20, 21, 22]]
  );
  assert.equal(store.history('s', 'temperature', 'secolo', now), null);
});
