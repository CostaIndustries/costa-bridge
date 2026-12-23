// Il canale verso Amazon contro un finto Home Assistant che, come quello vero, risponde sempre «ok»
// e scrive i rifiuti solo nel registro degli errori.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBridge } from '../costa_bridge/src/bridge.ts';
import type { HaFailure } from '../costa_bridge/src/channels.ts';
import type { ServiceCall } from '../costa_bridge/src/sender.ts';
import { openStore } from '../costa_bridge/src/store.ts';

const GAP = 60;
const CHECK = 40;
const LOGGED_AFTER = 25;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** `refuse` dice quali richieste (contate da 0) Amazon rifiuta. */
async function house({ refuse = (_: number): boolean => false, blind = false } = {}) {
  const sent: { at: number; call: ServiceCall }[] = [];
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
        const index = sent.push({ at: Date.now(), call }) - 1;
        if (!refuse(index)) return;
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
      amazonMaxGapMs: GAP * 4,
      amazonCalmMs: 10_000,
      amazonJoinMs: 5,
      amazonCheckMs: CHECK,
      amazonSpreadMs: 30,
    }
  );
  await bridge.refresh();
  const command = () => bridge.snapshot().devices.find(({ id }) => id === 'echo')!.command;
  const gaps = () => sent.slice(1).map(({ at }, index) => at - sent[index].at);
  return { bridge, sent, command, gaps };
}

/** Tocchi in sequenza, come da una mano vera. */
async function press(bridge: Awaited<ReturnType<typeof house>>['bridge'], all: object[]) {
  const replies = [];
  for (const params of all) {
    replies.push(bridge.command('echo', 'sound', params));
    await sleep(10);
  }
  return replies;
}

const sound = (name: string) => ({ sound: name });
const [BELL, HORN, CAT] = ['bell_02', 'air_horn_03', 'amzn_sfx_cat_meow_1x_01'].map(sound);

test('suoni diversi partono tutti, distanziati; intanto risultano in coda', async () => {
  const { bridge, sent, command, gaps } = await house();
  const all = await press(bridge, [BELL, HORN, CAT]);
  assert.equal(sent.length, 1);
  assert.equal(command()?.queued, true);
  await Promise.all(all);
  assert.equal(sent.length, 3);
  assert.ok(
    gaps().every(gap => gap >= GAP - 2),
    `distanze ${gaps()}`
  );
  assert.equal(command()?.status, 'unverifiable');
  assert.equal(command()?.queued, undefined);
});

test('comandi arrivati nello stesso istante partono comunque in fila, in ordine', async () => {
  const { bridge, sent, gaps } = await house();
  await Promise.all([BELL, HORN, CAT].map(params => bridge.command('echo', 'sound', params)));
  assert.deepEqual(
    sent.map(({ call }) => call.data.sound),
    [BELL, HORN, CAT].map(params => params.sound)
  );
  assert.ok(gaps().every(gap => gap >= GAP - 2));
});

test('lo stesso suono ripremuto in attesa parte una volta, ripremuto dopo riparte', async () => {
  const { bridge, sent } = await house();
  await Promise.all(await press(bridge, [BELL, HORN, HORN, HORN]));
  assert.equal(sent.length, 2);
  await bridge.command('echo', 'sound', HORN);
  assert.equal(sent.length, 3);
});

test('un rifiuto si rimanda una volta, più tardi', async () => {
  const { bridge, sent, command, gaps } = await house({ refuse: index => index === 0 });
  await bridge.command('echo', 'speak', { message: 'ciao' });
  assert.equal(sent.length, 2);
  assert.ok(gaps()[0] >= GAP * 2 - 2, `distanza ${gaps()[0]}`);
  assert.equal(command()?.status, 'unverifiable');
});

test('due rifiuti: esito non riuscito con il motivo, anche per chi ha ripremuto', async () => {
  const { bridge, sent, command } = await house({ refuse: index => index > 0 });
  const [, ...replies] = await Promise.all(await press(bridge, [BELL, HORN, HORN]));
  assert.equal(sent.length, 3);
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
  assert.equal(sent.length, 1);
  assert.equal(command()?.status, 'unverifiable');
});

test('gli altri servizi non aspettano la coda di Amazon', async () => {
  const { bridge, sent } = await house();
  const sounds = await press(bridge, [BELL, HORN]);
  await bridge.command('robot', 'locate', {});
  assert.equal(sent[1].call.service, 'vacuum.locate');
  await Promise.all(sounds);
});
