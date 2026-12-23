// Tutto ciò che il bridge conserva: storico, preset e lampade regolate a mano (SQLite in /data).
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_PRESETS } from './ambient.ts';
import { HISTORY_RANGES, type AmbientPreset } from './contract.ts';

/** Gli stati (acceso, errore, stanza del robot) si conservano per un anno. */
const EVENTS_MS = 365 * 24 * 3_600_000;
/** Oltre questo tempo le misure diventano medie orarie. */
const DETAIL_MS = 90 * 24 * 3_600_000;

export type Flag = 'smart' | 'sunset';

export function openStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`
    create table if not exists reading (device text, metric text, ts integer,
      min real, avg real, max real, primary key (device, metric, ts));
    create table if not exists event (id integer primary key, device text, metric text,
      ts integer, value text);
    create index if not exists event_device on event (device, id);
    create table if not exists preset (slot text, weather text, kelvin integer,
      brightness integer, primary key (slot, weather));
    create table if not exists manual (device text primary key);
    create table if not exists setting (key text primary key, value text);
  `);
  const addPreset = db.prepare('insert or ignore into preset values (?, ?, ?, ?)');
  for (const p of DEFAULT_PRESETS) addPreset.run(p.slot, p.weather, p.kelvin, p.brightness);

  return {
    addReading(device: string, metric: string, value: number, ts = Date.now()) {
      db.prepare('insert or replace into reading values (?, ?, ?, ?, ?, ?)').run(
        device,
        metric,
        ts,
        value,
        value,
        value
      );
    },
    history(device: string, metric: string, range: string, now = Date.now()) {
      if (!Object.hasOwn(HISTORY_RANGES, range)) return null;
      const { hours, bucketMinutes } = HISTORY_RANGES[range];
      const bucket = bucketMinutes * 60_000;
      const rows = db
        .prepare(
          `select (ts / ?) * ? as ts, min(min) as min, avg(avg) as avg, max(max) as max
           from reading where device = ? and metric = ? and ts >= ?
           group by 1 order by 1`
        )
        .all(bucket, bucket, device, metric, now - hours * 3_600_000);
      return rows.map(row => ({ ...row, ts: new Date(row.ts as number).toISOString() }));
    },
    addEvent(device: string, metric: string, value: string, ts = Date.now()) {
      db.prepare('insert into event (device, metric, ts, value) values (?, ?, ?, ?)').run(
        device,
        metric,
        ts,
        value
      );
    },
    /** Gli ultimi cambiamenti di un dispositivo, dal più recente. */
    events: (device: string, limit = 50) =>
      db
        .prepare('select metric, ts, value from event where device = ? order by id desc limit ?')
        .all(device, limit)
        .map(({ metric, ts, value }) => ({
          metric: metric as string,
          value: value as string,
          ts: new Date(ts as number).toISOString(),
        })),
    /** Ultimo valore annotato di ogni stato: dopo un riavvio non si ripete ciò che non è cambiato. */
    lastEvents: () =>
      new Map(
        db
          .prepare(
            `select device, metric, value from event
             where id in (select max(id) from event group by device, metric)`
          )
          .all()
          .map(row => [`${row.device} ${row.metric}`, row.value as string])
      ),
    compact(now = Date.now()) {
      db.prepare('delete from event where ts < ?').run(now - EVENTS_MS);
      const limit = Math.floor((now - DETAIL_MS) / 3_600_000) * 3_600_000;
      db.exec('begin');
      db.prepare(
        `insert or replace into reading
         select device, metric, (ts / 3600000) * 3600000, min(min), avg(avg), max(max)
         from reading where ts < ? group by 1, 2, 3`
      ).run(limit);
      db.prepare('delete from reading where ts < ? and ts % 3600000 != 0').run(limit);
      db.exec('commit');
    },
    presets: () =>
      db
        .prepare('select slot, weather, kelvin, brightness from preset')
        .all() as unknown as AmbientPreset[],
    savePreset(p: AmbientPreset) {
      db.prepare('insert or replace into preset values (?, ?, ?, ?)').run(
        p.slot,
        p.weather,
        p.kelvin,
        p.brightness
      );
    },
    /** Interruttori del bridge: `smart` (Tonalità intelligente), `sunset` (segue il tramonto). */
    flag: (key: Flag) =>
      db.prepare('select value from setting where key = ?').get(key)?.value === 'on',
    setFlag(key: Flag, on: boolean) {
      db.prepare('insert or replace into setting values (?, ?)').run(key, on ? 'on' : 'off');
    },
    manual: () =>
      new Set(
        db
          .prepare('select device from manual')
          .all()
          .map(row => row.device as string)
      ),
    clearManual: () => void db.exec('delete from manual'),
    setManual(device: string, manual: boolean) {
      db.prepare(
        manual ? 'insert or ignore into manual values (?)' : 'delete from manual where device = ?'
      ).run(device);
    },
  };
}

export type Store = ReturnType<typeof openStore>;
