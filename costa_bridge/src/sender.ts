// L'unico punto da cui parte un comando verso un dispositivo. Per ogni comando: un solo invio in
// volo, pause fra un invio e l'altro, verifica rileggendo lo stato, nuovi tentativi.
import type { BridgeDevice } from './devices.ts';
import type { Trace } from './trace.ts';

export interface ServiceCall {
  service: string;
  data: Record<string, unknown>;
}

export interface Job {
  device: string;
  /**
   * Comandi che si sostituiscono a vicenda (due volumi, due regolazioni della stessa lampada):
   * vale l'ultimo. `null` se vanno eseguiti tutti (annunci, brano successivo).
   */
  lane: string | null;
  steps: ServiceCall[];
  /** Riconosce nello stato letto l'effetto del comando; `null` se il dispositivo non lo riporta. */
  reached: ((device: BridgeDevice) => boolean) | null;
  /** Ripeterlo non cambia il risultato: si può ritentare. */
  repeatable: boolean;
  /** Lampada: pause lunghe e stato che deve restare giusto per due letture. */
  careful: boolean;
  /** Il comando non serve più (es. luce spenta da altri): si smette senza insistere. */
  obsolete?(device: BridgeDevice): boolean;
  /** Unisce questo comando a quello precedente della stessa corsia, non ancora concluso. */
  merge?(previous: Job): Job;
}

export type Confirmed = boolean | null;
export type Delivery = 'applying' | 'confirmed' | 'failed' | 'unverifiable';

export interface Timing {
  /** Pausa fra due invii alla stessa lampada. Misurato: sotto 0,1 s perde il colore, da 1,9 s no. */
  gapMs: number;
  /** Tra una lettura e l'altra durante la verifica. */
  pollMs: number;
  carefulPollMs: number;
  /** Quanto si aspetta che lo stato rifletta il comando. */
  verifyMs: number;
  /** Attese prima dei nuovi tentativi: la loro lunghezza ne fissa il numero. */
  retryMs: number[];
  /** Oltre, non si comincia un altro tentativo: chi ha cambiato la luce altrove ha ragione. */
  giveUpMs: number;
}

export const TIMING: Timing = {
  gapMs: 3000,
  pollMs: 500,
  carefulPollMs: 2000,
  verifyMs: 8000,
  retryMs: [3000, 8000, 15_000],
  giveUpMs: 120_000,
};

interface Entry {
  job: Job;
  /** Cambia quando arriva un comando più nuovo: quello in corso ricomincia con i valori nuovi. */
  version: number;
  wake: () => void;
  outcome: Promise<Confirmed>;
}

interface Options {
  call(call: ServiceCall): Promise<void>;
  /** Ultimo stato noto, senza rileggere. */
  known(device: string): BridgeDevice | undefined;
  /** Stato appena riletto da Home Assistant. */
  read(device: string): Promise<BridgeDevice | undefined>;
  timing?: Partial<Timing>;
  /** Annota ogni passo: comando, invii, letture, esito. */
  trace?: Trace;
}

export function createSender({ call, known, read, timing, trace = () => {} }: Options) {
  const time = { ...TIMING, ...timing };
  const active = new Map<string, Entry>();
  const lastSent = new Map<string, number>();
  const deliveries = new Map<string, Delivery>();

  const obsolete = ({ device, obsolete }: Job) => {
    const current = known(device);
    return !!current && !!obsolete?.(current);
  };

  const degraded = (step: string, job: Job, error: unknown) => {
    trace(job.device, `${step}_failed`, { error: (error as Error).message });
    console.error(
      `HOME_BRIDGE_DEGRADED step=${step} device=${job.device}`,
      (error as Error).message
    );
  };

  /** Attesa che finisce prima se arriva un comando più nuovo. */
  const pause = (entry: Entry, ms: number) =>
    new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      entry.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  /** Invia i passi in ordine. `false` se uno fallisce: i successivi non partono. */
  async function transmit(entry: Entry, fresh: () => boolean): Promise<boolean> {
    const { job } = entry;
    for (const step of job.steps) {
      if (job.careful) {
        // La pausa vale anche fra due comandi diversi, quindi un comando nuovo non la accorcia.
        const wait = (lastSent.get(job.device) ?? 0) + time.gapMs - Date.now();
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
        if (!fresh()) return false;
      }
      if (obsolete(job)) return false;
      const sentAt = Date.now();
      trace(job.device, 'sent', { ...step });
      try {
        await call(step);
        trace(job.device, 'accepted', { ms: Date.now() - sentAt });
      } catch (error) {
        degraded('command', job, error);
        return false;
      } finally {
        lastSent.set(job.device, Date.now());
      }
      if (!fresh()) return false;
    }
    return true;
  }

  async function verify(entry: Entry, fresh: () => boolean): Promise<Confirmed> {
    const { job } = entry;
    if (!job.reached) return null;
    const started = Date.now();
    const needed = job.careful ? 2 : 1;
    let good = 0;
    for (;;) {
      try {
        const device = await read(job.device);
        // Stato presunto da Home Assistant: non prova nulla.
        if (!device || device.assumed) return null;
        good = device.state.online && job.reached(device) ? good + 1 : 0;
        trace(job.device, 'read', { good, light: device.light, ...device.state });
      } catch (error) {
        degraded('verify', job, error);
        good = 0;
      }
      if (good >= needed) return true;
      if (!fresh() || (good === 0 && Date.now() - started >= time.verifyMs)) return false;
      await pause(entry, job.careful ? time.carefulPollMs : time.pollMs);
      if (!fresh()) return false;
    }
  }

  async function run(entry: Entry): Promise<Confirmed> {
    let version = -1;
    let attempt = 0;
    let started = 0;
    const fresh = () => version === entry.version;
    for (;;) {
      if (!fresh()) {
        version = entry.version;
        attempt = 0;
        started = Date.now();
      }
      const sent = await transmit(entry, fresh);
      if (!fresh()) continue;
      if (obsolete(entry.job)) return null;
      const confirmed = sent && (await verify(entry, fresh));
      if (!fresh()) continue;
      if (obsolete(entry.job)) return null;
      const wait = time.retryMs[attempt++];
      if (
        confirmed !== false ||
        !entry.job.repeatable ||
        wait === undefined ||
        Date.now() - started + wait > time.giveUpMs
      ) {
        return confirmed;
      }
      trace(entry.job.device, 'retry', { attempt: attempt + 1, afterMs: wait });
      await pause(entry, wait);
    }
  }

  return {
    /** Porta il dispositivo allo stato chiesto. Non fallisce mai: l'esito dice com'è andata. */
    send(job: Job): Promise<Confirmed> {
      const started = Date.now();
      deliveries.set(job.device, 'applying');
      const current = job.lane === null ? undefined : active.get(job.lane);
      trace(job.device, 'command', { lane: job.lane, steps: job.steps, replaces: !!current });
      if (current) {
        current.job = job.merge ? job.merge(current.job) : job;
        current.version++;
        current.wake();
        return current.outcome;
      }
      const entry: Entry = { job, version: 0, wake: () => {}, outcome: Promise.resolve(null) };
      if (job.lane !== null) active.set(job.lane, entry);
      entry.outcome = run(entry).then(confirmed => {
        if (job.lane !== null) active.delete(job.lane);
        deliveries.set(
          job.device,
          confirmed === null ? 'unverifiable' : confirmed ? 'confirmed' : 'failed'
        );
        trace(job.device, 'outcome', { confirmed, ms: Date.now() - started });
        return confirmed;
      });
      return entry.outcome;
    },

    /** Una lampada con un comando in corso non va toccata dagli automatismi. */
    busy: (lane: string) => active.has(lane),

    delivery: (device: string) => deliveries.get(device),
  };
}
