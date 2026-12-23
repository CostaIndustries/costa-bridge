// Traccia di ogni segnale nel database locale, per capire dopo che cosa è successo. Il file è lo
// stesso dell'integrazione Bluetooth (custom_components/costa_govee_ble/trace.py, stesso schema):
// /share è l'unica cartella che l'add-on e Home Assistant vedono entrambi.
// Un guasto della traccia non deve mai fermare un comando.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Trace = (device: string, kind: string, data?: Record<string, unknown>) => void;

const MAX_WAITING = 10_000;

export function openTrace(path: string, enabled: boolean) {
  let waiting: [number, string, string, string][] = [];
  let db: DatabaseSync | undefined;

  function open() {
    mkdirSync(dirname(path), { recursive: true });
    const opened = new DatabaseSync(path);
    opened.exec(`
      pragma journal_mode = wal;
      pragma busy_timeout = 5000;
      create table if not exists trace (
        id integer primary key, ts integer not null, source text not null,
        device text not null, kind text not null, data text not null);
      create index if not exists trace_ts on trace (ts);
      create table if not exists settings (key text primary key, value text not null);
    `);
    // Lo legge anche l'integrazione: l'interruttore è uno solo.
    opened
      .prepare("insert or replace into settings values ('trace', ?)")
      .run(enabled ? 'on' : 'off');
    return opened;
  }

  const record: Trace = (device, kind, data = {}) => {
    if (enabled && waiting.length < MAX_WAITING) {
      waiting.push([Date.now(), device, kind, JSON.stringify(data)]);
    }
  };

  return {
    record,
    /** Cadute del collegamento Bluetooth da `since`, per indirizzo della lampada. */
    drops(since: number): Map<string, number> {
      if (!enabled) return new Map();
      db ??= open();
      const rows = db
        .prepare(
          `select device, sum(kind = 'disconnected') as drops from trace
           where source = 'govee' and ts >= ? group by device`
        )
        .all(since);
      return new Map(rows.map(row => [row.device as string, row.drops as number]));
    },
    /** Scrive i segnali in attesa, tutti insieme per non consumare la microSD. */
    flush() {
      db ??= open();
      const rows = waiting;
      waiting = [];
      if (!rows.length) return;
      const insert = db.prepare(
        "insert into trace (ts, source, device, kind, data) values (?, 'bridge', ?, ?, ?)"
      );
      db.exec('begin immediate');
      try {
        for (const row of rows) insert.run(...row);
        db.exec('commit');
      } catch (error) {
        db.exec('rollback');
        throw error;
      }
    },
  };
}
