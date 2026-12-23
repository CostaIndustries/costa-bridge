// Da entità di Home Assistant ai dispositivi della pagina Casa.
import type { DeviceKind, Values } from './contract.ts';

export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, any>;
}

export interface HaEntity {
  entity_id: string;
  device: string;
  area: string | null;
  name: string | null;
  model: string | null;
  manufacturer: string | null;
  firmware: string | null;
}

export interface BridgeDevice {
  id: string;
  name: string;
  room: string;
  kind: DeviceKind;
  info: Record<string, string>;
  state: { values: Values; online: boolean };
  /** Stato non letto dal dispositivo ma dedotto dall'ultimo comando. */
  assumed: boolean;
  /** Colore letto da una lampada, per verificare i comandi. */
  light?: {
    mode: string | null;
    modes: string[];
    rgb: number[] | null;
    minKelvin: number;
    maxKelvin: number;
  };
  /** Entità da usare nei comandi. */
  entities: { main: string; notify?: string; dnd?: string; map?: string };
}

const SENSOR_KEYS: Record<string, string> = {
  temperature: 'temperature',
  humidity: 'humidity',
  aqi: 'aqi',
  pm25: 'pm25',
  pm10: 'pm10',
  volatile_organic_compounds: 'voc',
  volatile_organic_compounds_parts: 'voc',
  carbon_monoxide: 'co',
  battery: 'battery',
};
const AIR_KEYS = ['aqi', 'pm25', 'pm10', 'voc', 'co'];
// Bit di `supported_features` di un media_player.
const MEDIA_FEATURES = { play: 16384, pause: 1, next: 32 };
const UNAVAILABLE = ['unavailable', 'unknown'];

const domain = (id: string) => id.split('.')[0];

function kindAndMain(
  entity: HaEntity,
  states: HaState[],
  values: Record<string, unknown>
): { kind: DeviceKind; main: HaState } | null {
  const first = (name: string) => states.find(state => domain(state.entity_id) === name);
  const light = first('light');
  if (light) return { kind: 'light', main: light };
  const climate = first('climate');
  if (climate) return { kind: 'thermostat', main: climate };
  const vacuum = first('vacuum');
  if (vacuum) return { kind: 'vacuum', main: vacuum };
  const maker = `${entity.manufacturer ?? ''} ${entity.model ?? ''}`.toLowerCase();
  const player = first('media_player');
  if (/playstation|ps5/.test(maker)) {
    const main = player ?? first('switch') ?? states[0];
    return { kind: 'console', main };
  }
  if (player) {
    return { kind: maker.includes('amazon') && !values.aqi ? 'speaker' : 'tv', main: player };
  }
  if (AIR_KEYS.some(key => key in values)) return { kind: 'air', main: states[0] };
  const other = first('switch') ?? first('sensor') ?? first('binary_sensor');
  return other ? { kind: 'generic', main: other } : null;
}

function mainValues(kind: DeviceKind, { state, attributes }: HaState) {
  if (kind === 'light') {
    const on = state === 'on';
    return {
      on,
      brightness: on && attributes.brightness ? Math.round(attributes.brightness / 2.55) : null,
      kelvin: on ? (attributes.color_temp_kelvin ?? null) : null,
    };
  }
  if (kind === 'thermostat') {
    return {
      mode: state,
      temperature: attributes.current_temperature ?? null,
      setpoint: attributes.temperature ?? null,
      humidity: attributes.current_humidity ?? null,
    };
  }
  if (kind === 'tv' || kind === 'speaker' || kind === 'console') {
    return {
      on: !['off', 'standby', ...UNAVAILABLE].includes(state),
      volume: attributes.volume_level == null ? null : Math.round(attributes.volume_level * 100),
      source: attributes.source ?? null,
      sources: attributes.source_list?.join('|') ?? null,
    };
  }
  return { status: state };
}

export function buildDevices(entities: HaEntity[], states: HaState[]): BridgeDevice[] {
  const byId = new Map(states.map(state => [state.entity_id, state]));
  const groups = new Map<string, HaEntity[]>();
  for (const entity of entities) {
    if (byId.has(entity.entity_id)) {
      groups.set(entity.device, [...(groups.get(entity.device) ?? []), entity]);
    }
  }

  return [...groups].flatMap(([id, group]) => {
    const own = group.map(entity => byId.get(entity.entity_id)!);
    const values: Values = {};
    for (const { state, attributes } of own) {
      const key = SENSOR_KEYS[attributes.device_class];
      const number = Number(state);
      if (key && state !== '' && Number.isFinite(number)) values[key] = number;
    }
    const found = kindAndMain(group[0], own, values);
    if (!found) return [];

    const { kind, main } = found;
    for (const [key, value] of Object.entries(mainValues(kind, main))) {
      if (value !== null) values[key] = value;
    }
    // Home Assistant compone gli identificativi nella lingua del sistema: inglese o italiano.
    const find = (pattern: RegExp) => own.find(state => pattern.test(state.entity_id));
    const notify = find(/^notify\..*_(announce|annuncio)$/) ?? find(/^notify\..*_(speak|parla)$/);
    const dnd = find(/^switch\..*(do_not_disturb|non_disturbare)$/);
    if (dnd) values.dnd = dnd.state === 'on';
    // Solo i comandi multimediali che il dispositivo dichiara di avere.
    const features = Number(main.attributes.supported_features ?? 0);
    const media = Object.entries(MEDIA_FEATURES).filter(([, bit]) => features & bit);
    if (kind === 'speaker' && media.length) values.media = media.map(([name]) => name).join('|');

    // Robot: stanze della mappa in uso (`id:nome`, separate da `|`) e immagine della mappa.
    const map = kind === 'vacuum' ? find(/^camera\..*_map$/) : undefined;
    if (map) values.map = true;
    if (kind === 'vacuum') {
      const rooms: { id: number; name: string }[] =
        main.attributes.rooms?.[main.attributes.selected_map] ?? [];
      if (rooms.length)
        values.rooms = rooms.map(r => `${r.id}:${r.name.replace(/[|:]/g, ' ')}`).join('|');
    }

    const { name, area, model, manufacturer, firmware } = group[0];
    const info = { Produttore: manufacturer, Modello: model, Firmware: firmware };
    return [
      {
        id,
        name: name ?? main.entity_id,
        room: area ?? 'Altro',
        kind,
        info: Object.fromEntries(
          Object.entries(info).filter((entry): entry is [string, string] => !!entry[1])
        ),
        state: { values, online: !UNAVAILABLE.includes(main.state) },
        assumed: main.attributes.assumed_state === true,
        light:
          kind === 'light'
            ? {
                mode: main.attributes.color_mode ?? null,
                modes: main.attributes.supported_color_modes ?? [],
                rgb: main.attributes.rgb_color ?? null,
                minKelvin: main.attributes.min_color_temp_kelvin ?? 0,
                maxKelvin: main.attributes.max_color_temp_kelvin ?? Infinity,
              }
            : undefined,
        entities: {
          main: main.entity_id,
          notify: notify?.entity_id,
          dnd: dnd?.entity_id,
          map: map?.entity_id,
        },
      },
    ];
  });
}
