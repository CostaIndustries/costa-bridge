# costa-bridge

Microservizio che sta sul Raspberry (add-on di Home Assistant OS) e offre i dispositivi di casa
tramite un'API. La usa la pagina `/casa` di costaindustries.org, attraverso un Cloudflare Tunnel.

TypeScript eseguito da Node 24, nessuna dipendenza in esecuzione, storico in SQLite (`/data`).

## API v1

Ogni richiesta porta `Authorization: Bearer <api_key>`. Errori: `{ "error": "..." }`.

| Richiesta | Risposta |
|---|---|
| `GET /v1/health` | `{ version }` |
| `GET /v1/devices` | `{ weather, devices: [{ id, name, room, kind, info, manual, state: { values, online, read_at } }] }` |
| `POST /v1/commands` `{ device, action, params }` | `{ ok, confirmed, ms, values }` (`confirmed`: `null` se il dispositivo non riporta l'esito); 400 non ammesso, 404 sconosciuto, 502 non eseguito |
| `GET /v1/map?device` | `{ image }` (data URL della mappa del robot); 404 se non c'è |
| `GET /v1/history?device&metric&range=24h\|7d\|30d\|1y` | `{ points: [{ ts, min, avg, max }] }` |
| `GET /v1/ambient` | `{ enabled, current: { slot, weather }, slots: [{ id, from, to }], presets }` |
| `PUT /v1/ambient` `{ enabled }` oppure `{ slot, weather, kelvin, brightness }` | `{ ok }` |

Azioni ammesse (`src/catalog.ts`): luce `turn_on`, `turn_off`, `set_brightness {value}`, `set_tone {value}` (kelvin),
`apply_scene {scene, color, brightness}`, `set_auto`; termostato `set_setpoint {value}`,
`set_mode {mode}`; altoparlante `announce {message}`, `set_volume {value}`, `media {command}`,
`do_not_disturb {on}`; TV `turn_on`, `turn_off`, `set_volume`, `set_source {source}`; console
`turn_on`, `turn_off`; aspirapolvere `start`, `pause`, `return_to_base`, `clean_rooms {rooms: "1,3"}`.

Un cambiamento incompatibile richiede `/v2`.

## Installazione

1. Home Assistant → Add-on → Archivi: aggiungere questo repository. L'immagine viene
   costruita sul Pi, non servono token.
2. Installare «COSTA bridge», impostare `api_key` (almeno 32 caratteri casuali), avviare e attivare
   l'aggiornamento automatico.
3. Tunnel: l'indirizzo pubblico va inoltrato a `http://homeassistant:8099`.
4. Su Vercel: `HOME_BRIDGE_URL`, `HOME_BRIDGE_KEY` (la stessa chiave), `HOME_OWNER_EMAIL`.

## Aggiornamenti

Modifica, alza `version` in `costa_bridge/config.yaml`, PR e merge su `main`.

## Sviluppo

```sh
npm ci
npm run check
```
