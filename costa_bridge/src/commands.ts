// Da comando del catalogo a chiamata di servizio di Home Assistant.
import { toneData } from './tone.ts';
import { parseCommand } from './catalog.ts';
import type { Values } from './contract.ts';
import type { BridgeDevice } from './devices.ts';

export interface ServiceCall {
  service: string;
  data: Record<string, unknown>;
}

const MEDIA = { play: 'media_play', pause: 'media_pause', next: 'media_next_track' } as const;

const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));

/**
 * Come riconoscere nello stato letto che il comando è arrivato; `null` se il dispositivo non lo
 * riporta (annunci, comandi multimediali, aspirapolvere).
 */
export function confirmation(action: string, params: unknown): ((v: Values) => boolean) | null {
  const p = (params ?? {}) as Record<string, unknown>;
  const near = (value: unknown, target: unknown, slack: number) =>
    typeof value === 'number' && Math.abs(value - Number(target)) <= slack;
  switch (action) {
    case 'turn_on':
      return v => v.on === true;
    case 'turn_off':
      return v => v.on === false;
    case 'set_brightness':
      return v => v.on === true && near(v.brightness, p.value, 3);
    case 'set_tone':
      // Per l'ambra a colori la lampada non riporta i kelvin: basta che sia accesa.
      return v => v.on === true && (Number(p.value) < 2700 || near(v.kelvin, p.value, 150));
    case 'apply_scene':
      return v => v.on === true && near(v.brightness, p.brightness, 3);
    case 'set_setpoint':
      return v => v.setpoint === Number(p.value);
    case 'set_mode':
      return v => v.mode === p.mode;
    case 'set_volume':
      return v => near(v.volume, p.value, 2);
    case 'set_source':
      return v => v.source === p.source;
    case 'do_not_disturb':
      return v => v.dnd === p.on;
    case 'start':
    case 'clean_rooms':
      return v => v.status === 'cleaning';
    case 'pause':
      return v => v.status === 'paused';
    case 'return_to_base':
      return v => v.status === 'returning' || v.status === 'docked';
    default:
      return null;
  }
}

/**
 * Chiamata da fare, `null` se non serve toccare il dispositivo (`set_auto`). Un comando fuori
 * catalogo, o che il dispositivo non sa eseguire, è un errore: non arriva a Home Assistant.
 */
export function serviceCall(
  device: BridgeDevice,
  action: string,
  params: unknown
): ServiceCall | null {
  const clean = parseCommand(device.kind, action, params);
  if (!clean) throw new Error('comando non ammesso');
  const { main, notify, dnd } = device.entities;
  const call = (service: string, data: Record<string, unknown> = {}, entity = main) => ({
    service,
    data: { entity_id: entity, ...data },
  });
  const need = (entity: string | undefined): string => {
    if (!entity) throw new Error('funzione non disponibile sul dispositivo');
    return entity;
  };

  switch (action) {
    case 'turn_on':
    case 'turn_off':
      return call(`homeassistant.${action}`);
    case 'set_brightness':
      return call('light.turn_on', { brightness_pct: clean.value });
    case 'set_tone':
      return call('light.turn_on', toneData(Number(clean.value)));
    case 'apply_scene':
      return call('light.turn_on', {
        rgb_color: rgb(String(clean.color)),
        brightness_pct: clean.brightness,
      });
    case 'set_auto':
      return null;
    case 'set_setpoint':
      return call('climate.set_temperature', { temperature: clean.value });
    case 'set_mode':
      return call('climate.set_hvac_mode', { hvac_mode: clean.mode });
    case 'set_volume':
      return call('media_player.volume_set', { volume_level: Number(clean.value) / 100 });
    case 'media':
      return call(`media_player.${MEDIA[clean.command as keyof typeof MEDIA]}`);
    case 'set_source':
      return call('media_player.select_source', { source: clean.source });
    case 'announce':
      return call('notify.send_message', { message: clean.message }, need(notify));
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
    default:
      // start, pause, return_to_base
      return call(`vacuum.${action}`);
  }
}
