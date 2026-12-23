// Da entità di Home Assistant ai dispositivi della pagina Casa.
import type { Point } from './commands.ts';
import type { DeviceKind, Feature, Values } from './contract.ts';
import { buildFeatures } from './features.ts';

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
  /** Integrazione da cui arriva, e la sua configurazione in Home Assistant. */
  domain?: string | null;
  entry?: string | null;
  /** Non è un apparecchio ma un servizio (account, sistema, meteo). */
  service?: boolean;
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
  /**
   * Quando Home Assistant ha letto davvero lo stato. Spotify lo rilegge al più ogni 10 s e intanto
   * ripete quello di prima: senza l'orario, due letture uguali sembrerebbero una conferma.
   */
  readAt?: number;
  /** Spotify: brano e secondi trascorsi, per verificare i comandi. */
  playback?: { track: string | null; position: number | null };
  /** Robot: tre punti noti sia sull'immagine della mappa sia nella casa. */
  calibration?: { vacuum: Point; map: Point }[];
  /** Entità da usare nei comandi. */
  entities: {
    main: string;
    notify?: string;
    speak?: string;
    dnd?: string;
    map?: string;
    remote?: string;
    lists?: string[];
  };
  /** Tutto il resto: letture e comandi senza un controllo dedicato. */
  features: Feature[];
  /** Entità che il bridge non sa mostrare. */
  unhandled: string[];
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
const MEDIA_FEATURES = { previous: 16, play: 16384, pause: 1, stop: 4096, next: 32 };
const CAN_TURN_ON = 128;
// Non è una concentrazione, quindi Home Assistant non gli dà una categoria.
const VOC_INDEX = /_(voc_index|indice_dei_composti_organici_volatili)$/;
// Ciò che non è un apparecchio si riunisce per argomento.
const SERVICES: Record<string, { id: string; name: string; kind: DeviceKind }> = {
  alexa_devices: { id: 'assistant', name: 'Alexa', kind: 'assistant' },
  met: { id: 'weather', name: 'Meteo e sole', kind: 'weather' },
  sun: { id: 'weather', name: 'Meteo e sole', kind: 'weather' },
  hassio: { id: 'system', name: 'Raspberry e Home Assistant', kind: 'system' },
  backup: { id: 'system', name: 'Raspberry e Home Assistant', kind: 'system' },
  rpi_power: { id: 'system', name: 'Raspberry e Home Assistant', kind: 'system' },
  raspberry_pi: { id: 'system', name: 'Raspberry e Home Assistant', kind: 'system' },
};
const ALWAYS_SERVICE = ['rpi_power', 'raspberry_pi'];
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
  if (player && entity.domain === 'spotify') return { kind: 'music', main: player };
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

function mainValues(kind: DeviceKind, { state, attributes }: HaState): Values {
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
      temperature: attributes.current_temperature ?? null,
      setpoint: attributes.temperature ?? null,
      humidity: attributes.current_humidity ?? null,
      min: attributes.min_temp ?? null,
      max: attributes.max_temp ?? null,
      step: attributes.target_temp_step ?? null,
      preset: attributes.preset_mode ?? null,
      presets: attributes.preset_modes?.join('|') ?? null,
      heating: attributes.hvac_action ? attributes.hvac_action === 'heating' : null,
    };
  }
  if (kind === 'tv' || kind === 'speaker' || kind === 'console' || kind === 'music') {
    return {
      on: !['off', 'standby', ...UNAVAILABLE].includes(state),
      volume: attributes.volume_level == null ? null : Math.round(attributes.volume_level * 100),
      source: attributes.source ?? null,
      sources: attributes.source_list?.join('|') ?? null,
      muted: attributes.is_volume_muted ?? null,
      player: ['playing', 'paused'].includes(state) ? state : null,
      title: attributes.media_title ?? null,
      artist: attributes.media_artist ?? null,
      // Assente per quelle create da Spotify: Home Assistant non ne legge il nome.
      ...(kind === 'music' && { playlist: attributes.media_playlist ?? null }),
    };
  }
  // Di un apparecchio senza controllo dedicato parlano le sue funzioni.
  if (kind === 'generic' || kind === 'air') return {};
  return { status: state };
}

/**
 * A quale dispositivo della pagina appartiene ogni entità. I servizi si riuniscono per argomento;
 * caldaia e programma settimanale seguono l'unico termostato della loro integrazione.
 */
function groupOf(entities: HaEntity[]): (entity: HaEntity) => string {
  const thermostats = new Map<string, Set<string>>();
  for (const { entity_id, entry, device } of entities) {
    if (entry && domain(entity_id) === 'climate') {
      thermostats.set(entry, (thermostats.get(entry) ?? new Set()).add(device));
    }
  }
  return entity => {
    if (entity.domain === 'spotify') return 'music';
    const service = SERVICES[entity.domain ?? ''];
    if (service && (entity.service || ALWAYS_SERVICE.includes(entity.domain!))) return service.id;
    const owners = thermostats.get(entity.entry ?? '');
    return owners?.size === 1 ? [...owners][0] : entity.device;
  };
}

function serviceDevice(id: string, own: HaState[], names: Map<string, string>): BridgeDevice {
  const { name, kind } = Object.values(SERVICES).find(service => service.id === id)!;
  const lists = own.filter(state => domain(state.entity_id) === 'todo');
  const built = own.map(state =>
    buildFeatures(
      [state],
      names.get(state.entity_id) ?? '',
      new Set(lists.map(list => list.entity_id)),
      new Map()
    )
  );
  const features = built.flatMap(item => item.features);
  return {
    id,
    name,
    room: 'Altro',
    kind,
    info: {},
    state: { values: {}, online: own.some(({ state }) => state !== 'unavailable') },
    assumed: false,
    entities: { main: own[0].entity_id, lists: lists.map(list => list.entity_id) },
    // Del sistema interessa solo se sta bene.
    features:
      kind === 'system' ? features.map(f => ({ ...f, group: 'health' as const })) : features,
    unhandled: built.flatMap(item => item.unhandled),
  };
}

export function buildDevices(entities: HaEntity[], states: HaState[]): BridgeDevice[] {
  const byId = new Map(states.map(state => [state.entity_id, state]));
  const group = groupOf(entities);
  const groups = new Map<string, HaEntity[]>();
  for (const entity of entities) {
    if (!byId.has(entity.entity_id)) continue;
    const id = group(entity);
    groups.set(id, [...(groups.get(id) ?? []), entity]);
  }

  // Meteo, Alexa e sistema dopo i dispositivi veri; il tempo che fa prima degli orari del sole.
  const isService = (id: string) => Object.values(SERVICES).some(service => service.id === id);
  const isWeather = (entity: HaEntity) => entity.entity_id.startsWith('weather.');
  const ordered = [...groups].sort(([a], [b]) => Number(isService(a)) - Number(isService(b)));

  return ordered.flatMap(([id, unsorted]) => {
    const members = [...unsorted].sort((a, b) => Number(isWeather(b)) - Number(isWeather(a)));
    const own = members.map(entity => byId.get(entity.entity_id)!);
    if (isService(id)) {
      const names = new Map(members.map(entity => [entity.entity_id, entity.name ?? '']));
      return [serviceDevice(id, own, names)];
    }

    const values: Values = {};
    const used = new Set<string>();
    for (const { entity_id, state, attributes } of own) {
      const key = VOC_INDEX.test(entity_id) ? 'voc' : SENSOR_KEYS[attributes.device_class];
      if (!key) continue;
      used.add(entity_id);
      if (state !== '' && Number.isFinite(Number(state))) values[key] = Number(state);
    }
    // Il dispositivo che dà il nome: con caldaia e programma è il termostato.
    const owner = members.find(entity => entity.device === id) ?? members[0];
    const found = kindAndMain(owner, own, values);
    if (!found) return [];

    const { kind, main } = found;
    if (kind !== 'generic' && kind !== 'air') used.add(main.entity_id);
    for (const [key, value] of Object.entries(mainValues(kind, main))) {
      if (value !== null) values[key] = value;
    }
    const find = (pattern: RegExp) => {
      const state = own.find(state => pattern.test(state.entity_id));
      if (state) used.add(state.entity_id);
      return state;
    };
    // Home Assistant compone gli identificativi nella lingua del sistema: inglese o italiano.
    const speak = find(/^notify\..*_(speak|parla)$/);
    const notify = find(/^notify\..*_(announce|annuncio)$/) ?? speak;
    const dnd =
      kind === 'speaker' ? find(/^switch\..*(do_not_disturb|non_disturbare)$/) : undefined;
    const remote = find(/^remote\./);
    if (dnd) values.dnd = dnd.state === 'on';
    if (speak) values.speak = true;
    if (remote) values.remote = true;
    // Solo i comandi multimediali che il dispositivo dichiara di avere.
    const bits = Number(main.attributes.supported_features ?? 0);
    const media = Object.entries(MEDIA_FEATURES).filter(([, bit]) => bits & bit);
    if (['speaker', 'tv', 'music'].includes(kind) && media.length) {
      values.media = media.map(([name]) => name).join('|');
    }
    if (kind === 'tv') values.can_turn_on = (bits & CAN_TURN_ON) > 0;

    // Robot: stanze della mappa in uso (`id:nome`, separate da `|`) e immagine della mappa.
    const map = kind === 'vacuum' ? find(/^camera\..*_map$/) : undefined;
    if (map) values.map = true;
    const rooms: { id: number; name: string }[] =
      (kind === 'vacuum' && main.attributes.rooms?.[main.attributes.selected_map]) || [];
    if (rooms.length) {
      values.rooms = rooms.map(r => `${r.id}:${r.name.replace(/[|:]/g, ' ')}`).join('|');
    }

    const { name, area, model, manufacturer, firmware } = owner;
    const info = { Produttore: manufacturer, Modello: model, Firmware: firmware };
    const names = new Map(members.map(entity => [entity.entity_id, entity.name ?? '']));
    const roomNames = new Map(rooms.map(room => [String(room.id), room.name]));
    const built = own.map(state =>
      buildFeatures([state], names.get(state.entity_id)!, used, roomNames)
    );
    return [
      {
        id,
        // Netatmo dà al termostato il nome della stanza.
        name:
          kind === 'thermostat' && name === area ? `Termostato ${name}` : (name ?? main.entity_id),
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
        readAt:
          kind === 'music' ? Date.parse(main.attributes.media_position_updated_at) : undefined,
        playback:
          kind === 'music'
            ? {
                track: main.attributes.media_content_id ?? null,
                position: main.attributes.media_position ?? null,
              }
            : undefined,
        calibration: map?.attributes.calibration_points,
        entities: {
          main: main.entity_id,
          notify: notify?.entity_id,
          speak: speak?.entity_id,
          dnd: dnd?.entity_id,
          map: map?.entity_id,
          remote: remote?.entity_id,
        },
        features: built.flatMap(item => item.features),
        unhandled: built.flatMap(item => item.unhandled),
      },
    ];
  });
}
