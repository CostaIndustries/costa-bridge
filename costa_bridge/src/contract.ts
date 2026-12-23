// Forme dell'API v1 (vedi README): il sito conosce solo queste.
export type DeviceKind =
  | 'light'
  | 'thermostat'
  | 'air'
  | 'speaker'
  | 'tv'
  | 'console'
  | 'vacuum'
  // Spotify: non è un apparecchio, sta fuori dall'elenco dei dispositivi (`GET /v1/music`).
  | 'music'
  | 'generic'
  // Riuniscono ciò che in Home Assistant non è un apparecchio: account Alexa, meteo, sistema.
  | 'assistant'
  | 'weather'
  | 'system';

export type Values = Record<string, string | number | boolean | null>;

/** Dove la pagina mette la funzione: dati, impostazioni, stanze, manutenzione, diagnostica. */
export type FeatureGroup = 'data' | 'settings' | 'rooms' | 'care' | 'health';

export interface Feature {
  id: string;
  label: string;
  group: FeatureGroup;
  type: 'reading' | 'switch' | 'select' | 'number' | 'button';
  value: string | number | boolean | null;
  /** Il valore in italiano, se è una parola del dispositivo. */
  text?: string;
  unit?: string;
  /** Il valore è una data. */
  time?: true;
  options?: [string, string][];
  min?: number;
  max?: number;
  step?: number;
  /** Da confermare prima dell'invio. */
  confirm?: true;
}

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
