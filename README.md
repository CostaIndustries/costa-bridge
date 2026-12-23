# costa-bridge

Microservizio che sta sul Raspberry (add-on di Home Assistant OS) e offre i dispositivi di casa
tramite un'API. La usa la pagina `/casa` di costaindustries.org, attraverso un Cloudflare Tunnel.

TypeScript eseguito da Node 24, nessuna dipendenza in esecuzione, storico in SQLite (`/data`).

## API v1

Ogni richiesta porta `Authorization: Bearer <api_key>`. Errori: `{ "error": "..." }`.

| Richiesta | Risposta |
|---|---|
| `GET /v1/health` | `{ version }` |
| `GET /v1/devices` | `{ weather, devices: [{ id, name, room, kind, info, features, unhandled, manual, command, state: { values, online, read_at } }] }` |
| `POST /v1/commands` `{ device, action, params }` | `{ ok, confirmed, pending, ms, values }` (`confirmed`: `null` se il dispositivo non riporta l'esito; `pending`: dopo 15 s si risponde ma il lavoro prosegue); 400 non ammesso, 404 sconosciuto, 502 non eseguito |
| `POST /v1/netatmo` | Notifiche di Netatmo: l'unico indirizzo senza chiave, vale la firma `X-Netatmo-secret` controllata da `costa_smarther`. `{ ok }`; 403 firma assente o falsa, 413 oltre 64 KB, 429 oltre 60 al minuto |
| `GET /v1/map?device` | `{ image }` (data URL della mappa del robot); 404 se non c'è |
| `GET /v1/music` | `{ available, id, values, targets: [{ name, device, group, online }], command }`: Spotify, gli Echo dove suonare e l'ultimo comando |
| `GET /v1/music/library` | `{ items: [{ uri, title, image }], stale }`: playlist dell'utente; `stale` se sono le ultime lette; 409 se non sono mai state lette |
| `GET /v1/history?device&metric&range=24h\|7d\|30d\|1y` | `{ points: [{ ts, min, avg, max }] }` |
| `GET /v1/lists` | `{ lists: [{ id, items: [{ id, text, done }] }] }`: liste di Alexa, lette al momento |
| `GET /v1/forecast` | `{ days: [{ ts, text, high, low, rain }] }`: previsioni, lette al momento |
| `GET /v1/events?device` | `{ events: [{ metric, value, ts }] }`: ultimi cambiamenti di stato, conservati un anno |
| `GET /v1/ambient` | `{ enabled, sunset, current: { slot, weather }, slots: [{ id, from, to }], presets }` |
| `PUT /v1/ambient` `{ enabled }`, `{ sunset }` oppure `{ slot, weather, kelvin, brightness }` | `{ ok }` |

Azioni ammesse (`src/catalog.ts`):

- luce: `turn_on`, `turn_off`, `set_brightness {value}`, `set_tone {value}` (kelvin),
  `apply_scene {scene, color, brightness}`, `set_auto`;
- termostato: `set_setpoint {value, minutes?}` (nei limiti del dispositivo), `set_preset {preset, minutes?}`;
- altoparlante: `announce`, `speak` e `ask` `{message}`, `info {info}`, `sound {sound}`,
  `set_volume {value}`, `mute {on}`, `media {command}`, `do_not_disturb {on}`;
- TV: `turn_on` (solo se la dichiara), `turn_off`, `set_volume {value}`, `volume_step {direction}`,
  `mute {on}`, `media {command}`, `set_source {source}`, `key {key}`;
- console: `turn_on`, `turn_off`;
- aspirapolvere: `start`, `pause`, `stop`, `return_to_base`, `locate`, `clean_rooms {rooms: "1,3"}`,
  `clean_spot {x, y}` e `clean_zone {x0, y0, x1, y1}` in pixel della mappa;
- Alexa: `list_add {list, item}`, `list_done {list, item, on}`, `list_remove {list, item}`;
- musica (`device`: `music`): `play {target, title, playlist?}` (`playlist`: titolo intero, per verificare quale è partita), `media {command}`, `set_volume {value}`;
- tutti: `set_feature {feature, value}`.

### Funzioni

`features` (`src/features.ts`) descrive ogni altra lettura o comando del dispositivo: `{ id, label,
group, type, value, text?, unit?, time?, options?, min?, max?, step?, confirm? }`. La pagina le disegna
senza conoscerle: un dispositivo nuovo non richiede modifiche al sito. Un'entità di tipo ignoto finisce
in `unhandled`: nulla si perde in silenzio.

`command` è l'ultimo comando ricevuto dall'API: `{ action, params, status, ms, values }`, con `status`
`applying`, `confirmed`, `failed` o `unverifiable`. `queued: true` se aspetta ancora il suo turno. Manca se non ce n'è uno, dopo 10 minuti dalla fine e
dopo un riavvio. Per la musica, `reason` dice perché non è riuscito. Quelli della Tonalità intelligente non compaiono.

Un cambiamento incompatibile richiede `/v2`.

## Invio dei comandi

Ogni comando, manuale o automatico, passa da `src/sender.ts` (un test lo impone): un solo invio in
volo per lampada, 3 s fra un invio e l'altro, verifica con due letture concordi, fino a 3 nuovi
tentativi entro 2 minuti. Il termostato di solito conferma in un secondo, ma Netatmo può tardare: un solo invio,
risposta `pending` dopo 1,5 s e fino a 10 minuti di attesa della conferma. Un comando più nuovo si unisce a quello in corso. Annunci e altri comandi non
ripetibili partono una volta sola. Le lampade (`src/lamp.ts`) ricevono intensità e colore separati:
insieme, la Govee H600C può tenere il colore vecchio dichiarando il nuovo.
Se la lampada dichiara il falso, la verifica non può accorgersene.

### Alexa e i rifiuti di Amazon

Suoni, frasi, annunci, domande, volume degli Echo e avvio della musica arrivano ad Amazon dalla stessa
porta, che rifiuta le richieste (HTTP 429) quando nell'ultimo minuto sono tante. Il limite non è
dichiarato; misurato il 23/12/2026 su 121 richieste: fino a 3 nel minuto prima 2 rifiuti su 88, da 4 in
su 10 su 33, mentre la distanza fra due richieste conta poco. Perciò `src/channels.ts` ne manda una
ogni 4 s e chi aspetta parte insieme, in una richiesta sola; domande e avvio della musica viaggiano da
soli. Dopo un rifiuto la distanza raddoppia (fino a 16 s) e torna a 4 dopo un minuto senza rifiuti. Lo
stesso suono o la stessa frase, ripremuti mentre aspettano, partono una volta sola. Gli altri servizi non
aspettano questa fila.

Home Assistant risponde «ok» prima di scrivere ad Amazon: il rifiuto compare solo nel suo registro degli
errori (`system_log/list`), dopo circa 7,5 s, e si attribuisce al comando in base all'ora. Un comando
rifiutato si rimanda fino a tre volte; poi è `failed` con il motivo. Se il registro non si legge
l'esito resta `unverifiable`. Dipende dal testo di quell'errore: se l'integrazione lo cambia, i rifiuti
non si vedono più. I comandi dati a voce o dall'app Alexa non passano di qui.

## Musica

`src/music.ts`: Spotify sugli Echo, con un solo flusso. **Alexa avvia sempre**, su qualunque Echo o
gruppo, con una frase («riproduci … da Spotify su …»): `title` è ciò che si direbbe a voce e Alexa può
capire un altro brano. **Poi comanda Spotify**: brano, volume, pausa. Lo spostamento fatto da Spotify
non si usa, perché la musica può tornare sull'altoparlante di prima.

I comandi partono uno alla volta: di più volumi in attesa vale l'ultimo, i cambi di brano si fanno
tutti. Prima di ognuno si rilegge lo stato e dopo si verifica dispositivo e brano; se non torna si
riprova una volta, due per un avvio (mai un cambio di brano). Un avvio vale solo se regge per due
letture vere: Home Assistant rilegge Spotify al più ogni 10 s e intanto ripete lo stato di prima. Il
volume è quello dell'Echo che suona, perché Spotify ne riporta uno vecchio. Un Echo muto dentro un
gruppo non si può riconoscere: Alexa non lo riporta.

## Lampade Govee H6008 via Bluetooth

`custom_components/costa_govee_ble` è un'integrazione di Home Assistant, in Python, scritta da
zero. Tiene aperto il collegamento, rilegge ogni comando dalla lampada (due risposte concordi),
ritenta e, se la lampada non conferma entro 90 s, dà errore. Privilegia il risultato sulla velocità.

`custom_components/costa_smarther` è l'integrazione del termostato BTicino Smarther, dal cloud Netatmo
con un'applicazione propria: rilegge dopo ogni comando e, se nelle opzioni c'è l'indirizzo pubblico del
bridge (`https://…/v1/netatmo`), anche a ogni notifica.

Installazione: copiare la cartella in `/config/custom_components/` e riavviare Home Assistant; le
lampade accese compaiono fra i dispositivi rilevati. Una lampada accetta un solo collegamento: prima
va tolta `govee_h6010_ble`, e l'app Govee non deve essere collegata via Bluetooth.
Il Raspberry deve stare sul Wi-Fi a 5 GHz: chip e antenna sono in comune con il Bluetooth, che usa i
2,4 GHz. Misurato il 23/12/2026: 2 agganci riusciti su 71 aperture con il Wi-Fi a 2,4 GHz, 9 su 21 a 5.
La diagnostica dell'integrazione riporta tentativi, durate e comandi falliti.

## Traccia

Bridge e integrazione scrivono ogni segnale in `/share/costa/trace.db` (tabella `trace`: `ts`,
`source`, `device`, `kind`, `data`): richieste del sito, invii, riletture, tentativi ed esiti
(`bridge`), messaggi Bluetooth (`govee`), eventi grezzi del
chip radio con il codice di ogni caduta (`radio`), comandi e stati di tutte le luci (`ha`). Restano 14 giorni e
al massimo 4 milioni di righe: la pulizia la fa l'integrazione. Si spegne con l'opzione `trace`
dell'add-on. Resta in casa e non passa dai log.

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

# integrazione Bluetooth (Python 3.14)
pip install -r tests/govee/requirements.txt
ruff check custom_components tests/govee tests/smarther
(cd tests/govee && pytest) && (cd tests/smarther && pytest)
```
