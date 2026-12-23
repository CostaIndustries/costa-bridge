// Il canale verso Amazon contro un finto Home Assistant che, come quello vero, risponde sempre «ok»
// e scrive i rifiuti solo nel registro degli errori.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBridge } from '../costa_bridge/src/bridge.ts';
import type { HaFailure } from '../costa_bridge/src/channels.ts';
import type { ServiceCall } from '../costa_bridge/src/sender.ts';
import { openStore } from '../costa_bridge/src/store.ts';

const GAP = 150;
const CHECK = 120;
const LOGGED_AFTER = 60;
const JOIN = 60;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * `refuse` dice quali richieste (contate da 0) Amazon rifiuta. Come la libreria vera, i comandi
 * arrivati insieme fanno una richiesta sola.
 */
async function house({ refuse = (_: number): boolean => false, blind = false } = {}) {
  const requests: { at: number; calls: ServiceCall[] }[] = [];
  const others: string[] = [];
  const log: HaFailure[] = [];
  const entity = (entity_id: string, device: string, domain: string) => ({
    entity_id,
    device,
    area: 'Sala',
    name: device,
    model: null,
    manufacturer: domain === 'alexa_devices' ? 'Amazon' : null,
    firmware: null,
    domain,
  });
  const bridge = createBridge(
    {
      entities: async () => [
        entity('media_player.echo_a', 'echo', 'alexa_devices'),
        entity('notify.echo_a_speak', 'echo', 'alexa_devices'),
        entity('notify.echo_a_announce', 'echo', 'alexa_devices'),
        entity('vacuum.r', 'robot', 'dreame_vacuum'),
      ],
      states: async () => [
        { entity_id: 'media_player.echo_a', state: 'idle', attributes: { volume_level: 0.3 } },
        { entity_id: 'notify.echo_a_speak', state: 'unknown', attributes: {} },
        { entity_id: 'notify.echo_a_announce', state: 'unknown', attributes: {} },
        { entity_id: 'vacuum.r', state: 'docked', attributes: {} },
      ],
      update: async () => {},
      image: async () => '',
      query: async () => ({}),
      failures: async () => {
        if (blind) throw new Error('collegamento non riuscito');
        return log;
      },
      call: async call => {
        if (call.service.startsWith('vacuum.')) return void others.push(call.service);
        const open = requests.at(-1);
        if (open && Date.now() - open.at < JOIN) return void open.calls.push(call);
        if (!refuse(requests.push({ at: Date.now(), calls: [call] }) - 1)) return;
        setTimeout(() => {
          // Una voce sola, con l'ora dell'ultima volta: così fa `system_log`.
          log[0] = {
            name: 'aioamazondevices',
            message: ['Failed to send batch of 1 operations'],
            exception: 'CannotRetrieveData: Request failed: Too Many Requests',
            timestamp: Date.now() / 1000,
          };
        }, LOGGED_AFTER);
      },
    },
    openStore(':memory:'),
    {
      pollMs: 1,
      verifyMs: 10,
      retryMs: [1],
      replyMs: 2000,
      amazonGapMs: GAP,
      amazonMaxGapMs: GAP * 2,
      amazonCalmMs: 10_000,
      amazonJoinMs: 5,
      amazonCheckMs: CHECK,
      amazonSpreadMs: 100,
    }
  );
  await bridge.refresh();
  const command = () => bridge.snapshot().devices.find(({ id }) => id === 'echo')!.command;
  const gaps = () => requests.slice(1).map(({ at }, index) => at - requests[index].at);
  /** Che cosa è partito, richiesta per richiesta. */
  const sent = () =>
    requests.map(({ calls }) => calls.map(({ data }) => data.sound ?? data.text_command));
  return { bridge, sent, others, command, gaps };
}

// Distanze confrontate con un margine: a computer carico un invio si annota in ritardo.
/** Tocchi in sequenza, come da una mano vera. */
async function press(bridge: Awaited<ReturnType<typeof house>>['bridge'], all: object[]) {
  const replies = [];
  for (const params of all) {
    replies.push(bridge.command('echo', 'sound', params));
    // Il primo dev'essere già partito: gli altri aspettano il turno dopo.
    if (replies.length === 1) await sleep(50);
  }
  return replies;
}

const NAMES = ['bell_02', 'air_horn_03', 'amzn_sfx_cat_meow_1x_01'];
const [BELL, HORN, CAT] = NAMES.map(sound => ({ sound }));

test('chi aspetta il turno parte insieme, in ordine; intanto risulta in coda', async () => {
  const { bridge, sent, command, gaps } = await house();
  const all = await press(bridge, [BELL, HORN, CAT]);
  assert.deepEqual(sent(), [[BELL.sound]]);
  assert.equal(command()?.queued, true);
  await Promise.all(all);
  assert.deepEqual(sent(), [[BELL.sound], [HORN.sound, CAT.sound]]);
  assert.ok(gaps()[0] >= GAP * 0.8, `distanza ${gaps()[0]}`);
  assert.equal(command()?.status, 'unverifiable');
  assert.equal(command()?.queued, undefined);
});

test('una domanda ad Alexa viaggia da sola, e l’ordine resta', async () => {
  const { bridge, sent } = await house();
  const replies = await press(bridge, [BELL, HORN]);
  replies.push(bridge.command('echo', 'ask', { message: 'che ore sono' }));
  replies.push(bridge.command('echo', 'sound', CAT));
  await Promise.all(replies);
  assert.deepEqual(sent(), [[BELL.sound], [HORN.sound], ['che ore sono'], [CAT.sound]]);
});

test('lo stesso suono ripremuto in attesa parte una volta, ripremuto dopo riparte', async () => {
  const { bridge, sent } = await house();
  await Promise.all(await press(bridge, [BELL, HORN, HORN, HORN]));
  assert.deepEqual(sent(), [[BELL.sound], [HORN.sound]]);
  await bridge.command('echo', 'sound', HORN);
  assert.equal(sent().length, 3);
});

test('una richiesta rifiutata riparte intera, più tardi', async () => {
  const { bridge, sent, command, gaps } = await house({ refuse: index => index === 1 });
  await Promise.all(await press(bridge, [BELL, HORN, CAT]));
  assert.deepEqual(sent(), [[BELL.sound], [HORN.sound, CAT.sound], [HORN.sound, CAT.sound]]);
  assert.ok(gaps()[1] >= GAP * 1.6, `distanza ${gaps()[1]}`);
  assert.equal(command()?.status, 'unverifiable');
});

test('sempre rifiutato: tre nuovi invii, poi non riuscito con il motivo, anche per chi ha ripremuto', async () => {
  const { bridge, sent, command } = await house({ refuse: index => index > 0 });
  const [, ...replies] = await Promise.all(await press(bridge, [BELL, HORN, HORN]));
  assert.deepEqual(sent(), [[BELL.sound], ...Array(4).fill([HORN.sound])]);
  for (const reply of replies) {
    assert.equal(reply.confirmed, false);
    assert.match(String('reason' in reply && reply.reason), /Amazon/);
  }
  assert.equal(command()?.status, 'failed');
  assert.match(command()?.reason ?? '', /Amazon/);
});

test('registro illeggibile: il comando resta non verificabile e non si ripete', async () => {
  const { bridge, sent, command } = await house({ blind: true });
  await bridge.command('echo', 'sound', BELL);
  assert.equal(sent().length, 1);
  assert.equal(command()?.status, 'unverifiable');
});

test('gli altri servizi non aspettano la coda di Amazon', async () => {
  const { bridge, sent, others } = await house();
  const sounds = await press(bridge, [BELL, HORN]);
  await bridge.command('robot', 'locate', {});
  assert.deepEqual(others, ['vacuum.locate']);
  assert.equal(sent().length, 1);
  await Promise.all(sounds);
});
