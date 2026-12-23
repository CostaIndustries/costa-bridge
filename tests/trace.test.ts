import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createSender } from '../costa_bridge/src/sender.ts';
import { openTrace } from '../costa_bridge/src/trace.ts';

const file = () => join(mkdtempSync(join(tmpdir(), 'trace-')), 'costa', 'trace.db');

test('ogni passo di un comando finisce nella traccia', async () => {
  const path = file();
  const trace = openTrace(path, true);
  let calls = 0;
  const sender = createSender({
    call: async () => {
      if (++calls === 1) throw new Error('rete');
    },
    known: () => undefined,
    read: async () => undefined,
    failures: async () => [],
    timing: { retryMs: [1] },
    trace: trace.record,
  });
  await sender.send({
    device: 'tv',
    lane: 'tv',
    steps: [{ service: 'x.y', data: {} }],
    reached: null,
    repeatable: true,
    careful: false,
  });
  trace.flush();
  const kinds = new DatabaseSync(path).prepare('select kind from trace order by id').all();
  assert.deepEqual(
    kinds.map(row => row.kind),
    ['command', 'sent', 'command_failed', 'retry', 'sent', 'accepted', 'outcome']
  );
});

test("spenta, non scrive e lo dice anche all'integrazione", () => {
  const path = file();
  const trace = openTrace(path, false);
  trace.record('a', 'sent');
  trace.flush();
  const db = new DatabaseSync(path);
  assert.equal(db.prepare('select count(*) as n from trace').get()!.n, 0);
  assert.equal(db.prepare('select value from settings').get()!.value, 'off');
});
