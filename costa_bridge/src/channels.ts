// Chi riceve davvero una richiesta, e con quali limiti. Tutti i comandi passano da `sender.ts`; qui
// sta ciò che vale per un servizio intero e non per un solo dispositivo.
import type { BridgeDevice } from './devices.ts';
import type { ServiceCall } from './sender.ts';

/** Un errore scritto da Home Assistant nel proprio registro (`system_log/list`). */
export interface HaFailure {
  name: string;
  message: string[];
  exception: string;
  /** Secondi: l'ultima volta che è comparso. */
  timestamp: number;
}

export interface AmazonTiming {
  /** Distanza fra due richieste ad Amazon; raddoppia a ogni rifiuto, fino a `amazonMaxGapMs`. */
  amazonGapMs: number;
  amazonMaxGapMs: number;
  /** Senza rifiuti per questo tempo la distanza torna quella di base. */
  amazonCalmMs: number;
  /** I passi di uno stesso comando entro questo tempo fanno una richiesta sola: l'integrazione li
   *  unisce (0,3 s). */
  amazonJoinMs: number;
  /** Quando un rifiuto è di certo nel registro: l'integrazione ritenta dopo 2 e 5 s, poi lo scrive. */
  amazonCheckMs: number;
  /** Quanto prima di `amazonCheckMs` può essere comparso. */
  amazonSpreadMs: number;
}

export const AMAZON_TIMING: AmazonTiming = {
  amazonGapMs: 4000,
  amazonMaxGapMs: 16_000,
  amazonCalmMs: 60_000,
  amazonJoinMs: 100,
  amazonCheckMs: 10_500,
  amazonSpreadMs: 3500,
};

/** Una richiesta partita: dice se è stata rifiutata, `null` se non si riesce a saperlo. */
export interface Request {
  refused: Promise<boolean | null>;
}

// Il volume di un Echo passa dalla stessa porta di suoni e frasi; pausa e «non disturbare» no.
const ECHO_SERVICES = [
  'media_player.volume_set',
  'media_player.volume_mute',
  'media_player.media_stop',
];

export function usesAmazon({ service }: ServiceCall, device?: BridgeDevice): boolean {
  return (
    service.startsWith('alexa_devices.') ||
    service === 'notify.send_message' ||
    (device?.kind === 'speaker' && ECHO_SERVICES.includes(service))
  );
}

/**
 * Amazon rifiuta le richieste ravvicinate (HTTP 429), ma Home Assistant risponde «ok» prima di
 * inviarle: il rifiuto si legge solo nel suo registro. Il limite non è dichiarato e varia, quindi
 * la distanza si allarga quando arriva un rifiuto.
 */
export function amazonChannel(
  failures: () => Promise<HaFailure[]>,
  time: AmazonTiming,
  note: (kind: string, data: Record<string, unknown>) => void
) {
  let gap = time.amazonGapMs;
  let openedAt = -Infinity;
  let openedBy: object | undefined;
  let line: Promise<unknown> = Promise.resolve();
  let refusedAt = -Infinity;
  let request: Request = { refused: Promise.resolve(false) };

  async function check(sentAt: number): Promise<boolean | null> {
    await new Promise(resolve => setTimeout(resolve, time.amazonCheckMs));
    try {
      const refused = (await failures()).some(({ name, message, exception, timestamp }) => {
        const age = timestamp * 1000 - sentAt;
        return (
          name === 'aioamazondevices' &&
          message.some(text => text.startsWith('Failed to send batch')) &&
          /Too Many Requests/.test(exception) &&
          age >= time.amazonCheckMs - time.amazonSpreadMs &&
          age <= time.amazonCheckMs
        );
      });
      if (refused) {
        refusedAt = Date.now();
        gap = Math.min(gap * 2, time.amazonMaxGapMs);
        note('refused', { gap });
        console.error(`HOME_BRIDGE_DEGRADED step=amazon rifiuto=429 distanza=${gap}`);
      }
      return refused;
    } catch (error) {
      note('check_failed', { error: (error as Error).message });
      console.error('HOME_BRIDGE_DEGRADED step=amazon', (error as Error).message);
      return null;
    }
  }

  /** Millisecondi prima della prossima richiesta. */
  function wait(): number {
    const now = Date.now();
    if (now - refusedAt >= time.amazonCalmMs) gap = time.amazonGapMs;
    return Math.max(0, openedAt + gap - now);
  }

  /**
   * In fila, uno alla volta e in ordine d'arrivo. Da chiamare subito prima dell'invio; `null` se
   * intanto il comando non serve più (`wanted`), e allora non consuma il turno.
   */
  return function enter(owner: object, wanted: () => boolean): Promise<Request | null> {
    if (owner === openedBy && Date.now() - openedAt <= time.amazonJoinMs) {
      return Promise.resolve(request);
    }
    const turn = line.then(async () => {
      for (let ms = wait(); ms > 0 && wanted(); ms = wait()) {
        await new Promise(resolve => setTimeout(resolve, ms));
      }
      if (!wanted()) return null;
      openedAt = Date.now();
      openedBy = owner;
      request = { refused: check(openedAt) };
      return request;
    });
    line = turn;
    return turn;
  };
}
