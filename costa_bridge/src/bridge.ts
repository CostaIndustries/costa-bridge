// Il servizio: tiene l'ultima lettura di Home Assistant, esegue i comandi, campiona lo storico.
import { isDeepStrictEqual } from 'node:util';
import { slotAt, SLOTS, weatherGroup } from './ambient.ts';
import { commandJob } from './commands.ts';
import { buildDevices, type BridgeDevice, type HaEntity, type HaState } from './devices.ts';
import { createSender, type Job, type ServiceCall, type Timing } from './sender.ts';
import { smartLightJobs } from './smart-light.ts';
import type { Store } from './store.ts';
import type { Trace } from './trace.ts';

export interface HomeAssistant {
  states(): Promise<HaState[]>;
  entities(): Promise<HaEntity[]>;
  call(call: ServiceCall): Promise<void>;
  image(entity: string): Promise<string>;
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

export function createBridge(
  ha: HomeAssistant,
  store: Store,
  {
    replyMs = REPLY_MS,
    trace = () => {},
    ...timing
  }: Partial<Timing> & { replyMs?: number; trace?: Trace } = {}
) {
  let devices = new Map<string, BridgeDevice>();
  let weather: string | null = null;
  let readAt: string | null = null;
  const applied = new Map<string, string>();
  const scenes = new Map<string, string>();

  async function refresh() {
    const [entities, states] = await Promise.all([ha.entities(), ha.states()]);
    weather = states.find(state => state.entity_id.startsWith('weather.'))?.state ?? null;
    const before = devices;
    devices = new Map(buildDevices(entities, states).map(device => [device.id, device]));
    for (const device of devices.values()) {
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
    known: id => devices.get(id),
    read: async id => {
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
        devices: [...devices.values()].map(
          ({ entities: _, assumed: _a, light: _l, state, ...device }) => {
            const scene = scenes.get(device.id);
            return {
              ...device,
              manual: manual.has(device.id),
              delivery: sender.delivery(device.id),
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

    async map(id: string) {
      const entity = devices.get(id)?.entities.map;
      if (!entity) throw new CommandError(404, 'Mappa non disponibile');
      return { image: await ha.image(entity) };
    },

    async command(id: unknown, action: unknown, params: unknown) {
      const device = devices.get(String(id));
      if (!device) throw new CommandError(404, 'Dispositivo sconosciuto');
      trace(device.id, 'request', { action, params });
      let job: Job | null;
      try {
        job = commandJob(device, String(action), params);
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
      // `set_auto` cambia solo il bridge: non c'è nulla da aspettare.
      if (!job) return { confirmed: true, pending: false, ms: 0, values: device.state.values };

      const started = Date.now();
      const outcome = sender.send(job).then(confirmed => {
        if (confirmed === false && scene && scenes.get(device.id) === scene) {
          scenes.delete(device.id);
        }
        return { confirmed, pending: false };
      });
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<{ confirmed: false; pending: boolean }>(resolve => {
        timer = setTimeout(() => resolve({ confirmed: false, pending: true }), replyMs);
      });
      const result = await Promise.race([outcome, late]);
      clearTimeout(timer);
      const { values } = (devices.get(device.id) ?? device).state;
      return { ...result, ms: Date.now() - started, values };
    },

    /** Accenderla vuol dire affidarle tutte le luci, anche quelle regolate a mano prima. */
    setSmart(on: boolean) {
      store.setSmart(on);
      if (!on) return;
      store.clearManual();
      applied.clear();
      scenes.clear();
    },

    ambient(hour = new Date().getHours()) {
      return {
        enabled: store.smart(),
        current: { slot: slotAt(hour), weather: weatherGroup(weather) },
        slots: SLOTS,
        presets: store.presets(),
      };
    },

    /** Avvia le regolazioni dovute senza attenderle: ogni lampada ha i suoi tempi. */
    smartLight(hour = new Date().getHours()) {
      const jobs = smartLightJobs(
        {
          enabled: store.smart(),
          weather,
          hour,
          presets: store.presets(),
          lamps: [...devices.values()].filter(
            device => device.kind === 'light' && !sender.busy(device.id)
          ),
          manual: store.manual(),
        },
        applied
      );
      return jobs.map(job => {
        trace(job.device, 'smart_light', { weather, hour });
        return sender.send(job);
      });
    },

    sample() {
      for (const device of devices.values()) {
        if (!device.state.online) continue;
        for (const [metric, value] of Object.entries(device.state.values)) {
          if (typeof value === 'number') store.addReading(device.id, metric, value);
        }
      }
    },
  };
}

export type Bridge = ReturnType<typeof createBridge>;
