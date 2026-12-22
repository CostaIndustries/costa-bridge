// Indirizzi pubblici di casa (IPv4 e IPv6): il sito li confronta con quello del telefono.
import { get } from 'node:https';

function publicIp(family: 4 | 6): Promise<string | null> {
  return new Promise(resolve => {
    const request = get(
      'https://www.cloudflare.com/cdn-cgi/trace',
      { family, timeout: 5000 },
      response => {
        let text = '';
        response.on('data', chunk => (text += chunk));
        response.on('end', () => resolve(/^ip=(.+)$/m.exec(text)?.[1] ?? null));
      }
    );
    // Una famiglia di indirizzi può mancare del tutto sulla linea di casa.
    request.on('error', () => resolve(null));
    request.on('timeout', () => request.destroy(new Error('timeout')));
  });
}

export async function publicIps(): Promise<string[]> {
  const found = await Promise.all([publicIp(4), publicIp(6)]);
  return found.filter((ip): ip is string => ip !== null);
}
