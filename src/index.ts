// Avvio e ciclo del bridge. Nei log finiscono nomi di operazioni ed errori, mai valori.
import { readFile } from 'node:fs/promises';
import { createApi } from './api.ts';
import { createBridge } from './bridge.ts';
import { homeAssistant } from './ha.ts';
import { publicIps } from './network.ts';
import { openStore } from './store.ts';

const PORT = 8099;
const TICK_MS = 2000;
const SAMPLE_MS = 5 * 60_000;
const IP_MS = 5 * 60_000;
const COMPACT_MS = 24 * 3_600_000;

// Impostata dall'immagine: è la `version` di costa_bridge/config.yaml.
const version = process.env.BUILD_VERSION ?? 'locale';
const options = JSON.parse(await readFile('/data/options.json', 'utf8'));
const store = openStore('/data/bridge.db');
const bridge = createBridge(
  homeAssistant('http://supervisor/core', process.env.SUPERVISOR_TOKEN!),
  store
);
let homeIps: string[] = [];
createApi({ apiKey: options.api_key, version, bridge, store, homeIps: () => homeIps }).listen(PORT);
console.log(`COSTA bridge ${version} in ascolto sulla porta ${PORT}`);

/** Ogni operazione fallisce da sola: un guasto si vede nei log e si ritenta al giro dopo. */
async function step(name: string, run: () => unknown) {
  try {
    await run();
  } catch (error) {
    console.error(`HOME_BRIDGE_DEGRADED step=${name}`, (error as Error).message);
  }
}

const last: Record<string, number> = {};
const due = (key: string, every: number) => {
  if (Date.now() - (last[key] ?? 0) < every) return false;
  last[key] = Date.now();
  return true;
};

let ready = false;
for (;;) {
  await step('refresh', async () => {
    await bridge.refresh();
    ready = true;
  });
  await step('smart-light', () => bridge.smartLight());
  if (ready && due('sample', SAMPLE_MS)) await step('sample', () => bridge.sample());
  if (due('ip', IP_MS)) await step('ip', async () => (homeIps = await publicIps()));
  if (due('compact', COMPACT_MS)) await step('compact', () => store.compact());
  await new Promise(resolve => setTimeout(resolve, TICK_MS));
}
