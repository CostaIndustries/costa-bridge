// Catalogo chiuso dei comandi: un'azione o un valore fuori catalogo non arriva a un dispositivo.
import type { DeviceKind } from './contract.ts';

type Params = Record<string, string | number | boolean>;
type Check = (params: Record<string, unknown>) => Params | null;

const none: Check = () => ({});
const range =
  (min: number, max: number): Check =>
  ({ value }) =>
    typeof value === 'number' && value >= min && value <= max ? { value } : null;
const oneOf =
  (key: string, allowed: readonly string[]): Check =>
  params => {
    const value = params[key];
    return typeof value === 'string' && allowed.includes(value) ? { [key]: value } : null;
  };
const text =
  (key: string, max: number): Check =>
  params => {
    const value = typeof params[key] === 'string' ? (params[key] as string).trim() : '';
    return value && value.length <= max ? { [key]: value } : null;
  };
const flag: Check = ({ on }) => (typeof on === 'boolean' ? { on } : null);

const both = (...parts: (Params | null)[]): Params | null =>
  parts.every(part => part !== null) ? Object.assign({}, ...parts) : null;
/** Aggiunge una durata facoltativa, da 5 minuti a 12 ore. */
const timed =
  (check: Check): Check =>
  params => {
    const clean = check(params);
    const { minutes } = params;
    if (minutes === undefined) return clean;
    const valid = Number.isInteger(minutes) && Number(minutes) >= 5 && Number(minutes) <= 720;
    return clean && valid ? { ...clean, minutes: Number(minutes) } : null;
  };
const point =
  (...keys: string[]): Check =>
  params =>
    keys.every(key => Number.isFinite(params[key]) && Math.abs(Number(params[key])) < 10_000)
      ? Object.fromEntries(keys.map(key => [key, Number(params[key])]))
      : null;
/** Che cosa suonare e dove. Il titolo serve quando la richiesta passa da Alexa. */
const play: Check = params => {
  const { uri, title } = params;
  const valid =
    uri === undefined ||
    (typeof uri === 'string' &&
      /^spotify:(playlist|album|artist|track):[A-Za-z0-9]{22}$/.test(uri));
  return both(
    text('target', 60)(params),
    valid ? (uri ? { uri: uri as string } : {}) : null,
    title === undefined ? {} : text('title', 120)(params)
  );
};
const media = oneOf('command', ['play', 'pause', 'stop', 'next', 'previous']);

// Sottoinsieme dei suoni e delle domande che l'integrazione Alexa accetta.
const SOUNDS = [
  'amzn_sfx_doorbell_chime_01',
  'bell_02',
  'amzn_sfx_trumpet_bugle_04',
  'amzn_sfx_crowd_applause_01',
  'amzn_sfx_rooster_crow_01',
  'amzn_sfx_cat_meow_1x_01',
  'amzn_sfx_dog_med_bark_1x_02',
  'air_horn_03',
];
const INFOS = [
  'weather',
  'time',
  'date',
  'calendar_today',
  'calendar_tomorrow',
  'calendar_next',
  'flash_briefing',
  'national_news',
  'traffic',
  'good_morning',
  'goodnight',
  'im_home',
  'cleanup',
  'tell_joke',
  'tell_story',
  'fun_fact',
  'sing_song',
];
const TV_KEYS = [
  'HOME',
  'RETURN',
  'UP',
  'DOWN',
  'LEFT',
  'RIGHT',
  'ENTER',
  'MENU',
  'INFO',
  'GUIDE',
  'CHUP',
  'CHDOWN',
];

const power = { turn_on: none, turn_off: none };

export const COMMANDS: Record<DeviceKind, Record<string, Check>> = {
  light: {
    ...power,
    set_brightness: range(1, 100),
    set_tone: range(1800, 6500),
    // Il sito risolve lo scenario in colore e intensità; il nome serve solo a mostrarlo.
    apply_scene: ({ scene, color, brightness }) =>
      typeof scene === 'string' &&
      /^[a-z]{1,20}$/.test(scene) &&
      typeof color === 'string' &&
      /^#[0-9a-f]{6}$/i.test(color) &&
      typeof brightness === 'number' &&
      brightness >= 1 &&
      brightness <= 100
        ? { scene, color, brightness }
        : null,
    set_auto: none,
  },
  // Limiti e preset veri li controlla il comando, sul dispositivo.
  thermostat: { set_setpoint: timed(range(5, 35)), set_preset: timed(text('preset', 30)) },
  air: {},
  speaker: {
    announce: text('message', 200),
    speak: text('message', 200),
    ask: text('message', 200),
    sound: oneOf('sound', SOUNDS),
    info: oneOf('info', INFOS),
    set_volume: range(0, 100),
    mute: flag,
    media,
    do_not_disturb: flag,
  },
  tv: {
    ...power,
    set_volume: range(0, 100),
    volume_step: oneOf('direction', ['up', 'down']),
    mute: flag,
    media,
    set_source: text('source', 60),
    key: oneOf('key', TV_KEYS),
  },
  console: power,
  vacuum: {
    start: none,
    pause: none,
    stop: none,
    return_to_base: none,
    locate: none,
    // Punti dell'immagine della mappa, in pixel.
    clean_spot: point('x', 'y'),
    clean_zone: point('x0', 'y0', 'x1', 'y1'),
    // Identificativi delle stanze sulla mappa del robot, separati da virgola.
    clean_rooms: ({ rooms }) =>
      typeof rooms === 'string' && /^\d{1,3}(,\d{1,3}){0,15}$/.test(rooms) ? { rooms } : null,
  },
  music: {
    play,
    media: oneOf('command', ['play', 'pause', 'next', 'previous']),
    set_volume: range(0, 100),
  },
  generic: {},
  assistant: {
    list_add: params => both(text('list', 120)(params), text('item', 200)(params)),
    list_done: params => both(text('list', 120)(params), text('item', 200)(params), flag(params)),
    list_remove: params => both(text('list', 120)(params), text('item', 200)(params)),
  },
  weather: {},
  system: {},
};

/** Vale per ogni tipo: la funzione e il valore li controlla il comando, sul dispositivo. */
const setFeature: Check = ({ feature, value }) =>
  typeof feature === 'string' && ['string', 'number', 'boolean'].includes(typeof value)
    ? { feature, value: value as string | number | boolean }
    : null;

/** Parametri ripuliti, oppure null se l'azione non esiste per il tipo o i valori non vanno. */
export function parseCommand(kind: DeviceKind, action: unknown, params: unknown): Params | null {
  const input = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
  if (action === 'set_feature') return setFeature(input);
  if (typeof action !== 'string' || !Object.hasOwn(COMMANDS[kind] ?? {}, action)) return null;
  return COMMANDS[kind][action](input);
}
