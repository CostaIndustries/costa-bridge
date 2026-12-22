// Tonalità intelligente: decide quali lampade accese regolare e come.
import { slotAt, weatherGroup } from './ambient.ts';
import type { AmbientPreset } from './contract.ts';
import type { ServiceCall } from './commands.ts';
import type { BridgeDevice } from './devices.ts';
import { toneData } from './tone.ts';

interface Input {
  enabled: boolean;
  weather: string | null;
  hour: number;
  presets: AmbientPreset[];
  lamps: BridgeDevice[];
  manual: ReadonlySet<string>;
}

/**
 * `applied` ricorda il preset già dato a ogni lampada: si interviene solo quando cambia o quando
 * la lampada viene accesa, così non si combatte con regolazioni fatte nel frattempo.
 */
export function smartLightCalls(
  { enabled, weather, hour, presets, lamps, manual }: Input,
  applied: Map<string, string>
): ServiceCall[] {
  const group = weatherGroup(weather);
  const slot = slotAt(hour);
  const preset = presets.find(item => item.slot === slot && item.weather === group);

  return lamps.flatMap(lamp => {
    if (!enabled || manual.has(lamp.id) || lamp.state.values.on !== true || !lamp.state.online) {
      applied.delete(lamp.id);
      return [];
    }
    if (!preset) return [];
    const key = `${preset.kelvin}/${preset.brightness}`;
    if (applied.get(lamp.id) === key) return [];
    applied.set(lamp.id, key);
    return [
      {
        service: 'light.turn_on',
        data: {
          entity_id: lamp.entities.main,
          ...toneData(preset.kelvin),
          brightness_pct: preset.brightness,
        },
      },
    ];
  });
}
