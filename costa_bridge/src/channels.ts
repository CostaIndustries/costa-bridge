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
  /** Nuovi invii di un comando rifiutato. */
  amazonRetries: number;
  /** Distanza fra due richieste ad Amazon; raddoppia a ogni rifiuto, fino a `amazonMaxGapMs`. */
  amazonGapMs: number;
  amazonMaxGapMs: number;
  /** Senza rifiuti per questo tempo la distanza torna quella di base. */
  amazonCalmMs: number;
  /** Chi arriva entro questo tempo dalla partenza sale ancora: l'integrazione unisce per 0,3 s. */
  amazonJoinMs: number;
  /** Quando un rifiuto è di certo nel registro: l'integrazione ritenta dopo 2 e 5 s, poi lo scrive. */
  amazonCheckMs: number;
  /** Quanto prima di `amazonCheckMs` può essere comparso. */
  amazonSpreadMs: number;
}

export const AMAZON_TIMING: AmazonTiming = {
  amazonRetries: 3,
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

interface Turn {
  alone: boolean;
  /** `Infinity` finché non parte. */
  openedAt: number;
  request: Promise<Request>;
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

// Come nelle routine dell'app Alexa, dove possono stare solo in fondo: viaggiano da soli.
const ALONE = ['alexa_devices.send_text_command', 'alexa_devices.send_info_skill'];

export const travelsAlone = ({ service }: ServiceCall) => ALONE.includes(service);

/**
 * Amazon rifiuta (HTTP 429) quando le richieste sono tante nell'ultimo minuto. Misurato il
 * 23/12/2026 su 121: fino a 3 nel minuto prima 2 rifiuti su 88, da 4 in su 10 su 33; la distanza
 * fra due richieste conta poco. Perciò chi aspetta il turno parte insieme, in una richiesta sola.
 *
 * Home Assistant risponde «ok» prima di inviarle: il rifiuto si legge solo nel suo registro.
 */
export function amazonChannel(
  failures: () => Promise<HaFailure[]>,
  time: AmazonTiming,
  note: (kind: string, data: Record<string, unknown>) => void
) {
  let gap = time.amazonGapMs;
  let openedAt = -Infinity;
  let refusedAt = -Infinity;
  let last: Turn | undefined;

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

  async function open(turn: Turn, before?: Turn): Promise<Request> {
    await before?.request;
    for (let ms = wait(); ms > 0; ms = wait()) {
      await new Promise(resolve => setTimeout(resolve, ms));
    }
    openedAt = turn.openedAt = Date.now();
    return { refused: check(openedAt) };
  }

  /**
   * Aspetta il prossimo turno e sale con gli altri che lo aspettano; con `alone` ne prende uno suo.
   * Da chiamare subito prima dell'invio: l'ordine d'arrivo si conserva.
   */
  return function enter(alone: boolean): Promise<Request> {
    const boarding = last && Date.now() - last.openedAt <= time.amazonJoinMs;
    if (last && boarding && !alone && !last.alone) return last.request;
    const turn = { alone, openedAt: Infinity } as Turn;
    turn.request = open(turn, last);
    last = turn;
    return turn.request;
  };
}
