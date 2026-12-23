import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { slotAt, slotNow, weatherGroup, DEFAULT_PRESETS } from '../costa_bridge/src/ambient.ts';
import { createApi } from '../costa_bridge/src/api.ts';
import { commandJob } from '../costa_bridge/src/commands.ts';
import { createBridge } from '../costa_bridge/src/bridge.ts';
import type { ServiceCall } from '../costa_bridge/src/sender.ts';
import { buildDevices } from '../costa_bridge/src/devices.ts';
import { measures } from '../costa_bridge/src/features.ts';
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
  update: async () => {},
  failures: async () => [],
  call: async (call: ServiceCall) => void calls.push(call),
  image: async () => 'data:image/png;base64,AA==',
  query: async (_call: ServiceCall): Promise<Record<string, unknown>> => ({}),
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
  assert.equal(echo.state.values.media, 'stop');
  assert.equal(echo.entities.speak, 'notify.e_parla');
});

/** Dispositivi da stati scritti in breve: `{ 'sensor.x': ['12', attributi] }`. */
const build = (
  states: Record<string, [string, Record<string, unknown>?]>,
  extra: (id: string) => object = () => ({})
) =>
  buildDevices(
    Object.keys(states).map(id => ({ ...entity(id, 'Cosa'), ...extra(id) })),
    Object.entries(states).map(([entity_id, [state, attributes = {}]]) => ({
      entity_id,
      state,
      attributes: attributes as Record<string, any>,
    }))
  );

test('un sensore sì/no dice che cosa misura, non solo «off»', () => {
  const [device] = build({
    'binary_sensor.a_boiler': ['off'],
    'binary_sensor.b': ['unavailable', { friendly_name: 'Cosa Movimento' }],
  });
  assert.deepEqual(
    device.features.map(({ label, value }) => [label, value]),
    [
      ['Caldaia accesa', false],
      ['Movimento', null],
    ]
  );
});

test('ogni entità diventa una funzione, oppure è dichiarata non gestita', () => {
  const [device] = build({
    'switch.r_child_lock': ['off'],
    'select.r_room_3_suction_level': ['quiet', { options: ['quiet', 'turbo'] }],
    'number.r_volume': ['40', { min: 0, max: 100, step: 1 }],
    'button.r_reset_filter': ['unknown'],
    'sensor.r_error': ['no_error'],
    'switch.r_carpet_boost': ['unavailable'],
    'siren.r': ['off'],
    'vacuum.r': [
      'docked',
      { filter_left: 24, selected_map: 'M', rooms: { M: [{ id: 3, name: 'Salotto' }] } },
    ],
  });
  const labels = Object.fromEntries(device.features.map(f => [f.label, f]));
  assert.equal(labels['Blocco bambini'].type, 'switch');
  assert.deepEqual(labels['Salotto: aspirazione'].options, [
    ['quiet', 'Silenziosa'],
    ['turbo', 'Turbo'],
  ]);
  assert.equal(labels['Volume della voce'].max, 100);
  assert.equal(labels['Filtro sostituito'].confirm, true);
  assert.equal(labels['Errore'].text, 'Nessuno');
  assert.equal(labels['Filtro'].value, 24);
  assert.equal(labels['Più potenza sui tappeti'], undefined);
  assert.deepEqual(device.unhandled, ['siren.r']);
});

test('le impostazioni di una lampada non diventano un «accendi»', () => {
  const [lamp] = build({
    'light.a': ['on', { supported_color_modes: ['color_temp'] }],
    'button.a_identify': ['unknown'],
    'number.a_on_transition': ['0', { min: 0, max: 100, step: 1 }],
  });
  const steps = (feature: string, value: unknown) =>
    commandJob(lamp, 'set_feature', { feature, value })!.steps;
  assert.deepEqual(steps('button.a_identify', true), [
    { service: 'button.press', data: { entity_id: 'button.a_identify' } },
  ]);
  assert.equal(steps('number.a_on_transition', 3)[0].service, 'number.set_value');
});

test('una data è una data, qualunque sia la categoria', () => {
  const [device] = build({
    'sensor.l_uptime': ['2026-12-23T13:04:18+00:00', { device_class: 'uptime' }],
    'sensor.l_reboot_count': ['76'],
  });
  assert.deepEqual(
    device.features.map(feature => feature.time),
    [true, undefined]
  );
});

test('una funzione si comanda solo se esiste e con un valore ammesso', () => {
  const [device] = build({
    'select.a': ['x', { options: ['x', 'y'] }],
    'number.b': ['1', { min: 0, max: 5, step: 1 }],
    'button.c': ['unknown'],
    'sensor.d': ['3'],
  });
  const send = (feature: string, value: unknown) =>
    commandJob(device, 'set_feature', { feature, value })!;
  assert.deepEqual(send('select.a', 'y').steps, [
    { service: 'select.select_option', data: { entity_id: 'select.a', option: 'y' } },
  ]);
  assert.equal(send('button.c', true).repeatable, false);
  assert.throws(() => send('select.a', 'z'), /non ammesso/);
  assert.throws(() => send('number.b', 9), /non ammesso/);
  assert.throws(() => send('sensor.d', 3), /non ammesso/);
  assert.throws(() => send('lock.casa', true), /non disponibile/);
});

test('termostato: caldaia e programma stanno con lui, i limiti sono i suoi', () => {
  const attributes = {
    min_temp: 7,
    max_temp: 30,
    target_temp_step: 0.5,
    preset_modes: ['away', 'boost', 'schedule'],
    preset_mode: 'schedule',
    hvac_action: 'heating',
    temperature: 20,
  };
  const devices = build(
    {
      'climate.c': ['auto', { ...attributes, stale_since: '2026-12-23T17:00:00+00:00' }],
      'binary_sensor.smarther_boiler': ['on'],
      'binary_sensor.smarther_open_window': ['off'],
      'sensor.smarther_setpoint_mode': ['frost_guard'],
      'sensor.smarther_wifi': ['55'],
      'select.smarther_schedule': ['Comfort', { options: ['Comfort', 'Ottimale'] }],
    },
    id => ({ device: id, entry: 'smarther' })
  );
  assert.equal(devices.length, 1);
  const [thermostat] = devices;
  assert.equal(thermostat.id, 'climate.c');
  assert.equal(thermostat.state.values.heating, true);
  assert.deepEqual(
    thermostat.features.map(f => f.label),
    [
      'Dati fermi dalle',
      'Caldaia accesa',
      'Finestra aperta',
      'Come è regolato',
      'Segnale Wi-Fi',
      'Programma',
    ]
  );
  assert.equal(thermostat.features[0].time, true);
  assert.equal(thermostat.features[3].text, 'Antigelo');
  const send = (action: string, params: object) => commandJob(thermostat, action, params)!;
  assert.throws(() => send('set_setpoint', { value: 31 }), /limiti/);
  assert.throws(() => send('set_preset', { preset: 'off' }), /sconosciuto/);
  assert.throws(() => send('set_mode', { mode: 'heat' }), /non ammesso/);
  // Annullare una temperatura messa a mano spetta all'integrazione: qui un comando solo.
  assert.deepEqual(
    send('set_preset', { preset: 'schedule' }).steps.map(step => step.service),
    ['climate.set_preset_mode']
  );
  assert.deepEqual(send('set_preset', { preset: 'away', minutes: 60 }).steps[0], {
    service: 'costa_smarther.set_mode_for',
    data: { entity_id: 'climate.c', mode: 'away', minutes: 60 },
  });
  // Un secondo boost lo spegnerebbe.
  assert.equal(send('set_preset', { preset: 'boost' }).repeatable, false);
  assert.deepEqual(send('set_preset', { preset: 'boost', minutes: 30 }).steps[0], {
    service: 'costa_smarther.set_temperature_for',
    data: { entity_id: 'climate.c', temperature: 30, minutes: 30 },
  });
});

test('TV: niente accensione se non la dichiara, l’ingresso si invia una volta sola', () => {
  const [tv] = build({
    'media_player.tv': ['on', { supported_features: 24381, source_list: ['TV'] }],
    'remote.tv': ['on'],
  });
  assert.equal(tv.state.values.can_turn_on, false);
  assert.throws(() => commandJob(tv, 'turn_on', {}), /non si può accendere/);
  const source = commandJob(tv, 'set_source', { source: 'TV' })!;
  assert.deepEqual([source.repeatable, source.reached], [false, null]);
  assert.deepEqual(commandJob(tv, 'key', { key: 'HOME' })!.steps[0].data, {
    entity_id: 'remote.tv',
    command: 'KEY_HOME',
  });
  assert.throws(() => commandJob(tv, 'key', { key: 'POWER' }), /non ammesso/);
});

test('robot: un punto toccato sulla mappa diventa un punto della casa', () => {
  const calibration_points = [
    { vacuum: { x: 0, y: 0 }, map: { x: 408, y: 476 } },
    { vacuum: { x: 1000, y: 0 }, map: { x: 488, y: 476 } },
    { vacuum: { x: 0, y: 1000 }, map: { x: 408, y: 396 } },
  ];
  const [robot] = build({ 'vacuum.r': ['docked'], 'camera.r_map': ['x', { calibration_points }] });
  const data = (action: string, params: object) => commandJob(robot, action, params)!.steps[0].data;
  assert.deepEqual(data('clean_spot', { x: 448, y: 436 }).points, [500, 500]);
  // Gli angoli si possono toccare in qualsiasi ordine.
  assert.deepEqual(
    data('clean_zone', { x0: 488, y0: 396, x1: 408, y1: 476 }).zone,
    [0, 0, 1000, 1000]
  );
});

test('account Alexa, meteo e sistema si riuniscono per argomento', async () => {
  const domains: Record<string, string> = { button: 'alexa_devices', todo: 'alexa_devices' };
  const devices = build(
    {
      'button.buongiorno': ['unknown', { friendly_name: 'Cosa buongiorno' }],
      'todo.spesa': ['1'],
      'update.core': ['off', { friendly_name: 'Core Update', installed_version: '1' }],
      'weather.casa': ['fog', { temperature: 8 }],
    },
    id => ({
      service: true,
      domain: domains[id.split('.')[0]] ?? (id.startsWith('weather') ? 'met' : 'hassio'),
    })
  );
  assert.deepEqual(
    devices.map(d => d.kind),
    ['assistant', 'system', 'weather']
  );
  const [alexa, system, weather] = devices;
  assert.equal(alexa.features[0].label, 'Buongiorno');
  assert.ok(system.features.every(f => f.group === 'health'));
  assert.equal(weather.features.find(f => f.unit === '°C')?.value, 8);
  const list = { list: 'todo.spesa', item: 'Pane' };
  assert.equal(commandJob(alexa, 'list_add', list)!.steps[0].service, 'todo.add_item');
  assert.throws(() => commandJob(alexa, 'list_add', { ...list, list: 'todo.altra' }));
});

test('gli stati si annotano solo quando cambiano, anche dopo un riavvio', async () => {
  const own = openStore(':memory:');
  let state = 'docked';
  const source = {
    ...ha,
    entities: async () => [entity('vacuum.r', 'robot')],
    states: async () => [{ entity_id: 'vacuum.r', state, attributes: {} }],
  };
  const first = createBridge(source, own);
  await first.refresh();
  await first.refresh();
  await createBridge(source, own).refresh();
  state = 'cleaning';
  await first.refresh();
  assert.deepEqual(
    own.events('robot').map(event => event.value),
    ['cleaning', 'docked']
  );
});

test('usura e diagnostica si campionano ogni ora, il resto ogni 5 minuti', () => {
  const [robot] = build({
    'vacuum.r': ['docked', { filter_left: 24 }],
    'sensor.r_cleaned_area': ['12'],
  });
  const names = (hourly: boolean) =>
    measures(robot.state.values, robot.features, hourly).map(([id]) => id);
  assert.deepEqual(names(false), ['sensor.r_cleaned_area']);
  assert.deepEqual(names(true), ['vacuum.r#filter_left']);
});

test('con «segui il tramonto» la sera comincia quando scende il sole', () => {
  assert.equal(slotNow(17, 'below_horizon', true), 'sera');
  assert.equal(slotNow(17, 'below_horizon', false), 'pomeriggio');
  assert.equal(slotNow(20, 'above_horizon', true), 'pomeriggio');
  assert.equal(slotNow(8, 'below_horizon', true), 'mattina');
  assert.equal(slotNow(17, null, true), 'pomeriggio');
});

test('le previsioni arrivano in italiano', async () => {
  const id = 'weather.casa';
  const day = { datetime: '2026-12-24T11:00:00Z', condition: 'rainy', temperature: 9 };
  const outside = createBridge(
    {
      ...ha,
      entities: async () => [{ ...entity(id, 'a'), service: true, domain: 'met' }],
      states: async () => [{ entity_id: id, state: 'fog', attributes: {} }],
      query: async () => ({ [id]: { forecast: [day] } }),
    },
    openStore(':memory:')
  );
  await outside.refresh();
  assert.deepEqual(await outside.forecast(), {
    days: [{ ts: day.datetime, text: 'Pioggia', high: 9, low: null, rain: null }],
  });
});

test('le liste di Alexa si leggono al momento', async () => {
  const id = 'todo.spesa';
  const lists = createBridge(
    {
      ...ha,
      entities: async () => [{ ...entity(id, 'a'), service: true, domain: 'alexa_devices' }],
      states: async () => [{ entity_id: id, state: '1', attributes: {} }],
      query: async () => ({ [id]: { items: [{ summary: 'Pane', status: 'needs_action' }] } }),
    },
    openStore(':memory:')
  );
  await lists.refresh();
  assert.deepEqual(await lists.lists(), {
    lists: [{ id, items: [{ id: 'Pane', text: 'Pane', done: false }] }],
  });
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
  store.setFlag('smart', true);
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
