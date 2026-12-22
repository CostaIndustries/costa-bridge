// Una tonalità in kelvin come dati di `light.turn_on`.

// Sotto i 2700 K le lampade non hanno un bianco: l'ambra si fa col colore.
export const toneData = (kelvin: number): { color_temp_kelvin: number } | { rgb_color: number[] } =>
  kelvin >= 2700
    ? { color_temp_kelvin: kelvin }
    : { rgb_color: kelvin < 2200 ? [255, 122, 26] : [255, 154, 60] };
