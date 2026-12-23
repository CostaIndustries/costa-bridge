// La musica contro uno Spotify finto che sbaglia come quello vero (prove del 23/12/2026).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBridge } from '../costa_bridge/src/bridge.ts';
import type { ServiceCall } from '../costa_bridge/src/sender.ts';
import { openStore } from '../costa_bridge/src/store.ts';

type Fault = 'lose' | 'fail' | undefined;
const READ_EVERY_MS = 25;
const PLAYLIST = 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** `real` è ciò che suona; Home Assistant lo riporta solo dopo una rilettura. */
function house({
  fault = (_: ServiceCall, _i: number): Fault => undefined,
  bounces = 0,
  options = {},
} = {}) {
  const real = {
    state: 'paused',
    source: 'Ovunque',
    track: 1,
    position: 40,
    volume: 0.3,
    playlist: undefined as string | undefined,
  };
  let readAt = Date.now();
  const readNow = () => {
    shown = { ...real };
    readAt = Date.now();
  };
  const echoVolumes: Record<string, number> = {};
  let shown = { ...real };
  const calls: ServiceCall[] = [];
  const flight = { now: 0, max: 0 };
  const online = { spotify: true, echo: true };
  const player = (id: string, name: string, model: string, domain: string) => ({
    entity_id: id,
    device: name,
    area: null,
    name,
    model,
    manufacturer: domain === 'spotify' ? 'Spotify AB' : 'Amazon',
    firmware: null,
    domain,
    service: domain === 'spotify',
  });
  const entities = [
    player('media_player.spotify_x', 'Spotify x', '', 'spotify'),
    player('media_player.sala', 'Echo Dot Sala', 'Echo Dot', 'alexa_devices'),
    player('media_player.bagno', 'Echo Dot Bagno', 'Echo Dot', 'alexa_devices'),
    player('media_player.ovunque', 'Ovunque', 'Speaker Group', 'alexa_devices'),
    player('media_player.festa', 'Facciamo festa', 'Speaker Group', 'alexa_devices'),
  ];
  const ha = {
    entities: async () => entities,
    states: async () =>
      entities.map(({ entity_id, domain }) =>
        domain === 'spotify'
          ? {
              entity_id,
              state: online.spotify ? shown.state : 'unavailable',
              attributes: {
                supported_features: 444983,
                source: shown.source,
                source_list: ['Echo Dot Bagno', 'Ovunque', 'Telefono'],
                media_content_id: `spotify:track:${shown.track}`,
                media_position: shown.position,
                media_position_updated_at: new Date(readAt).toISOString(),
                volume_level: shown.volume,
                media_playlist: shown.playlist,
              },
            }
          : {
              entity_id,
              state: online.echo ? 'idle' : 'unavailable',
              attributes: { volume_level: echoVolumes[entity_id] },
            }
      ),
    // Home Assistant non rilegge a ogni richiesta: intanto ripete lo stato di prima.
    update: async () => void (Date.now() - readAt >= READ_EVERY_MS && readNow()),
    call: async (call: ServiceCall) => {
      const { service, data } = call;
      const result = fault(call, calls.length);
      calls.push(call);
      flight.max = Math.max(flight.max, ++flight.now);
      await sleep(2);
      flight.now--;
      if (result === 'fail') throw new Error('Home Assistant HTTP 500');
      if (result === 'lose') return;
      const name = service.split('.')[1];
      if (name === 'media_play') real.state = 'playing';
      if (name === 'media_pause') real.state = 'paused';
      if (name === 'volume_set') real.volume = Number(data.volume_level);
      if (['media_next_track', 'send_text_command'].includes(name)) {
        real.track++;
        real.position = 0;
      }
      if (name === 'send_text_command') {
        const from = real.source;
        real.state = 'playing';
        // Come il vero: senza un posto, chi suona in un gruppo riparte su tutto il gruppo.
        real.source =
          / su (.+)$/.exec(String(data.text_command))?.[1] ??
          (from === 'Ovunque' ? from : String(data.device_id));
        // Visto dal vivo: risulta sul nuovo altoparlante, e poco dopo è di nuovo su quello di prima.
        if (bounces-- > 0) setTimeout(() => (real.source = from), 3);
      }
      readNow();
    },
    failures: async () => [],
    image: async () => '',
    query: async (): Promise<Record<string, unknown>> => ({
      'media_player.spotify_x': {
        children: [{ title: 'Mattina', media_content_id: PLAYLIST, thumbnail: null }],
      },
    }),
  };
  const bridge = createBridge(ha, openStore(':memory:'), {
    pollMs: 1,
    carefulPollMs: 1,
    gapMs: 1,
    retryMs: [1, 1, 1],
    musicReadMs: 0,
    musicVerifyMs: 150,
    settleMs: 15,
    amazonGapMs: 1,
    amazonJoinMs: 0,
    amazonCheckMs: 5,
    ...options,
  });
  const names = () => calls.map(({ service }) => service.split('.')[1]);
  return { bridge, calls, names, real, flight, online, echoVolumes };
}
const start = async (options?: Parameters<typeof house>[0]) => {
  const h = house(options);
  await h.bridge.refresh();
  return h;
};

test('Spotify non è un dispositivo della casa: ha la sua voce, con gli Echo dove suonare', async () => {
  const { bridge } = await start();
  assert.ok(!bridge.snapshot().devices.some(({ kind }) => kind === 'music' || kind === 'tv'));
  const { available, targets } = bridge.music();
  assert.equal(available, true);
  assert.deepEqual(
    targets.map(({ name, group }) => [name, group]),
    [
      ['Ovunque', true],
      ['Facciamo festa', true],
      ['Echo Dot Sala', false],
      ['Echo Dot Bagno', false],
    ]
  );
});

test('un solo flusso: Alexa avvia ovunque, poi i comandi vanno a Spotify', async () => {
  const { bridge, calls, names } = await start();
  for (const target of ['Echo Dot Bagno', 'Echo Dot Sala', 'Facciamo festa']) {
    const { confirmed } = await bridge.command('music', 'play', { target, title: 'Queen' });
    assert.equal(confirmed, true, target);
  }
  // Un gruppo non riceve frasi: parla uno degli Echo.
  assert.deepEqual(
    calls.map(({ data }) => [data.device_id, data.text_command]),
    [
      ['Echo Dot Bagno', 'riproduci Queen da Spotify su Echo Dot Bagno'],
      ['Echo Dot Sala', 'riproduci Queen da Spotify su Echo Dot Sala'],
      ['Echo Dot Sala', 'riproduci Queen da Spotify su Facciamo festa'],
    ]
  );
  await bridge.command('music', 'media', { command: 'next' });
  await bridge.command('music', 'set_volume', { value: 20 });
  assert.deepEqual(names().slice(3), ['media_next_track', 'volume_set']);
});

test('la musica che torna sull’altoparlante di prima non passa per riuscita', async () => {
  const { bridge, calls, real } = await start({ bounces: 1 });
  const done = await bridge.command('music', 'play', { target: 'Facciamo festa', title: 'Queen' });
  await sleep(10);
  assert.deepEqual([done.confirmed, real.source, calls.length], [true, 'Facciamo festa', 2]);

  const never = await start({ bounces: 9, options: { musicVerifyMs: 60 } });
  const lost = await never.bridge.command('music', 'play', {
    target: 'Facciamo festa',
    title: 'Queen',
  });
  assert.equal(lost.confirmed, false);
  assert.equal('reason' in lost && lost.reason, 'La musica sta suonando su Ovunque');
});

test('se parte un’altra playlist lo dice, senza ripetere l’avvio', async () => {
  const play = async (started: string | undefined, playlist?: string) => {
    const h = await start();
    h.real.playlist = started;
    const params = { target: 'Ovunque', title: 'la playlist Mattina', playlist };
    const { confirmed } = await h.bridge.command('music', 'play', params);
    assert.equal(h.calls.length, 1);
    return [confirmed, h.bridge.music().command?.reason];
  };
  assert.deepEqual(await play('Mattina 🔥', 'Mattina 🔥'), [true, undefined]);
  const reason = 'È partita un’altra playlist: Mattina Jazz';
  assert.deepEqual(await play('Mattina Jazz', 'Mattina 🔥'), [false, reason]);
  // Delle playlist create da Spotify il nome non si legge: nessun falso allarme.
  assert.deepEqual(await play(undefined, 'Mattina 🔥'), [true, undefined]);
  assert.deepEqual(await play('Mattina Jazz'), [true, undefined]);
});

test('il volume vero è quello dell’Echo che suona, anche se Spotify ne riporta un altro', async () => {
  const { bridge, calls, echoVolumes } = await start({ fault: () => 'lose' });
  echoVolumes['media_player.ovunque'] = 0.4;
  assert.equal((await bridge.command('music', 'set_volume', { value: 40 })).confirmed, true);
  assert.equal(calls.length, 1);
  const { values } = bridge.music();
  assert.equal(values?.volume, 40);
});

test('dieci cambi insieme: uno alla volta, tutti eseguiti', async () => {
  const { bridge, real, flight, calls } = await start();
  const skips = Array.from({ length: 10 }, () =>
    bridge.command('music', 'media', { command: 'next' })
  );
  assert.ok((await Promise.all(skips)).every(({ confirmed }) => confirmed === true));
  assert.deepEqual([calls.length, real.track, flight.max], [10, 11, 1]);
});

test('di tanti volumi in attesa parte l’ultimo', async () => {
  const { bridge, real, calls } = await start();
  const volumes = [20, 35, 25, 40].map(value => bridge.command('music', 'set_volume', { value }));
  assert.ok((await Promise.all(volumes)).every(({ confirmed }) => confirmed === true));
  assert.equal(real.volume, 0.4);
  assert.ok(calls.length <= 2, `${calls.length} invii`);
});

test('un comando perso senza errore si ripete una volta, un cambio canzone mai', async () => {
  const once = await start({ fault: (_, i) => (i === 0 ? 'lose' : undefined) });
  assert.equal((await once.bridge.command('music', 'set_volume', { value: 20 })).confirmed, true);
  assert.equal(once.calls.length, 2);

  const never = await start({ fault: () => 'lose' });
  const volume = await never.bridge.command('music', 'set_volume', { value: 20 });
  assert.deepEqual([volume.confirmed, never.calls.length], [false, 2]);
  const next = await never.bridge.command('music', 'media', { command: 'next' });
  assert.deepEqual([next.confirmed, never.calls.length], [false, 3]);
});

test('ogni fallimento dice che cosa non va, e la coda prosegue', async () => {
  const h = await start({
    fault: ({ service }) => (/text_command$/.test(service) ? 'fail' : undefined),
  });
  const [play, next] = await Promise.all([
    h.bridge.command('music', 'play', { target: 'Echo Dot Bagno', title: 'Queen' }),
    h.bridge.command('music', 'media', { command: 'next' }),
  ]);
  assert.equal(play.confirmed, false);
  assert.equal('reason' in play && play.reason, 'Echo Dot Bagno non ha iniziato a suonare');
  assert.equal(next.confirmed, true);

  h.online.spotify = false;
  await h.bridge.command('music', 'set_volume', { value: 10 });
  const { command } = h.bridge.music();
  assert.equal(command?.status, 'failed');
  assert.equal(command?.reason, 'Home Assistant non raggiunge Spotify');
});

test('pausa e ripresa: se è già così non si invia nulla', async () => {
  const { bridge, names, real } = await start();
  assert.equal((await bridge.command('music', 'media', { command: 'pause' })).confirmed, true);
  assert.deepEqual(names(), []);
  // Ripresa a voce: il bridge non lo sa finché non rilegge.
  real.state = 'playing';
  await sleep(READ_EVERY_MS + 5);
  assert.equal((await bridge.command('music', 'media', { command: 'pause' })).confirmed, true);
  assert.deepEqual(names(), ['media_pause']);
});

test('una lettura vecchia non basta per dire «è già in pausa»', async t => {
  const { bridge, names } = await start({ options: { musicReadMs: 60_000 } });
  await bridge.command('music', 'media', { command: 'pause' });
  assert.deepEqual(names(), []);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 5000);
  void bridge.command('music', 'media', { command: 'pause' });
  await sleep(10);
  assert.deepEqual(names(), ['media_pause']);
});

test('richieste non ammesse: non arrivano a Home Assistant', async () => {
  const { bridge, calls, online } = await start();
  const refused = (params: object, message: RegExp) =>
    assert.rejects(bridge.command('music', 'play', params), message);
  await refused({ target: 'Cantina', title: 'Queen' }, /sconosciuto/);
  await refused({ target: 'Echo Dot Sala' }, /non ammesso/);
  online.echo = false;
  await bridge.refresh();
  await refused({ target: 'Echo Dot Sala', title: 'Queen' }, /non è collegato/);
  assert.equal(calls.length, 0);
});

test('playlist: lette da Spotify, e le ultime note quando non suona nulla', async () => {
  const { bridge, real } = await start();
  real.state = 'idle';
  const items = [{ uri: PLAYLIST, title: 'Mattina', image: null }];
  assert.deepEqual(await bridge.library(), { items, stale: false });
  await bridge.command('music', 'set_volume', { value: 30 });
  assert.deepEqual(await bridge.library(), { items, stale: true });

  const idle = house();
  idle.real.state = 'idle';
  await idle.bridge.refresh();
  await idle.bridge.command('music', 'set_volume', { value: 30 });
  await assert.rejects(idle.bridge.library(), /non ancora lette/);
});
