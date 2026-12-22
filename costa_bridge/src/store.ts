// Tutto ciò che il bridge conserva: storico, preset e lampade regolate a mano (SQLite in /data).
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_PRESETS } from './ambient.ts';
import { HISTORY_RANGES, type AmbientPreset } from './contract.ts';

/** Oltre questo tempo le misure diventano medie orarie. */
const DETAIL_MS = 90 * 24 * 3_600_000;

export function openStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`
    create table if not exists reading (device text, metric text, ts integer,
      min real, avg real, max real, primary key (device, metric, ts));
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
    compact(now = Date.now()) {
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
    smart: () => db.prepare("select value from setting where key = 'smart'").get()?.value === 'on',
    setSmart(on: boolean) {
      db.prepare("insert or replace into setting values ('smart', ?)").run(on ? 'on' : 'off');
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
