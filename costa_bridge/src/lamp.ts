// Le lampade: da ciò che si vuole vedere ai passi da inviare, uno alla volta.
import type { BridgeDevice } from './devices.ts';
import type { Job, ServiceCall } from './sender.ts';

export type LampColor = { color_temp_kelvin: number } | { rgb_color: number[] };
export type LampTarget = { on: false } | { on: true; color?: LampColor; brightness?: number };

// Sotto i 2700 K le lampade non hanno un bianco: l'ambra si fa col colore.
export const toneColor = (kelvin: number): LampColor =>
  kelvin >= 2700
    ? { color_temp_kelvin: kelvin }
    : { rgb_color: kelvin < 2200 ? [255, 122, 26] : [255, 154, 60] };

/** Quasi lo stesso colore, a occhio identico ma per la lampada un valore diverso. */
const nearly = (color: LampColor): LampColor =>
  'rgb_color' in color
    ? { rgb_color: color.rgb_color.map(channel => channel + (channel < 128 ? 14 : -14)) }
    : {
        color_temp_kelvin: color.color_temp_kelvin + (color.color_temp_kelvin < 4000 ? 150 : -150),
      };

// Home Assistant riporta il colore a piena intensità: si confrontano le proporzioni.
const full = (rgb: number[]) => rgb.map(channel => (channel * 255) / Math.max(...rgb, 1));

function hasColor({ light, state }: BridgeDevice, color: LampColor): boolean {
  if (!light) return true;
  if ('rgb_color' in color) {
    // Una lampada senza colori non può riportarlo.
    if (!light.modes.some(mode => ['hs', 'xy', 'rgb', 'rgbw', 'rgbww'].includes(mode))) return true;
    if (light.mode === 'color_temp' || !light.rgb) return false;
    const read = full(light.rgb);
    return full(color.rgb_color).every((channel, i) => Math.abs(channel - read[i]) <= 30);
  }
  if (!light.modes.includes('color_temp')) return true;
  const target = Math.min(Math.max(color.color_temp_kelvin, light.minKelvin), light.maxKelvin);
  return Math.abs(Number(state.values.kelvin ?? 0) - target) <= 150;
}

/**
 * Colore e intensità non viaggiano mai insieme: Home Assistant li manderebbe a pochi millisecondi
 * l'uno dall'altro e la lampada può tenere il colore vecchio dichiarando il nuovo. L'intensità va
 * per prima, così una luce bassa non si accende forte. Il colore va due volte, la prima quasi
 * uguale: rimandare un valore che la lampada crede di avere già non ha effetto.
 */
function steps(entity_id: string, target: LampTarget): ServiceCall[] {
  const call = (service: string, data: object = {}) => ({ service, data: { entity_id, ...data } });
  if (!target.on) return [call('light.turn_off')];
  const { color, brightness } = target;
  const list = [
    ...(brightness === undefined ? [] : [call('light.turn_on', { brightness_pct: brightness })]),
    ...(color ? [call('light.turn_on', nearly(color)), call('light.turn_on', color)] : []),
  ];
  return list.length ? list : [call('light.turn_on')];
}

export function lampJob(lamp: BridgeDevice, target: LampTarget): Job & { target: LampTarget } {
  return {
    target,
    device: lamp.id,
    lane: lamp.id,
    steps: steps(lamp.entities.main, target),
    repeatable: true,
    careful: true,
    reached: device => {
      if (!target.on) return device.state.values.on === false;
      const { color, brightness } = target;
      return (
        device.state.values.on === true &&
        (brightness === undefined ||
          Math.abs(Number(device.state.values.brightness ?? 0) - brightness) <= 3) &&
        (!color || hasColor(device, color))
      );
    },
    // «Rossa» e subito dopo «al 40%» diventano «rossa al 40%»: il primo comando non si perde.
    merge: previous => {
      const before = (previous as Job & { target: LampTarget }).target;
      return lampJob(lamp, before.on && target.on ? { ...before, ...target } : target);
    },
  };
}
