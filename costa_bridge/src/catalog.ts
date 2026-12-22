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
  thermostat: { set_setpoint: range(7, 28), set_mode: oneOf('mode', ['auto', 'heat', 'off']) },
  air: {},
  speaker: {
    announce: text('message', 200),
    set_volume: range(0, 100),
    media: oneOf('command', ['play', 'pause', 'next']),
    do_not_disturb: flag,
  },
  tv: { ...power, set_volume: range(0, 100), set_source: text('source', 60) },
  console: power,
  vacuum: {
    start: none,
    pause: none,
    return_to_base: none,
    // Identificativi delle stanze sulla mappa del robot, separati da virgola.
    clean_rooms: ({ rooms }) =>
      typeof rooms === 'string' && /^\d{1,3}(,\d{1,3}){0,15}$/.test(rooms) ? { rooms } : null,
  },
  generic: {},
};

/** Parametri ripuliti, oppure null se l'azione non esiste per il tipo o i valori non vanno. */
export function parseCommand(kind: DeviceKind, action: unknown, params: unknown): Params | null {
  if (typeof action !== 'string' || !Object.hasOwn(COMMANDS[kind] ?? {}, action)) return null;
  const input = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
  return COMMANDS[kind][action](input);
}
