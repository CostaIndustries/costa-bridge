// Home Assistant via API REST, attraverso il supervisore dell'add-on.
import type { HaFailure } from './channels.ts';
import type { HaEntity, HaState } from './devices.ts';
import type { ServiceCall } from './sender.ts';

const READ_TIMEOUT_MS = 10_000;
// Una lampada scollegata può rispondere dopo 26 s (Matter) o 90 s (Bluetooth, tentativi compresi):
// abbandonare prima vorrebbe dire mandare un altro comando mentre il primo è ancora in viaggio.
const CALL_TIMEOUT_MS = 100_000;

// Entità con il loro dispositivo, area e integrazione: l'API degli stati non li riporta.
const ENTITIES_TEMPLATE = `
{%- set out = namespace(list=[]) -%}
{%- for s in states -%}
{%- set d = device_id(s.entity_id) -%}
{%- if d -%}
{%- set out.list = out.list + [{'entity_id': s.entity_id, 'device': d, 'area': area_name(s.entity_id),
'name': device_attr(d, 'name_by_user') or device_attr(d, 'name'), 'model': device_attr(d, 'model'),
'manufacturer': device_attr(d, 'manufacturer'), 'firmware': device_attr(d, 'sw_version'),
'entry': config_entry_id(s.entity_id), 'domain': config_entry_attr(config_entry_id(s.entity_id), 'domain')
if config_entry_id(s.entity_id) else none, 'service': device_attr(d, 'entry_type') is not none}] -%}
{%- endif -%}
{%- endfor -%}
{{ out.list | tojson }}`;

/** Una sola domanda via WebSocket: il registro degli errori non è nell'API REST. */
export function ask<T>(url: string, token: string, type: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      socket.close();
      settle();
    };
    const fail = (why: string) => finish(() => reject(new Error(`Home Assistant: ${why}`)));
    const timer = setTimeout(() => fail(`nessuna risposta a ${type}`), READ_TIMEOUT_MS);
    socket.onerror = () => fail(`collegamento non riuscito per ${type}`);
    socket.onclose = () => fail(`collegamento chiuso durante ${type}`);
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data));
      if (message.type === 'auth_required') {
        socket.send(JSON.stringify({ type: 'auth', access_token: token }));
      } else if (message.type === 'auth_ok') {
        socket.send(JSON.stringify({ id: 1, type }));
      } else if (message.type === 'result' && message.success) {
        finish(() => resolve(message.result as T));
      } else {
        fail(`${type} rifiutato`);
      }
    };
  });
}

export function homeAssistant(baseUrl: string, token: string) {
  const request = async (
    path: string,
    body?: unknown,
    timeoutMs = READ_TIMEOUT_MS
  ): Promise<Response> => {
    const response = await fetch(`${baseUrl}/api/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`Home Assistant HTTP ${response.status} su ${path}`);
    return response;
  };

  return {
    states: async () => (await request('states')).json() as Promise<HaState[]>,
    entities: async () =>
      (await request('template', { template: ENTITIES_TEMPLATE })).json() as Promise<HaEntity[]>,
    /** Immagine di una camera come data URL. */
    image: async (entity: string) => {
      const response = await request(`camera_proxy/${entity}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      return `data:${response.headers.get('content-type')};base64,${bytes.toString('base64')}`;
    },
    /** Servizio che risponde con dei dati (es. le voci di una lista). */
    query: async ({ service, data }: ServiceCall) => {
      const path = `services/${service.replace('.', '/')}?return_response`;
      const { service_response } = (await (await request(path, data)).json()) as {
        service_response: Record<string, unknown>;
      };
      return service_response;
    },
    /** Chiede all'integrazione di rileggere adesso, senza aspettare il suo giro. */
    update: async (entity: string) => {
      await request('services/homeassistant/update_entity', { entity_id: entity });
    },
    failures: () =>
      ask<HaFailure[]>(`${baseUrl.replace(/^http/, 'ws')}/api/websocket`, token, 'system_log/list'),
    call: async ({ service, data }: ServiceCall) => {
      await request(`services/${service.replace('.', '/')}`, data, CALL_TIMEOUT_MS);
    },
  };
}
