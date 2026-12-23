// Tonalità intelligente: decide quali lampade accese regolare e come.
import { slotAt, weatherGroup } from './ambient.ts';
import type { AmbientPreset } from './contract.ts';
import type { BridgeDevice } from './devices.ts';
import { lampJob, toneColor } from './lamp.ts';
import type { Job } from './sender.ts';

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
export function smartLightJobs(
  { enabled, weather, hour, presets, lamps, manual }: Input,
  applied: Map<string, string>
): Job[] {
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
        ...lampJob(lamp, {
          on: true,
          color: toneColor(preset.kelvin),
          brightness: preset.brightness,
        }),
        // Spenta nel frattempo da un interruttore o da Alexa: non va riaccesa.
        obsolete: ({ state }: BridgeDevice) => state.values.on === false,
      },
    ];
  });
}
