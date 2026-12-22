// Il servizio: tiene l'ultima lettura di Home Assistant, esegue i comandi, campiona lo storico.
import { slotAt, SLOTS, weatherGroup } from './ambient.ts';
import { serviceCall, type ServiceCall } from './commands.ts';
import { buildDevices, type BridgeDevice, type HaEntity, type HaState } from './devices.ts';
import { smartLightCalls } from './smart-light.ts';
import type { Store } from './store.ts';

export interface HomeAssistant {
  states(): Promise<HaState[]>;
  entities(): Promise<HaEntity[]>;
  call(call: ServiceCall): Promise<void>;
}

// Azioni che sospendono o riattivano la Tonalità intelligente sulla lampada.
const MANUAL_BY_ACTION: Record<string, boolean> = {
  set_brightness: true,
  apply_scene: true,
  set_auto: false,
};

export class CommandError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createBridge(ha: HomeAssistant, store: Store) {
  let devices = new Map<string, BridgeDevice>();
  let weather: string | null = null;
  let readAt: string | null = null;
  const applied = new Map<string, string>();
  const scenes = new Map<string, string>();

  return {
    async refresh() {
      const [entities, states] = await Promise.all([ha.entities(), ha.states()]);
      weather = states.find(state => state.entity_id.startsWith('weather.'))?.state ?? null;
      devices = new Map(buildDevices(entities, states).map(device => [device.id, device]));
      readAt = new Date().toISOString();
    },

    snapshot() {
      const manual = store.manual();
      return {
        weather,
        devices: [...devices.values()].map(({ entities: _, state, ...device }) => {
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

    async command(id: unknown, action: unknown, params: unknown) {
      const device = devices.get(String(id));
      if (!device) throw new CommandError(404, 'Dispositivo sconosciuto');
      let call: ServiceCall | null;
      try {
        call = serviceCall(device, String(action), params);
      } catch (error) {
        throw new CommandError(400, (error as Error).message);
      }
      if (call) await ha.call(call);
      if (Object.hasOwn(MANUAL_BY_ACTION, String(action))) {
        store.setManual(device.id, MANUAL_BY_ACTION[String(action)]);
        applied.delete(device.id);
      }
      if (action === 'apply_scene') {
        scenes.set(device.id, (params as { scene: string }).scene);
      } else if (action === 'set_auto') scenes.delete(device.id);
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
