// Forme dell'API v1 (vedi README): il sito conosce solo queste.
export type DeviceKind =
  'light' | 'thermostat' | 'air' | 'speaker' | 'tv' | 'console' | 'vacuum' | 'generic';

export type Values = Record<string, string | number | boolean | null>;

export interface AmbientPreset {
  slot: string;
  weather: string;
  kelvin: number;
  brightness: number;
}

export const HISTORY_RANGES: Record<string, { hours: number; bucketMinutes: number }> = {
  '24h': { hours: 24, bucketMinutes: 15 },
  '7d': { hours: 24 * 7, bucketMinutes: 120 },
  '30d': { hours: 24 * 30, bucketMinutes: 360 },
  '1y': { hours: 24 * 365, bucketMinutes: 7 * 24 * 60 },
};
