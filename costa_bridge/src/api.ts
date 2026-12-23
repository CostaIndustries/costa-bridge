// API v1 (vedi README). Raggiungibile da internet tramite tunnel: senza chiave non risponde.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { parsePreset } from './ambient.ts';
import { CommandError, type Bridge } from './bridge.ts';
import type { Store } from './store.ts';

const MAX_BODY = 4096;
const digest = (value: string) => createHash('sha256').update(value).digest();

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > MAX_BODY) throw new CommandError(413, 'Richiesta troppo grande');
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // corpo non JSON: stesso errore di un corpo non valido
  }
  throw new CommandError(400, 'Richiesta non valida');
}

interface ApiOptions {
  apiKey: string;
  version: string;
  bridge: Bridge;
  store: Store;
}

export function createApi({ apiKey, version, bridge, store }: ApiOptions) {
  if (apiKey.length < 32) throw new Error('api_key deve avere almeno 32 caratteri');
  const expected = digest(`Bearer ${apiKey}`);

  async function handle(req: IncomingMessage): Promise<unknown> {
    const url = new URL(req.url ?? '/', 'http://bridge');
    const param = (name: string) => url.searchParams.get(name) ?? '';
    switch (`${req.method} ${url.pathname}`) {
      case 'GET /v1/health':
        return { version };
      case 'GET /v1/devices':
        return bridge.snapshot();
      case 'GET /v1/map':
        return bridge.map(param('device'));
      case 'GET /v1/lists':
        return bridge.lists();
      case 'GET /v1/forecast':
        return bridge.forecast();
      case 'GET /v1/events':
        return { events: store.events(param('device')) };
      case 'GET /v1/ambient':
        return bridge.ambient();
      case 'GET /v1/history': {
        const points = store.history(param('device'), param('metric'), param('range') || '24h');
        if (!points) throw new CommandError(400, 'Intervallo non valido');
        return { points };
      }
      case 'POST /v1/commands': {
        const { device, action, params } = await body(req);
        return { ok: true, ...(await bridge.command(device, action, params)) };
      }
      case 'PUT /v1/ambient': {
        const input = await body(req);
        if (typeof input.enabled === 'boolean') bridge.setSmart(input.enabled);
        else if (typeof input.sunset === 'boolean') store.setFlag('sunset', input.sunset);
        else {
          const preset = parsePreset(input);
          if (!preset) throw new CommandError(400, 'Preset non valido');
          store.savePreset(preset);
        }
        return { ok: true };
      }
      default:
        throw new CommandError(404, 'Non trovato');
    }
  }

  return createServer(async (req, res) => {
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(payload));
    };
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) {
      return send(401, { error: 'Non autorizzato' });
    }
    try {
      send(200, await handle(req));
    } catch (error) {
      if (error instanceof CommandError) return send(error.status, { error: error.message });
      console.error('api', req.method, (error as Error).message);
      send(502, { error: 'Il dispositivo non ha eseguito la richiesta' });
    }
  });
}
