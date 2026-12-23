// Il servizio: tiene l'ultima lettura di Home Assistant, esegue i comandi, campiona lo storico.
import { isDeepStrictEqual } from 'node:util';
import { slotNow, SLOTS, weatherGroup } from './ambient.ts';
import type { HaFailure } from './channels.ts';
import { commandJob } from './commands.ts';
import { buildDevices, type BridgeDevice, type HaEntity, type HaState } from './devices.ts';
import { measures, states as stateValues, inItalian } from './features.ts';
import { musicFailure, wrongPlaylist, musicTargets, musicVolume } from './music.ts';
import { createSender, type Confirmed, type Job, type ServiceCall, type Timing } from './sender.ts';
import { smartLightJobs } from './smart-light.ts';
import type { Feature } from './contract.ts';
import type { Store } from './store.ts';
import type { Trace } from './trace.ts';

export interface HomeAssistant {
  states(): Promise<HaState[]>;
  entities(): Promise<HaEntity[]>;
  call(call: ServiceCall): Promise<void>;
  /** Rilettura immediata di un'entità che Home Assistant aggiorna di rado. */
  update(entity: string): Promise<void>;
  image(entity: string): Promise<string>;
  query(call: ServiceCall): Promise<Record<string, unknown>>;
  /** Errori e avvisi recenti, dal registro di Home Assistant. */
  failures(): Promise<HaFailure[]>;
}

// Azioni che sospendono o riattivano la Tonalità intelligente sulla lampada.
const MANUAL_BY_ACTION: Record<string, boolean> = {
  set_brightness: true,
  apply_scene: true,
  set_tone: true,
  set_auto: false,
};

export class CommandError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Il sito aspetta al massimo 18 s: oltre questo tempo si risponde e il lavoro prosegue da solo.
const REPLY_MS = 15_000;
const SLOW_REPLY_MS = 1500;
const REFUSED = 'Amazon rifiuta per troppe richieste: riprova tra un minuto';
// Un esito più vecchio non interessa più a chi apre la pagina.
const KEEP_COMMAND_MS = 600_000;
// Home Assistant rilegge Spotify ogni 30 s: durante un comando lo si chiede, ma non a ogni lettura.
const MUSIC_READ_MS = 2000;

interface ForecastDay {
  datetime: string;
  condition: string;
  temperature?: number;
  templow?: number;
  precipitation?: number;
}

interface MediaItem {
  title: string;
  media_content_id: string;
  thumbnail?: string | null;
}

interface ListItem {
  uid?: string;
  summary: string;
  status: string;
}

/** L'ultimo comando dato da una persona: la pagina lo ritrova anche dopo una ricarica. */
interface LastCommand {
  action: string;
  params: unknown;
  startedAt: number;
  /** Assente finché il comando è in corso. */
  end?: {
    confirmed: Confirmed;
    at: number;
    values: BridgeDevice['state']['values'];
    /** Che cosa non è andato, quando si sa. */
    reason?: string;
  };
}

/** `command` nelle risposte dell'API. */
interface CommandReport {
  action: string;
  params: unknown;
  status: 'applying' | 'confirmed' | 'failed' | 'unverifiable';
  ms: number;
  /** In corso, ma non ancora partito: aspetta il turno del suo servizio. */
  queued?: true;
  values?: BridgeDevice['state']['values'];
  reason?: string;
}

export function createBridge(
  ha: HomeAssistant,
  store: Store,
  {
    replyMs = REPLY_MS,
    keepCommandMs = KEEP_COMMAND_MS,
    musicReadMs = MUSIC_READ_MS,
    trace = () => {},
    drops = () => new Map(),
    ...timing
  }: Partial<Timing> & {
    replyMs?: number;
    keepCommandMs?: number;
    musicReadMs?: number;
    trace?: Trace;
    /** Cadute Bluetooth da un certo istante, per indirizzo. */
    drops?: (since: number) => Map<string, number>;
  } = {}
) {
  let devices = new Map<string, BridgeDevice>();
  let weather: string | null = null;
  let weatherId: string | null = null;
  let sun: string | null = null;
  let readAt: string | null = null;
  let bluetoothDrops = new Map<string, number>();
  const noted = store.lastEvents();
  const applied = new Map<string, string>();
  const scenes = new Map<string, string>();
  const commands = new Map<string, LastCommand>();
  let library: { uri: string; title: string; image: string | null }[] | null = null;
  let musicReadAt = 0;

  const all = (kind: BridgeDevice['kind']) =>
    [...devices.values()].filter(device => device.kind === kind);

  /** Le lampade Bluetooth si riconoscono dalla fine dell'indirizzo, che è nel nome dell'entità. */
  function dropsOf(device: BridgeDevice): Feature[] {
    const tail = /_([0-9a-f]{4})$/.exec(device.entities.main)?.[1];
    const found = [...bluetoothDrops].find(
      ([address]) => tail && address.replaceAll(':', '').toLowerCase().endsWith(tail)
    );
    if (!found) return [];
    return [
      {
        id: 'bluetooth_drops',
        label: 'Cadute del collegamento nelle ultime 24 ore',
        group: 'health',
        type: 'reading',
        value: found[1],
      },
    ];
  }

  /** Annota gli stati cambiati dall'ultima lettura. */
  function note(device: BridgeDevice) {
    for (const [metric, value] of stateValues(device.state.values, device.features)) {
      const key = `${device.id} ${metric}`;
      if (noted.get(key) === value) continue;
      noted.set(key, value);
      store.addEvent(device.id, metric, value);
    }
  }

  /** Durate e non orari: l'orologio di chi legge può essere diverso. */
  function lastCommand(id: string): CommandReport | undefined {
    const last = commands.get(id);
    if (!last) return undefined;
    const { action, params, startedAt, end } = last;
    if (!end) {
      const queued = sender.queued(id) && { queued: true as const };
      return { action, params, status: 'applying', ms: Date.now() - startedAt, ...queued };
    }
    if (Date.now() - end.at > keepCommandMs) return undefined;
    const { confirmed, at, values, reason } = end;
    const status = confirmed === null ? 'unverifiable' : confirmed ? 'confirmed' : 'failed';
    return { action, params, status, ms: at - startedAt, values, ...(reason && { reason }) };
  }

  async function refresh() {
    const [entities, states] = await Promise.all([ha.entities(), ha.states()]);
    const outside = states.find(state => state.entity_id.startsWith('weather.'));
    weather = outside?.state ?? null;
    weatherId = outside?.entity_id ?? null;
    const before = devices;
    devices = new Map(buildDevices(entities, states).map(device => [device.id, device]));
    sun = states.find(state => state.entity_id === 'sun.sun')?.state ?? null;
    for (const device of devices.values()) {
      device.features.push(...dropsOf(device));
      note(device);
      if (device.kind !== 'light') continue;
      const seen = { light: device.light, ...device.state };
      const old = before.get(device.id);
      if (old && isDeepStrictEqual(seen, { light: old.light, ...old.state })) continue;
      trace(device.id, 'state', { name: device.name, ...seen });
    }
    readAt = new Date().toISOString();
  }

  const sender = createSender({
    call: call => ha.call(call),
    failures: () => ha.failures(),
    known: id => devices.get(id),
    read: async id => {
      const known = devices.get(id);
      if (known?.kind === 'music' && Date.now() - musicReadAt >= musicReadMs) {
        musicReadAt = Date.now();
        await ha.update(known.entities.main);
      }
      await refresh();
      return devices.get(id);
    },
    timing,
    trace,
  });

  return {
    refresh,

    snapshot() {
      const manual = store.manual();
      return {
        weather,
        devices: [...devices.values()]
          .filter(device => device.kind !== 'music')
          .map(
            ({
              entities: _,
              assumed: _a,
              light: _l,
              playback: _p,
              calibration: _c,
              state,
              ...device
            }) => {
              const scene = scenes.get(device.id);
              return {
                ...device,
                manual: manual.has(device.id),
                command: lastCommand(device.id),
                state: {
                  ...state,
                  values: scene ? { ...state.values, scene } : state.values,
                  read_at: readAt!,
                },
              };
            }
          ),
      };
    },

    /** Che cosa suona, dove si può suonare e com'è andato l'ultimo comando. */
    music() {
      const [device] = all('music');
      if (!device) return { available: false, targets: [] };
      return {
        available: device.state.online,
        id: device.id,
        values: { ...device.state.values, volume: musicVolume(device, all('speaker')) },
        targets: musicTargets(all('speaker')),
        command: lastCommand(device.id),
      };
    },

    /**
     * Playlist dell'utente. Home Assistant le dà solo con una riproduzione attiva o in pausa:
     * altrimenti valgono le ultime lette.
     */
    async library() {
      const [device] = all('music');
      if (!device?.state.online) throw new CommandError(404, 'Spotify non è collegato');
      if (device.state.values.player) {
        const { main } = device.entities;
        const found = await ha.query({
          service: 'media_player.browse_media',
          data: {
            entity_id: main,
            media_content_type: 'spotify://current_user_playlists',
            media_content_id: 'current_user_playlists',
          },
        });
        const { children = [] } = (found[main] ?? {}) as { children?: MediaItem[] };
        library = children.map(({ title, media_content_id, thumbnail }) => ({
          uri: media_content_id,
          title,
          image: thumbnail ?? null,
        }));
        return { items: library, stale: false };
      }
      if (!library) {
        throw new CommandError(409, 'Playlist non ancora lette: avvia la musica una volta');
      }
      return { items: library, stale: true };
    },

    async map(id: string) {
      const entity = devices.get(id)?.entities.map;
      if (!entity) throw new CommandError(404, 'Mappa non disponibile');
      return { image: await ha.image(entity) };
    },

    /** Previsioni dei prossimi giorni, lette al momento. */
    async forecast() {
      if (!weatherId) return { days: [] };
      const found = await ha.query({
        service: 'weather.get_forecasts',
        data: { entity_id: weatherId, type: 'daily' },
      });
      const { forecast = [] } = (found[weatherId] ?? {}) as { forecast?: ForecastDay[] };
      return {
        days: forecast.map(day => ({
          ts: day.datetime,
          text: inItalian(day.condition),
          high: day.temperature ?? null,
          low: day.templow ?? null,
          rain: day.precipitation ?? null,
        })),
      };
    },

    /** Notifica di Netatmo, inoltrata com'è: la firma la controlla l'integrazione. */
    async netatmo(body: string, signature: string): Promise<boolean> {
      const { accepted } = await ha.query({
        service: 'costa_smarther.receive_notification',
        data: { body, signature },
      });
      return accepted === true;
    },

    /** Liste di Alexa, lette al momento: nel ciclo dei 2 secondi sarebbero troppe richieste. */
    async lists() {
      const ids = [...devices.values()].flatMap(device => device.entities.lists ?? []);
      if (!ids.length) return { lists: [] };
      const found = await ha.query({ service: 'todo.get_items', data: { entity_id: ids } });
      return {
        lists: ids.map(id => ({
          id,
          items: ((found[id] as { items?: ListItem[] })?.items ?? []).map(item => ({
            id: item.uid ?? item.summary,
            text: item.summary,
            done: item.status === 'completed',
          })),
        })),
      };
    },

    async command(id: unknown, action: unknown, params: unknown) {
      const device = devices.get(String(id));
      if (!device) throw new CommandError(404, 'Dispositivo sconosciuto');
      trace(device.id, 'request', { action, params });
      let job: Job | null;
      try {
        job = commandJob(device, String(action), params, () => all('speaker'));
      } catch (error) {
        throw new CommandError(400, (error as Error).message);
      }
      // Da subito, non a comando finito: nel frattempo l'automatismo non deve intervenire.
      if (Object.hasOwn(MANUAL_BY_ACTION, String(action))) {
        store.setManual(device.id, MANUAL_BY_ACTION[String(action)]);
      }
      if (Object.hasOwn(MANUAL_BY_ACTION, String(action)) || action === 'turn_off') {
        applied.delete(device.id);
      }
      const scene = action === 'apply_scene' ? (params as { scene: string }).scene : null;
      if (scene) scenes.set(device.id, scene);
      else if (action === 'set_auto' || action === 'set_tone') scenes.delete(device.id);
      const started = Date.now();
      const last: LastCommand = { action: String(action), params, startedAt: started };
      commands.set(device.id, last);
      let refused = false;
      const finish = (arrived: Confirmed): Confirmed => {
        const now = devices.get(device.id) ?? device;
        const asked = (params ?? {}) as Record<string, unknown>;
        let reason = refused ? REFUSED : undefined;
        if (!reason && now.kind === 'music') {
          if (arrived === false) reason = musicFailure(now, String(action), asked);
          else if (action === 'play') reason = wrongPlaylist(now, asked);
        }
        const confirmed = reason ? false : arrived;
        last.end = { confirmed, at: Date.now(), values: now.state.values, reason };
        return confirmed;
      };
      // `set_auto` cambia solo il bridge: non c'è nulla da aspettare.
      if (!job) {
        finish(true);
        return { confirmed: true, pending: false, ms: 0, values: device.state.values };
      }

      job.onRefused = () => (refused = true);
      const outcome = sender.send(job).then(arrived => {
        const confirmed = finish(arrived);
        if (confirmed === false && scene && scenes.get(device.id) === scene) {
          scenes.delete(device.id);
        }
        const reason = last.end?.reason;
        return { confirmed, pending: false, ...(reason && { reason }) };
      });
      // Chi conferma dopo minuti non fa aspettare la pagina, e nemmeno chi non riporta il proprio
      // stato (gli Echo): se Amazon rifiuta si sa dopo 10 s. L'esito la pagina lo legge poi.
      const wait = job.slowMs || job.same ? Math.min(SLOW_REPLY_MS, replyMs) : replyMs;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<{ confirmed: false; pending: boolean }>(resolve => {
        timer = setTimeout(() => resolve({ confirmed: false, pending: true }), wait);
      });
      const result = await Promise.race([outcome, late]);
      clearTimeout(timer);
      const { values } = (devices.get(device.id) ?? device).state;
      return { ...result, ms: Date.now() - started, values };
    },

    /** Accenderla vuol dire affidarle tutte le luci, anche quelle regolate a mano prima. */
    setSmart(on: boolean) {
      store.setFlag('smart', on);
      if (!on) return;
      store.clearManual();
      applied.clear();
      scenes.clear();
    },

    ambient(hour = new Date().getHours()) {
      const sunset = store.flag('sunset');
      return {
        enabled: store.flag('smart'),
        sunset,
        current: { slot: slotNow(hour, sun, sunset), weather: weatherGroup(weather) },
        slots: SLOTS,
        presets: store.presets(),
      };
    },

    /** Avvia le regolazioni dovute senza attenderle: ogni lampada ha i suoi tempi. */
    smartLight(hour = new Date().getHours()) {
      const jobs = smartLightJobs(
        {
          enabled: store.flag('smart'),
          weather,
          slot: slotNow(hour, sun, store.flag('sunset')),
          presets: store.presets(),
          lamps: all('light').filter(device => !sender.busy(device.id)),
          manual: store.manual(),
        },
        applied
      );
      return jobs.map(job => {
        trace(job.device, 'smart_light', { weather, hour });
        return sender.send(job);
      });
    },

    /** `hourly`: usura e diagnostica, che cambiano lentamente. */
    sample(hourly = false) {
      if (hourly) bluetoothDrops = drops(Date.now() - 24 * 3_600_000);
      for (const device of devices.values()) {
        if (!device.state.online) continue;
        for (const [metric, value] of measures(device.state.values, device.features, hourly)) {
          store.addReading(device.id, metric, value);
        }
      }
    },
  };
}

export type Bridge = ReturnType<typeof createBridge>;
