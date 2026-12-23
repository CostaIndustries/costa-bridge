// Ogni entità di Home Assistant che non ha un controllo dedicato diventa una «funzione»: una
// lettura o un comando con nome, limiti e opzioni letti dal dispositivo. La pagina le disegna tutte
// allo stesso modo e il comando è uno solo (`set_feature`).
import type { Feature, FeatureGroup, Values } from './contract.ts';
import type { HaState } from './devices.ts';

type Kind = Feature['type'];

const TYPES: Record<string, Kind> = {
  sensor: 'reading',
  binary_sensor: 'reading',
  event: 'reading',
  update: 'reading',
  weather: 'reading',
  switch: 'switch',
  select: 'select',
  number: 'number',
  button: 'button',
};

/** Escluse di proposito: ogni riga dice perché. */
const IGNORED = [
  /^tts\./, // voce di Home Assistant: gli Echo parlano già da soli
  /^select\..*_room_\d+_name$/, // rinomina le stanze del robot con soli nomi inglesi
  /^camera\..*_map_\d+$/, // copia salvata della mappa già mostrata
  /^button\..*_start(_fast)?_mapping$/, // rifà la mappa del robot da zero
  /^select\..*_(selected_map|map_rotation)$/, // cambiano la mappa su cui si basano le stanze
];

interface Label {
  match: RegExp;
  label: string;
  group?: FeatureGroup;
  /** Azione da confermare: interrompe un servizio o azzera un conteggio. */
  confirm?: true;
}

const label = (match: RegExp, text: string, group?: FeatureGroup, confirm?: true): Label => ({
  match,
  label: text,
  group,
  confirm,
});

// Solo i nomi che Home Assistant non traduce, o che vanno in un gruppo diverso dal solito.
const LABELS: Label[] = [
  // Lampade Matter
  label(/_wi_fi_rssi(_\d+)?$/, 'Segnale Wi‑Fi', 'health'),
  label(/_reboot_count(_\d+)?$/, 'Riavvii', 'health'),
  // Le lampade dichiarano riavvii che Home Assistant non vede (23/12/2026).
  label(/_uptime(_\d+)?$/, 'Acceso dal (non affidabile)', 'health'),
  label(/_boot_reason(_\d+)?$/, 'Motivo dell’ultimo riavvio', 'health'),
  label(/_identify(_\d+)?$|_identifica(_\d+)?$/, 'Fai lampeggiare'),
  label(/_power_on_behavior(_\d+)?$/, 'Quando torna la corrente'),
  label(/_power_on_level(_\d+)?$/, 'Intensità quando torna la corrente (255: com’era prima)'),
  label(/_power_on_color_temperature(_\d+)?$/, 'Tonalità quando torna la corrente'),
  label(/_on_off_transition_time(_\d+)?$/, 'Durata della sfumatura'),
  label(/_on_transition_time(_\d+)?$/, 'Sfumatura in accensione'),
  label(/_off_transition_time(_\d+)?$/, 'Sfumatura in spegnimento'),
  label(/_on_level(_\d+)?$/, 'Intensità all’accensione (255: com’era prima)'),
  label(/_firmware(_\d+)?$/, 'Firmware', 'health'),
  // Robot
  label(/_reset_main_brush$/, 'Spazzola principale sostituita', 'care', true),
  label(/_reset_side_brush$/, 'Spazzola laterale sostituita', 'care', true),
  label(/_reset_filter$/, 'Filtro sostituito', 'care', true),
  label(/_reset_sensor$/, 'Sensori puliti', 'care', true),
  label(/_reset_mop_pad$/, 'Panno sostituito', 'care', true),
  label(/_reset_detergent$/, 'Detergente rabboccato', 'care', true),
  label(/_clear_warning$/, 'Cancella avviso', 'care'),
  label(/_total_cleaning_time$/, 'Tempo di pulizia totale', 'care'),
  label(/_total_cleaned_area$/, 'Area pulita in totale', 'care'),
  label(/_cleaning_time$/, 'Durata pulizia'),
  label(/_mapping_time$/, 'Durata mappatura'),
  label(/_cleaned_area$/, 'Area pulita'),
  label(/_relocation_status$/, 'Posizione'),
  label(/_task_status$/, 'Lavoro'),
  label(/_charging_status$/, 'Ricarica'),
  label(/_charging_state$/, 'In carica'),
  label(/_backup_manager_state$/, 'Backup adesso'),
  label(/^sensor\..*_state$/, 'Attività'),
  label(/^sensor\..*_status$/, 'Stato interno'),
  label(/_water_tank$/, 'Serbatoio'),
  label(/_error$/, 'Errore'),
  label(/_cleaning_count$/, 'Pulizie totali', 'care'),
  label(/_current_room$/, 'Stanza attuale'),
  label(/_cleaning_history$/, 'Ultima pulizia'),
  label(/_resume_cleaning$/, 'Riprende dopo la ricarica'),
  label(/_carpet_boost$/, 'Più potenza sui tappeti'),
  label(/_obstacle_avoidance$/, 'Evita gli ostacoli'),
  label(/_customized_cleaning$/, 'Impostazioni diverse per stanza'),
  label(/_child_lock$/, 'Blocco bambini'),
  label(/_tight_mopping$/, 'Lavaggio a passate strette'),
  label(/^switch\..*_dnd$/, 'Non disturbare'),
  label(/_multi_floor_map$/, 'Più piani'),
  label(/_carpet_recognition$/, 'Riconosce i tappeti'),
  label(/_carpet_avoidance$/, 'Evita i tappeti'),
  label(/_cleaning_sequence$/, 'Segue l’ordine delle stanze'),
  label(/^number\..*_volume$/, 'Volume della voce'),
  label(/_mop_cleaning_remainder$/, 'Promemoria per lavare il panno'),
  label(/_cleaning_mode$/, 'Tipo di pulizia'),
  label(/_carpet_sensitivity$/, 'Sensibilità ai tappeti'),
  label(/_suction_level$/, 'Aspirazione'),
  label(/_water_volume$/, 'Acqua'),
  // Clima
  label(/_boiler$/, 'Caldaia accesa'),
  label(/_open_window$/, 'Finestra aperta'),
  label(/\.smarther_wifi$/, 'Segnale Wi-Fi', 'health'),
  label(/_setpoint_mode$/, 'Come è regolato'),
  label(/_setpoint_end_time$/, 'Regolazione fino a'),
  label(/_schedule$/, 'Programma'),
  // Alexa
  label(/_default_device$/, 'Echo predefinito'),
  label(/_drop_in$/, 'Drop In'),
  label(/_announcements$/, 'Riceve annunci'),
  label(/_communications$/, 'Chiamate e messaggi'),
  label(/_(connettivita|connectivity)$/, 'Connesso', 'health'),
  label(/_(riavvia|restart)$/, 'Riavvia', 'settings', true),
  // Fermi sullo stesso valore per 24 ore (23/12/2026): si mostrano, ma nessuno ci si basa.
  label(/^binary_sensor\.echo_.*_(movimento|motion)$/, 'Movimento (non affidabile)'),
  label(/^sensor\.echo_.*_(illuminamento|illuminance)$/, 'Luce nella stanza (non affidabile)'),
  label(/_led_indicator$/, 'Luce del sensore'),
  label(/^event\..*_(voce|voice)$/, 'Ultimo comando vocale'),
  // Sistema
  label(/_power_status$/, 'Problemi di alimentazione', 'health'),
  label(/^weather\./, 'Tempo'),
  label(/^sensor\.sun_next_dawn$/, 'Prossima alba civile'),
  label(/^sensor\.sun_next_dusk$/, 'Prossimo crepuscolo'),
  label(/^sensor\.sun_next_rising$/, 'Prossima alba'),
  label(/^sensor\.sun_next_setting$/, 'Prossimo tramonto'),
  label(/^sensor\.sun_next_noon$/, 'Prossimo mezzogiorno solare'),
  label(/^sensor\.sun_next_midnight$/, 'Prossima mezzanotte solare'),
];

const ROOM = /_room_(\d+)_(suction_level|water_volume|cleaning_times|order)$/;
const ROOM_LABELS: Record<string, string> = {
  suction_level: 'aspirazione',
  water_volume: 'acqua',
  cleaning_times: 'passaggi',
  order: 'ordine',
};

/** Attributi che valgono come una lettura a sé. */
const ATTRIBUTES: Record<string, [string, string, FeatureGroup, string?][]> = {
  vacuum: [
    ['main_brush_left', 'Spazzola principale', 'care', '%'],
    ['side_brush_left', 'Spazzola laterale', 'care', '%'],
    ['filter_left', 'Filtro', 'care', '%'],
    ['sensor_dirty_left', 'Sensori', 'care', '%'],
    ['mop_pad_left', 'Panno', 'care', '%'],
    ['main_brush_time_left', 'Spazzola principale: tempo rimasto', 'care', 'h'],
    ['side_brush_time_left', 'Spazzola laterale: tempo rimasto', 'care', 'h'],
    ['filter_time_left', 'Filtro: tempo rimasto', 'care', 'h'],
    ['sensor_dirty_time_left', 'Sensori: tempo rimasto', 'care', 'h'],
    ['mop_pad_time_left', 'Panno: tempo rimasto', 'care', 'h'],
    ['dnd_start', 'Non disturbare dalle', 'data'],
    ['dnd_end', 'Non disturbare fino alle', 'data'],
  ],
  climate: [['stale_since', 'Dati fermi dalle', 'health']],
  weather: [
    ['temperature', 'Temperatura fuori', 'data', '°C'],
    ['humidity', 'Umidità fuori', 'data', '%'],
    ['dew_point', 'Punto di rugiada', 'data', '°C'],
    ['pressure', 'Pressione', 'data', 'hPa'],
    ['wind_speed', 'Vento', 'data', 'km/h'],
    ['cloud_coverage', 'Nuvole', 'data', '%'],
    ['uv_index', 'Indice UV', 'data'],
  ],
  event: [
    ['voice_command', 'Ultima richiesta vocale', 'data'],
    ['voice_reply', 'Ultima risposta di Alexa', 'data'],
  ],
};

const TEXTS: Record<string, string> = {
  on: 'Accesa',
  off: 'Spenta',
  toggle: 'Inverte',
  previous: 'Com’era prima',
  quiet: 'Silenziosa',
  standard: 'Standard',
  strong: 'Forte',
  turbo: 'Turbo',
  low: 'Poca',
  medium: 'Media',
  high: 'Molta',
  mopping: 'Lava',
  sweeping: 'Aspira',
  sweeping_and_mopping: 'Aspira e lava',
  no_error: 'Nessuno',
  no_warning: 'Nessuno',
  installed: 'Inserito',
  not_installed: 'Non inserito',
  located: 'Nota',
  completed: 'Finito',
  charging: 'In carica',
  charging_completed: 'Carica completa',
  not_charging: 'Non in carica',
  return_to_charge: 'Torna a ricaricarsi',
  sleeping: 'A riposo',
  idle: 'Fermo',
  cleaning: 'In pulizia',
  paused: 'In pausa',
  returning: 'Torna alla base',
  above_horizon: 'Sopra l’orizzonte',
  below_horizon: 'Sotto l’orizzonte',
  schedule: 'Programma',
  home: 'Programma',
  manual: 'A mano',
  max: 'Boost',
  away: 'Assente',
  hg: 'Antigelo',
  frost_guard: 'Antigelo',
  boost: 'Boost',
  all: 'Tutti',
  create_backup: 'Backup in corso',
  power_on_reboot: 'Ritorno della corrente',
  brown_out_reset: 'Calo di tensione',
  software_watchdog_reset: 'Blocco del programma',
  hardware_watchdog_reset: 'Blocco del dispositivo',
  software_update_completed: 'Aggiornamento',
  software_reset: 'Riavvio richiesto',
  unspecified: 'Non indicato',
  sunny: 'Sereno',
  'clear-night': 'Notte serena',
  partlycloudy: 'Poco nuvoloso',
  cloudy: 'Nuvoloso',
  fog: 'Nebbia',
  rainy: 'Pioggia',
  pouring: 'Pioggia forte',
  snowy: 'Neve',
  windy: 'Vento',
  lightning: 'Temporale',
  'lightning-rainy': 'Temporale con pioggia',
};
// Stesse parole, altro significato: «off» del Drop In non è una lampada spenta.
const DROP_IN: Record<string, string> = { all: 'Tutti', home: 'Solo casa', off: 'Nessuno' };

/** Parola di Home Assistant in italiano, se la conosciamo. */
export const inItalian = (word: string): string => TEXTS[word] ?? word;

const domain = (id: string) => id.split('.')[0];
const missing = (state: string) => state === 'unavailable' || state === 'unknown';

/** Il nome senza quello del dispositivo davanti: «Echo Dot Sala Movimento» diventa «Movimento». */
function ownName(friendly: string, device: string): string {
  const name = friendly.startsWith(device) ? friendly.slice(device.length).trim() : friendly;
  return name ? name[0].toUpperCase() + name.slice(1) : friendly;
}

function reading(state: HaState): Feature['value'] {
  if (missing(state.state)) return null;
  if (domain(state.entity_id) === 'binary_sensor') return state.state === 'on';
  // «on» di un aggiornamento vuol dire che ce n'è uno.
  if (domain(state.entity_id) === 'update') return state.state === 'on';
  const number = Number(state.state);
  return state.state !== '' && Number.isFinite(number) ? number : state.state;
}

function fromEntity(state: HaState, device: string, rooms: Map<string, string>): Feature | null {
  const { entity_id: id, attributes } = state;
  const type = TYPES[domain(id)];
  // Un comando non disponibile adesso non si offre; una lettura resta, senza valore.
  if (type !== 'reading' && state.state === 'unavailable') return null;
  const room = ROOM.exec(id);
  const known = LABELS.find(({ match }) => match.test(id));
  // Dal valore, non dalla categoria: Home Assistant ne ha più d'una per le date.
  const time = /^\d{4}-\d\d-\d\dT\d\d:/.test(state.state);
  const base = {
    id,
    label: room
      ? `${rooms.get(room[1]) ?? `Stanza ${room[1]}`}: ${ROOM_LABELS[room[2]]}`
      : (known?.label ?? ownName(attributes.friendly_name ?? id, device)),
    group: room ? ('rooms' as const) : (known?.group ?? (type === 'reading' ? 'data' : 'settings')),
    type,
    ...(known?.confirm && { confirm: true as const }),
  };
  if (domain(id) === 'update') {
    const { installed_version: has, latest_version: latest } = attributes;
    const text =
      state.state === 'on' ? `Disponibile ${latest} (ora ${has})` : `Aggiornato (${has})`;
    // Di sistema ce ne sono tanti: ognuno porta il nome di ciò che aggiorna.
    const label = known && !attributes.title ? known.label : (attributes.title ?? device);
    return { ...base, label, value: reading(state), ...(has && { text }) };
  }
  switch (type) {
    case 'switch':
      return { ...base, value: state.state === 'on' };
    case 'select':
      return {
        ...base,
        value: missing(state.state) ? null : state.state,
        options: (attributes.options ?? []).map((value: string) => [
          value,
          (/_drop_in$/.test(id) ? DROP_IN : TEXTS)[value] ?? value,
        ]),
      };
    case 'number':
      return {
        ...base,
        value: missing(state.state) ? null : Number(state.state),
        unit: attributes.unit_of_measurement,
        min: attributes.min,
        max: attributes.max,
        step: attributes.step,
      };
    case 'button':
      return { ...base, value: null };
    default: {
      const value = reading(state);
      return {
        ...base,
        value,
        // «x» del robot vuol dire «volte».
        unit: attributes.unit_of_measurement === 'x' ? undefined : attributes.unit_of_measurement,
        ...(time && { time: true as const }),
        ...(typeof value === 'string' && TEXTS[value] && { text: TEXTS[value] }),
      };
    }
  }
}

function fromAttributes(state: HaState): Feature[] {
  return (ATTRIBUTES[domain(state.entity_id)] ?? []).flatMap(([key, text, group, unit]) => {
    const value = state.attributes[key];
    if (value === undefined || value === null || value === '') return [];
    const time = /^\d{4}-\d\d-\d\dT/.test(String(value));
    const id = `${state.entity_id}#${key}`;
    return [
      {
        id,
        label: text,
        group,
        type: 'reading',
        value,
        unit,
        ...(time && { time: true as const }),
      },
    ];
  });
}

/**
 * Funzioni delle entità non già usate altrove. `unhandled` elenca ciò che il bridge non sa
 * mostrare: nulla si perde in silenzio.
 */
export function buildFeatures(
  own: HaState[],
  device: string,
  used: ReadonlySet<string>,
  rooms: Map<string, string>
): { features: Feature[]; unhandled: string[] } {
  const features: Feature[] = [];
  const unhandled: string[] = [];
  for (const state of own) {
    const id = state.entity_id;
    if (IGNORED.some(pattern => pattern.test(id))) continue;
    features.push(...fromAttributes(state));
    if (used.has(id)) continue;
    if (!TYPES[domain(id)]) {
      unhandled.push(id);
      continue;
    }
    const feature = fromEntity(state, device, rooms);
    if (feature) features.push(feature);
  }
  return { features, unhandled };
}

/** Valore ammesso per una funzione che si comanda, altrimenti `null`. */
export function featureValue(feature: Feature, value: unknown): Feature['value'] {
  switch (feature.type) {
    case 'switch':
      return typeof value === 'boolean' ? value : null;
    case 'select':
      return feature.options!.some(([option]) => option === value) ? (value as string) : null;
    case 'number':
      return typeof value === 'number' && value >= feature.min! && value <= feature.max!
        ? value
        : null;
    case 'button':
      return true;
    default:
      return null;
  }
}

/** Misure da conservare: le più lente (usura, segnale) una volta all'ora bastano. */
export function measures(values: Values, features: Feature[], hourly: boolean): [string, number][] {
  const slow = (feature: Feature) => feature.group === 'care' || feature.group === 'health';
  return [
    ...(hourly ? [] : Object.entries(values)),
    ...features
      .filter(feature => feature.type === 'reading' && slow(feature) === hourly)
      .map(feature => [feature.id, feature.value] as const),
  ].filter((entry): entry is [string, number] => typeof entry[1] === 'number');
}

/** Stati di cui si annota ogni cambiamento. */
export function states(values: Values, features: Feature[]): [string, string][] {
  const kept = ['on', 'status', 'preset', 'heating', 'source', 'title'];
  return [
    ...kept.filter(key => values[key] != null).map(key => [key, values[key]] as const),
    ...features
      .filter(({ type, value }) => type === 'reading' && value !== null)
      .map(({ id, value, text }) => [id, text ?? value] as const),
  ].flatMap(([key, value]): [string, string][] =>
    typeof value === 'number' ? [] : [[key, String(value)]]
  );
}
