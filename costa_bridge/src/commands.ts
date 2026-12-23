// Da comando del catalogo a lavoro per il modulo d'invio (`sender.ts`).
import { parseCommand } from './catalog.ts';
import type { Values } from './contract.ts';
import type { BridgeDevice } from './devices.ts';
import { featureValue } from './features.ts';
import { lampJob, toneColor, type LampTarget } from './lamp.ts';
import type { Job, ServiceCall } from './sender.ts';

const MEDIA = {
  play: 'media_play',
  pause: 'media_pause',
  stop: 'media_stop',
  next: 'media_next_track',
  previous: 'media_previous_track',
} as const;

const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));

/**
 * Come riconoscere nello stato letto che il comando è arrivato; `null` se il dispositivo non lo
 * riporta (annunci, comandi multimediali, aspirapolvere).
 */
function confirmation(action: string, params: unknown): ((v: Values) => boolean) | null {
  const p = (params ?? {}) as Record<string, unknown>;
  const near = (value: unknown, target: unknown, slack: number) =>
    typeof value === 'number' && Math.abs(value - Number(target)) <= slack;
  switch (action) {
    case 'turn_on':
      return v => v.on === true;
    case 'turn_off':
      return v => v.on === false;
    case 'set_setpoint':
      return v => v.setpoint === Number(p.value);
    case 'set_preset':
      // Il boost a tempo è una temperatura al massimo per quei minuti.
      return v =>
        p.preset === 'boost' && p.minutes ? v.setpoint === v.max : v.preset === p.preset;
    case 'mute':
      return v => v.muted === p.on;
    case 'set_volume':
      return v => near(v.volume, p.value, 2);
    case 'do_not_disturb':
      return v => v.dnd === p.on;
    case 'start':
    case 'clean_rooms':
    case 'clean_spot':
    case 'clean_zone':
      return v => v.status === 'cleaning';
    case 'stop':
      return v => v.status !== 'cleaning';
    case 'pause':
      return v => v.status === 'paused';
    case 'return_to_base':
      return v => v.status === 'returning' || v.status === 'docked';
    default:
      return null;
  }
}

/** Netatmo aggiorna Home Assistant ogni pochi minuti (letto nel codice e misurato). */
const THERMOSTAT_MS = 10 * 60_000;

// Ripeterli porta allo stesso stato. Gli altri (annuncio, brano successivo, pulizia) no.
const REPEATABLE = [
  'turn_on',
  'turn_off',
  'set_setpoint',
  'set_preset',
  'set_volume',
  'mute',
  'do_not_disturb',
];

function lampTarget(action: string, clean: Record<string, unknown>): LampTarget {
  switch (action) {
    case 'turn_off':
      return { on: false };
    case 'set_brightness':
      return { on: true, brightness: Number(clean.value) };
    case 'set_tone':
      return { on: true, color: toneColor(Number(clean.value)) };
    case 'apply_scene':
      return {
        on: true,
        color: { rgb_color: rgb(String(clean.color)) },
        brightness: Number(clean.brightness),
      };
    default:
      return { on: true };
  }
}

/**
 * Lavoro da inviare, `null` se non serve toccare il dispositivo (`set_auto`). Un comando fuori
 * catalogo, o che il dispositivo non sa eseguire, è un errore: non arriva a Home Assistant.
 */
export function commandJob(device: BridgeDevice, action: string, params: unknown): Job | null {
  const clean = parseCommand(device.kind, action, params);
  if (!clean) throw new Error('comando non ammesso');
  if (action === 'set_auto') return null;
  if (device.kind === 'light') return lampJob(device, lampTarget(action, clean));
  if (action === 'set_feature') return featureJob(device, String(clean.feature), clean.value);
  const reached = confirmation(action, clean);
  // Ripetere il boost lo spegne: Netatmo lo tratta come un interruttore.
  const boost = action === 'set_preset' && clean.preset === 'boost' && !clean.minutes;
  const repeatable = REPEATABLE.includes(action) && !boost;
  const lane = action === 'turn_on' || action === 'turn_off' ? 'power' : action;
  const thermostat = device.kind === 'thermostat';
  return {
    device: device.id,
    // Temperatura e regolazione del termostato si sostituiscono a vicenda: vale l'ultima.
    lane: thermostat ? `${device.id}:clima` : repeatable ? `${device.id}:${lane}` : null,
    steps: [
      serviceCall(device, action, clean),
      // La modalità è della casa: da sola non annulla una temperatura impostata a mano (provato).
      ...(action === 'set_preset' && clean.preset === 'schedule'
        ? [
            {
              service: 'netatmo.clear_temperature_setting',
              data: { entity_id: device.entities.main },
            },
          ]
        : []),
    ],
    reached: reached && (({ state }) => reached(state.values)),
    repeatable,
    careful: false,
    ...(thermostat && { slowMs: THERMOSTAT_MS }),
  };
}

const FEATURE_SERVICES: Record<string, (value: unknown) => ServiceCall> = {
  switch: value => ({ service: `switch.turn_${value ? 'on' : 'off'}`, data: {} }),
  select: value => ({ service: 'select.select_option', data: { option: value } }),
  number: value => ({ service: 'number.set_value', data: { value } }),
  button: () => ({ service: 'button.press', data: {} }),
};

function featureJob(device: BridgeDevice, id: string, input: unknown): Job {
  const feature = device.features.find(item => item.id === id);
  if (!feature) throw new Error('funzione non disponibile sul dispositivo');
  const value = featureValue(feature, input);
  if (value === null) throw new Error('valore non ammesso');
  const { service, data } = FEATURE_SERVICES[feature.type](value);
  const button = feature.type === 'button';
  return {
    device: device.id,
    lane: button ? null : `${device.id}:${id}`,
    steps: [{ service, data: { entity_id: id, ...data } }],
    reached: button
      ? null
      : ({ features }) => {
          const now = features.find(item => item.id === id)?.value;
          return typeof value === 'number'
            ? Math.abs(Number(now) - value) <= (feature.step ?? 1) / 2
            : now === value;
        },
    repeatable: !button,
    // Le lampade vogliono pause fra un comando e l'altro, anche per le impostazioni.
    careful: device.kind === 'light',
    // Il programma passa da Netatmo, come la temperatura.
    ...(device.kind === 'thermostat' && { slowMs: THERMOSTAT_MS }),
  };
}

/** Da pixel dell'immagine a millimetri del robot, con i tre punti noti della mappa. */
export function toVacuum(
  [origin, right, down]: { vacuum: Point; map: Point }[],
  { x, y }: Point
): Point {
  const a = right.map.x - origin.map.x;
  const b = right.map.y - origin.map.y;
  const c = down.map.x - origin.map.x;
  const d = down.map.y - origin.map.y;
  const px = x - origin.map.x;
  const py = y - origin.map.y;
  const det = a * d - b * c;
  const u = (px * d - py * c) / det;
  const v = (py * a - px * b) / det;
  const at = (key: 'x' | 'y') =>
    Math.round(
      origin.vacuum[key] +
        u * (right.vacuum[key] - origin.vacuum[key]) +
        v * (down.vacuum[key] - origin.vacuum[key])
    );
  return { x: at('x'), y: at('y') };
}

export interface Point {
  x: number;
  y: number;
}

function serviceCall(
  device: BridgeDevice,
  action: string,
  clean: Record<string, unknown>
): ServiceCall {
  const { main, notify, speak, dnd, remote, lists } = device.entities;
  const call = (service: string, data: Record<string, unknown> = {}, entity = main) => ({
    service,
    data: { entity_id: entity, ...data },
  });
  const forMinutes = (temperature: number) =>
    call('netatmo.set_temperature_with_time_period', {
      target_temperature: temperature,
      time_period: { minutes: clean.minutes },
    });
  const need = (entity: string | undefined): string => {
    if (!entity) throw new Error('funzione non disponibile sul dispositivo');
    return entity;
  };
  // Questi servizi vogliono il dispositivo, non l'entità.
  const alexa = (service: string, data: Record<string, unknown>) => ({
    service: `alexa_devices.${service}`,
    data: { device_id: device.id, ...data },
  });
  const list = () => need(lists?.find(id => id === clean.list));

  switch (action) {
    case 'turn_on':
      if (device.state.values.can_turn_on === false) {
        throw new Error('il dispositivo non si può accendere da qui');
      }
      return call('homeassistant.turn_on');
    case 'turn_off':
      return call(`homeassistant.${action}`);
    case 'set_setpoint': {
      const { min = 7, max = 30 } = device.state.values as { min?: number; max?: number };
      if (Number(clean.value) < min || Number(clean.value) > max) {
        throw new Error(`temperatura fuori dai limiti (${min}–${max} °C)`);
      }
      return clean.minutes
        ? forMinutes(Number(clean.value))
        : call('climate.set_temperature', { temperature: clean.value });
    }
    case 'set_preset': {
      const { presets = '', max = 30 } = device.state.values as { presets?: string; max?: number };
      if (!presets.split('|').includes(String(clean.preset))) throw new Error('preset sconosciuto');
      if (!clean.minutes) return call('climate.set_preset_mode', { preset_mode: clean.preset });
      if (clean.preset === 'boost') return forMinutes(max);
      if (clean.preset === 'schedule') throw new Error('il programma non ha una durata');
      return call('netatmo.set_preset_mode_with_end_datetime', {
        preset_mode: clean.preset,
        end_datetime: new Date(Date.now() + Number(clean.minutes) * 60_000).toISOString(),
      });
    }
    case 'set_volume':
      return call('media_player.volume_set', { volume_level: Number(clean.value) / 100 });
    case 'media':
      return call(`media_player.${MEDIA[clean.command as keyof typeof MEDIA]}`);
    case 'set_source':
      return call('media_player.select_source', { source: clean.source });
    case 'volume_step':
      return call(`media_player.volume_${clean.direction}`);
    case 'mute':
      return call('media_player.volume_mute', { is_volume_muted: clean.on });
    case 'key':
      return call('remote.send_command', { command: `KEY_${clean.key}` }, need(remote));
    case 'announce':
      return call('notify.send_message', { message: clean.message }, need(notify));
    case 'speak':
      return call('notify.send_message', { message: clean.message }, need(speak));
    case 'ask':
      return alexa('send_text_command', { text_command: clean.message });
    case 'sound':
      return alexa('send_sound', { sound: clean.sound });
    case 'info':
      return alexa('send_info_skill', { info_skill: clean.info });
    case 'list_add':
      return call('todo.add_item', { item: clean.item }, list());
    case 'list_done':
      return call(
        'todo.update_item',
        { item: clean.item, status: clean.on ? 'completed' : 'needs_action' },
        list()
      );
    case 'list_remove':
      return call('todo.remove_item', { item: [clean.item] }, list());
    case 'do_not_disturb':
      return call(`switch.turn_${clean.on ? 'on' : 'off'}`, {}, need(dnd));
    case 'clean_rooms': {
      const known = String(device.state.values.rooms ?? '')
        .split('|')
        .map(room => room.split(':')[0]);
      const ids = String(clean.rooms).split(',');
      if (!ids.every(id => known.includes(id))) throw new Error('stanza sconosciuta');
      return call('dreame_vacuum.vacuum_clean_segment', { segments: ids.map(Number) });
    }
    case 'clean_spot':
    case 'clean_zone': {
      const { calibration } = device;
      if (!calibration) throw new Error('mappa non disponibile');
      const at = (x: string, y: string) =>
        toVacuum(calibration, { x: Number(clean[x]), y: Number(clean[y]) });
      if (action === 'clean_spot') {
        const spot = at('x', 'y');
        return call('dreame_vacuum.vacuum_clean_spot', { points: [spot.x, spot.y] });
      }
      const [from, to] = [at('x0', 'y0'), at('x1', 'y1')];
      return call('dreame_vacuum.vacuum_clean_zone', {
        zone: [
          Math.min(from.x, to.x),
          Math.min(from.y, to.y),
          Math.max(from.x, to.x),
          Math.max(from.y, to.y),
        ],
      });
    }
    default:
      // start, pause, stop, return_to_base, locate
      return call(`vacuum.${action}`);
  }
}
