// Tonalità intelligente: fasce orarie, gruppi meteo e preset iniziali.
import type { AmbientPreset } from './contract.ts';

export const SLOTS = [
  { id: 'mattina', from: 7, to: 11 },
  { id: 'giornata', from: 11, to: 15 },
  { id: 'pomeriggio', from: 15, to: 19 },
  { id: 'sera', from: 19, to: 23 },
  { id: 'notte', from: 23, to: 7 },
];
export const WEATHERS = ['sole', 'nuvole', 'pioggia'];

// [tonalità K, intensità %] per sole, nuvole, pioggia.
const DEFAULTS: Record<string, [number, number][]> = {
  mattina: [
    [4000, 50],
    [5000, 70],
    [5000, 85],
  ],
  giornata: [
    [5000, 30],
    [5000, 70],
    [5500, 90],
  ],
  pomeriggio: [
    [4000, 40],
    [4000, 65],
    [3500, 75],
  ],
  sera: [
    [2700, 30],
    [2700, 30],
    [2400, 25],
  ],
  notte: [
    [1800, 5],
    [1800, 5],
    [1800, 5],
  ],
};
export const DEFAULT_PRESETS: AmbientPreset[] = Object.entries(DEFAULTS).flatMap(([slot, row]) =>
  row.map(([kelvin, brightness], i) => ({ slot, weather: WEATHERS[i], kelvin, brightness }))
);

// Stati delle entità `weather.*` di Home Assistant.
const GROUPS: Record<string, string[]> = {
  sole: ['sunny', 'clear-night'],
  nuvole: ['partlycloudy', 'cloudy', 'fog', 'windy', 'windy-variant'],
  pioggia: ['rainy', 'pouring', 'snowy', 'snowy-rainy', 'hail', 'lightning', 'lightning-rainy'],
};

/** null per un meteo assente o sconosciuto: le luci restano come sono. */
export const weatherGroup = (state: string | null): string | null =>
  WEATHERS.find(group => GROUPS[group].includes(state ?? '')) ?? null;

export const slotAt = (hour: number): string =>
  SLOTS.find(({ from, to }) => (from < to ? hour >= from && hour < to : hour >= from || hour < to))!
    .id;

/**
 * Con «segui il tramonto» la sera comincia quando il sole scende davvero: prima delle 19 d'inverno,
 * dopo d'estate. Mattina, giornata e notte restano a orario.
 */
export function slotNow(hour: number, sun: string | null, followSunset: boolean): string {
  const slot = slotAt(hour);
  if (!followSunset || !sun) return slot;
  if (slot === 'pomeriggio' && sun === 'below_horizon') return 'sera';
  if (slot === 'sera' && sun === 'above_horizon') return 'pomeriggio';
  return slot;
}

export function parsePreset(input: Record<string, unknown>): AmbientPreset | null {
  const { slot, weather, kelvin, brightness } = input as unknown as AmbientPreset;
  const inRange = (n: number, min: number, max: number) =>
    Number.isInteger(n) && n >= min && n <= max;
  return SLOTS.some(item => item.id === slot) &&
    WEATHERS.includes(weather) &&
    inRange(kelvin, 1800, 6500) &&
    inRange(brightness, 1, 100)
    ? { slot, weather, kelvin, brightness }
    : null;
}
