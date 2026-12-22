// Da comando del catalogo a chiamata di servizio di Home Assistant.
import { parseCommand } from './catalog.ts';
import type { BridgeDevice } from './devices.ts';

export interface ServiceCall {
  service: string;
  data: Record<string, unknown>;
}

const MEDIA = { play: 'media_play', pause: 'media_pause', next: 'media_next_track' } as const;

const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));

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
    default:
      // start, pause, return_to_base
      return call(`vacuum.${action}`);
  }
}
