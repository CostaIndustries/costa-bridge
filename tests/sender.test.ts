// Il modulo d'invio contro lampade finte che sbagliano come quelle vere (prove del 23/12/2026).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createBridge } from '../costa_bridge/src/bridge.ts';
import type { ServiceCall } from '../costa_bridge/src/sender.ts';
import { openStore } from '../costa_bridge/src/store.ts';

const GAP = 40;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type Fault = (call: ServiceCall, index: number) => 'lose' | 'fail' | undefined;

/** `declared` è ciò che la lampada dice, `real` ciò che si vede. */
function house({ fault = (() => undefined) as Fault, assumed = false, options = {} } = {}) {
  const log: { at: number; data: Record<string, any>; service: string }[] = [];
  const declared: Record<string, any> = { on: true, brightness: 255, color: [0, 0, 255] };
  const real = { color: [0, 0, 255] as unknown };
  const lamp = { online: true, inFlight: 0, maxInFlight: 0, latency: 1, changedAt: 0 };
  const ha = {
    entities: async () => [
      {
        entity_id: 'light.a',
        device: 'lamp',
        area: 'Bagno',
        name: 'Lampada',
        model: 'H600C',
        manufacturer: null,
        firmware: null,
      },
    ],
    states: async () => {
      const white = typeof declared.color === 'number';
      return [
        {
          entity_id: 'light.a',
          state: !lamp.online ? 'unavailable' : declared.on ? 'on' : 'off',
          attributes: {
            brightness: declared.brightness,
            color_mode: white ? 'color_temp' : 'hs',
            supported_color_modes: ['color_temp', 'hs'],
            color_temp_kelvin: white ? declared.color : null,
            rgb_color: white ? [255, 255, 251] : declared.color,
            min_color_temp_kelvin: 2700,
            max_color_temp_kelvin: 6535,
            assumed_state: assumed,
          },
        },
        { entity_id: 'weather.casa', state: 'sunny', attributes: {} },
      ];
    },
    update: async () => {},
    failures: async () => [],
    call: async (call: ServiceCall) => {
      const { data, service } = call;
      const result = fault(call, log.length);
      log.push({ at: Date.now(), data, service });
      lamp.maxInFlight = Math.max(lamp.maxInFlight, ++lamp.inFlight);
      await sleep(lamp.latency);
      lamp.inFlight--;
      if (result === 'fail') throw new Error('Channel is closed');
      if (result === 'lose') return;
      declared.on = service !== 'light.turn_off';
      const color = data.color_temp_kelvin ?? data.rgb_color;
      if (color !== undefined) {
        // Difetti veri: un colore già dichiarato è ignorato, e con l'intensità addosso si perde.
        const same = JSON.stringify(color) === JSON.stringify(declared.color);
        if (!same && data.brightness_pct === undefined) real.color = color;
        declared.color = color;
      }
      if (data.brightness_pct) declared.brightness = Number(data.brightness_pct) * 2.55;
    },
    image: async () => '',
    query: async () => ({}),
  };
  const store = openStore(':memory:');
  const bridge = createBridge(ha, store, {
    gapMs: GAP,
    pollMs: 2,
    carefulPollMs: 5,
    verifyMs: 20,
    retryMs: [5, 5, 5],
    giveUpMs: 5000,
    ...options,
  });
  const send = (action: string, params: object = {}) => bridge.command('lamp', action, params);
  return { bridge, store, log, declared, real, lamp, send };
}
const SCENE = { scene: 'notte', color: '#ff2a1a', brightness: 5 };
const RED = [255, 42, 26];

test('colore e intensità mai insieme, e con la pausa fra ogni invio', async () => {
  const h = house();
  await h.bridge.refresh();
  assert.equal((await h.send('apply_scene', SCENE)).confirmed, true);
  await h.send('set_brightness', { value: 60 });
  assert.equal(h.log.length, 4);
  for (const { data } of h.log) {
    assert.ok(!('brightness_pct' in data && ('rgb_color' in data || 'color_temp_kelvin' in data)));
  }
  assert.equal(h.log[0].data.brightness_pct, 5, 'prima l’intensità: una luce bassa non abbaglia');
  h.log.slice(1).forEach(({ at }, i) => assert.ok(at - h.log[i].at >= GAP, `pausa ${i}`));
  assert.deepEqual(h.real.color, RED);
});

test('sblocca la lampada che dichiara già il colore giusto ma ne mostra un altro', async () => {
  const h = house();
  h.declared.color = 4000;
  await h.bridge.refresh();
  await h.send('set_tone', { value: 4000 });
  assert.equal(h.real.color, 4000);
});

test('comando perso in silenzio: se ne accorge e ritenta', async () => {
  const h = house({ fault: (_, i) => (i < 2 ? 'lose' : undefined) });
  await h.bridge.refresh();
  assert.equal((await h.send('set_tone', { value: 4000 })).confirmed, true);
  assert.equal(h.log.length, 4);
  assert.equal(h.real.color, 4000);
});

test('errore di collegamento: ritenta da capo', async () => {
  const h = house({ fault: (_, i) => (i === 0 ? 'fail' : undefined) });
  await h.bridge.refresh();
  assert.equal((await h.send('apply_scene', SCENE)).confirmed, true);
  assert.deepEqual(h.real.color, RED);
  assert.equal(h.log.length, 4);
});

test('i tentativi finiscono, e l’esito lo dice', async () => {
  const h = house({ fault: () => 'fail' });
  await h.bridge.refresh();
  assert.equal((await h.send('turn_off')).confirmed, false);
  assert.equal(h.log.length, 4);
  assert.equal(h.bridge.snapshot().devices[0].command?.status, 'failed');
});

test('lampada che non si può rileggere: mai «confermato»', async () => {
  const h = house({ assumed: true });
  await h.bridge.refresh();
  assert.equal((await h.send('set_tone', { value: 4000 })).confirmed, null);
  assert.equal(h.bridge.snapshot().devices[0].command?.status, 'unverifiable');
});

test('tanti comandi di fila: un invio alla volta, si uniscono e vale l’ultimo', async () => {
  const h = house();
  h.lamp.latency = 10;
  await h.bridge.refresh();
  const replies = await Promise.all([
    h.send('set_tone', { value: 3000 }),
    h.send('set_tone', { value: 5000 }),
    h.send('set_brightness', { value: 40 }),
  ]);
  assert.ok(replies.every(reply => reply.confirmed));
  assert.equal(h.lamp.maxInFlight, 1);
  assert.equal(h.real.color, 5000);
  assert.equal(Math.round(h.declared.brightness / 2.55), 40);
});

test('spegnere durante una regolazione vince', async () => {
  const h = house();
  await h.bridge.refresh();
  const first = h.send('apply_scene', SCENE);
  await sleep(GAP / 2);
  assert.equal((await h.send('turn_off')).confirmed, true);
  await first;
  assert.equal(h.log.at(-1)!.service, 'light.turn_off');
  assert.equal(h.declared.on, false);
});

test('se la lampada è lenta risponde comunque, e il lavoro prosegue', async () => {
  const h = house({ options: { replyMs: 10 } });
  await h.bridge.refresh();
  const reply = await h.send('set_tone', { value: 4000 });
  assert.deepEqual([reply.confirmed, reply.pending], [false, true]);
  assert.equal(h.bridge.snapshot().devices[0].command?.status, 'applying');
  await sleep(GAP * 4);
  assert.equal(h.bridge.snapshot().devices[0].command?.status, 'confirmed');
  assert.equal(h.real.color, 4000);
});

test('la tonalità intelligente non tocca una lampada con un comando in corso', async () => {
  const h = house();
  await h.bridge.refresh();
  h.store.setFlag('smart', true);
  const sent = h.send('turn_on');
  assert.equal(h.bridge.smartLight(9).length, 0);
  await sent;
  assert.equal(h.bridge.smartLight(9).length, 1);
  await sleep(GAP * 5);
});

test('spenta da altri durante la tonalità intelligente: non si riaccende', async () => {
  const h = house();
  await h.bridge.refresh();
  h.store.setFlag('smart', true);
  const jobs = h.bridge.smartLight(9);
  await sleep(GAP / 2);
  h.declared.on = false;
  await h.bridge.refresh();
  await Promise.all(jobs);
  assert.equal(h.declared.on, false);
  assert.equal(h.log.length, 1);
});

test('i comandi partono solo dal modulo d’invio', () => {
  const dir = new URL('../costa_bridge/src/', import.meta.url);
  const source = (file: string) => readFileSync(new URL(file, dir), 'utf8');
  const files = readdirSync(dir);
  assert.deepEqual(
    files.filter(file => source(file).includes('services/')),
    ['ha.ts']
  );
  // Il bridge passa `ha.call` a createSender: è l'unico uso ammesso.
  const uses = files.flatMap(file => source(file).match(/\bha\.call\b/g) ?? []);
  assert.equal(uses.length, 1);
});

test('l’ultimo comando resta leggibile per intero, poi scade', async () => {
  const h = house({ options: { keepCommandMs: 60 } });
  await h.bridge.refresh();
  const last = () => h.bridge.snapshot().devices[0].command;
  assert.equal(last(), undefined);
  const sent = h.send('set_brightness', { value: 40 });
  assert.equal(last()?.status, 'applying');
  await sent;
  const { ms, values, ...rest } = last()!;
  assert.deepEqual(rest, {
    action: 'set_brightness',
    params: { value: 40 },
    status: 'confirmed',
  });
  assert.equal(values?.brightness, 40);
  await sleep(20);
  assert.equal(last()?.ms, ms, 'la durata si ferma quando il comando finisce');
  await sleep(60);
  assert.equal(last(), undefined);
});

test('la tonalità intelligente non passa per un comando dell’utente', async () => {
  const h = house();
  await h.bridge.refresh();
  h.bridge.setSmart(true);
  await Promise.all(h.bridge.smartLight(12));
  assert.ok(h.log.length > 0);
  assert.equal(h.bridge.snapshot().devices[0].command, undefined);
});

test('termostato: un solo invio, conferma quando Netatmo aggiorna, vale l’ultimo comando', async () => {
  const attributes = { temperature: 20, min_temp: 7, max_temp: 30, preset_mode: 'schedule' };
  const sent: ServiceCall[] = [];
  const bridge = createBridge(
    {
      entities: async () => [
        {
          entity_id: 'climate.a',
          device: 'term',
          area: 'Cucina',
          name: 'Cucina',
          model: null,
          manufacturer: null,
          firmware: null,
        },
      ],
      states: async () => [{ entity_id: 'climate.a', state: 'auto', attributes }],
      update: async () => {},
      failures: async () => [],
      call: async call => void sent.push(call),
      image: async () => '',
      query: async () => ({}),
    },
    openStore(':memory:'),
    { pollMs: 2, slowPollMs: 5, verifyMs: 10, retryMs: [1, 1, 1], replyMs: 20 }
  );
  await bridge.refresh();
  assert.equal(bridge.snapshot().devices[0].name, 'Termostato Cucina');
  assert.equal((await bridge.command('term', 'set_setpoint', { value: 21 })).pending, true);
  await bridge.command('term', 'set_setpoint', { value: 21.5 });
  await sleep(60);
  assert.deepEqual(
    sent.map(({ data }) => data.temperature),
    [21, 21.5]
  );
  assert.equal(bridge.snapshot().devices[0].command?.status, 'applying');
  attributes.temperature = 21.5;
  await sleep(30);
  assert.equal(bridge.snapshot().devices[0].command?.status, 'confirmed');
});
