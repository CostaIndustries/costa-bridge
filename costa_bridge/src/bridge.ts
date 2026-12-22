// Il servizio: tiene l'ultima lettura di Home Assistant, esegue i comandi, campiona lo storico.
import { slotAt, SLOTS, weatherGroup } from './ambient.ts';
import { confirmation, serviceCall, type ServiceCall } from './commands.ts';
import { buildDevices, type BridgeDevice, type HaEntity, type HaState } from './devices.ts';
import { smartLightCalls } from './smart-light.ts';
import type { Store } from './store.ts';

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

const CONFIRM_MS = 6000;
const POLL_MS = 500;

export function createBridge(ha: HomeAssistant, store: Store, confirmMs = CONFIRM_MS) {
  let devices = new Map<string, BridgeDevice>();
  let weather: string | null = null;
  let readAt: string | null = null;
  const applied = new Map<string, string>();
  const scenes = new Map<string, string>();

  async function refresh() {
    const [entities, states] = await Promise.all([ha.entities(), ha.states()]);
    weather = states.find(state => state.entity_id.startsWith('weather.'))?.state ?? null;
    devices = new Map(buildDevices(entities, states).map(device => [device.id, device]));
    readAt = new Date().toISOString();
  }

  /**
   * Rilegge finché lo stato riflette il comando. `confirmed` è `null` se non si può sapere:
   * stato solo presunto da Home Assistant, o azione che il dispositivo non riporta.
   */
  async function confirm(id: string, action: string, params: unknown) {
    const reached = confirmation(action, params);
    const started = Date.now();
    for (;;) {
      await refresh();
      const device = devices.get(id);
      const values = device?.state.values ?? {};
      const unknown = !reached || !device || device.assumed;
      const confirmed = unknown ? null : device.state.online && reached(values);
      if (confirmed !== false || Date.now() - started >= confirmMs) {
        return { confirmed, ms: Date.now() - started, values };
      }
      await new Promise(resolve => setTimeout(resolve, POLL_MS));
    }
  }

  return {
    refresh,

    snapshot() {
      const manual = store.manual();
      return {
        weather,
        devices: [...devices.values()].map(({ entities: _, assumed: _a, state, ...device }) => {
          const scene = scenes.get(device.id);
          return {
            ...device,
            manual: manual.has(device.id),
            state: {
              ...state,
              values: scene ? { ...state.values, scene } : state.values,
              read_at: readAt!,
            },
          };
        }),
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
      let call: ServiceCall | null;
      try {
        call = serviceCall(device, String(action), params);
      } catch (error) {
        throw new CommandError(400, (error as Error).message);
      }
      const started = Date.now();
      if (call) {
        try {
          await ha.call(call);
        } catch (error) {
          // Il dispositivo non ha risposto: la sua scheda lo deve dire, non è un guasto della casa.
          console.error('HOME_BRIDGE_DEGRADED step=command', (error as Error).message);
          const { values } = device.state;
          return { confirmed: false, ms: Date.now() - started, values };
        }
      }
      if (Object.hasOwn(MANUAL_BY_ACTION, String(action))) {
        store.setManual(device.id, MANUAL_BY_ACTION[String(action)]);
        applied.delete(device.id);
      }
      if (action === 'apply_scene') {
        scenes.set(device.id, (params as { scene: string }).scene);
      } else if (action === 'set_auto' || action === 'set_tone') scenes.delete(device.id);
      // `set_auto` cambia solo il bridge: non c'è nulla da aspettare.
      return call
        ? confirm(device.id, String(action), params)
        : { confirmed: true, ms: 0, values: device.state.values };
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

    async smartLight(hour = new Date().getHours()) {
      const calls = smartLightCalls(
        {
          enabled: store.smart(),
          weather,
          hour,
          presets: store.presets(),
          lamps: [...devices.values()].filter(device => device.kind === 'light'),
          manual: store.manual(),
        },
        applied
      );
      for (const call of calls) await ha.call(call);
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
