// L'unico punto da cui parte un comando verso un dispositivo. Per ogni comando: un solo invio in
// volo, pause fra un invio e l'altro, verifica rileggendo lo stato, nuovi tentativi. I limiti di un
// servizio intero (Amazon) stanno in `channels.ts`.
import {
  AMAZON_TIMING,
  amazonChannel,
  travelsAlone,
  usesAmazon,
  type AmazonTiming,
  type HaFailure,
  type Request,
} from './channels.ts';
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
  /**
   * Il dispositivo riporta il nuovo stato solo dopo minuti: si aspetta al massimo così, senza
   * ripetere l'invio, che nel frattempo è già arrivato.
   */
  slowMs?: number;
  /** Comandi con la stessa coda partono uno alla volta, ognuno dopo l'esito del precedente. */
  queue?: string;
  /** Passi e verifica decisi a ogni tentativo, sullo stato appena riletto. */
  plan?(device: BridgeDevice): Partial<Job>;
  /** Quale attesa di `Timing` vale per la verifica: di norma `verifyMs`. */
  verify?: 'verifyMs' | 'musicVerifyMs';
  /** Meno tentativi di quelli previsti da `Timing.retryMs`. */
  maxRetries?: number;
  /** Il comando non serve più (es. luce spenta da altri): si smette senza insistere. */
  obsolete?(device: BridgeDevice): boolean;
  /** Due comandi uguali in attesa di partire valgono uno: chi ripreme non lo vuole due volte. */
  same?: string;
  /** Il servizio ha rifiutato il comando anche dopo i nuovi invii. */
  onRefused?(): void;
  /** Unisce questo comando a quello precedente della stessa corsia, non ancora concluso. */
  merge?(previous: Job): Job;
}

export type Confirmed = boolean | null;

export interface Timing extends AmazonTiming {
  /** Pausa fra due invii alla stessa lampada. Misurato: sotto 0,1 s perde il colore, da 1,9 s no. */
  gapMs: number;
  /** Tra una lettura e l'altra durante la verifica. */
  pollMs: number;
  carefulPollMs: number;
  slowPollMs: number;
  /** Quanto si aspetta che lo stato rifletta il comando. */
  verifyMs: number;
  /** Spotify aggiorna in 1-2 s; se tarda, Home Assistant rilegge al più ogni 10. */
  musicVerifyMs: number;
  /** Distanza minima fra due letture perché la seconda confermi la prima (dove c'è `readAt`). */
  settleMs: number;
  /** Attese prima dei nuovi tentativi: la loro lunghezza ne fissa il numero. */
  retryMs: number[];
  /** Oltre, non si comincia un altro tentativo: chi ha cambiato la luce altrove ha ragione. */
  giveUpMs: number;
}

export const TIMING: Timing = {
  ...AMAZON_TIMING,
  gapMs: 3000,
  pollMs: 500,
  carefulPollMs: 2000,
  slowPollMs: 5000,
  verifyMs: 8000,
  musicVerifyMs: 25_000,
  settleMs: 5000,
  retryMs: [3000, 8000, 15_000],
  giveUpMs: 120_000,
};

interface Entry {
  job: Job;
  /** Cambia quando arriva un comando più nuovo: quello in corso ricomincia con i valori nuovi. */
  version: number;
  wake: () => void;
  outcome: Promise<Confirmed>;
  /** Aspetta il turno del suo servizio. */
  queued: boolean;
  /** L'ultima richiesta ad Amazon di questo comando. */
  request?: Request;
}

interface Options {
  call(call: ServiceCall): Promise<void>;
  /** Ultimo stato noto, senza rileggere. */
  known(device: string): BridgeDevice | undefined;
  /** Stato appena riletto da Home Assistant. */
  read(device: string): Promise<BridgeDevice | undefined>;
  /** Errori recenti di Home Assistant: è l'unico posto dove si leggono i rifiuti di Amazon. */
  failures(): Promise<HaFailure[]>;
  timing?: Partial<Timing>;
  /** Annota ogni passo: comando, invii, letture, esito. */
  trace?: Trace;
}

export function createSender({ call, known, read, failures, timing, trace = () => {} }: Options) {
  const time = { ...TIMING, ...timing };
  const active = new Map<string, Entry>();
  const lastSent = new Map<string, number>();
  const queues = new Map<string, Promise<unknown>>();
  const waiting = new Set<Entry>();
  const amazon = amazonChannel(failures, time, (kind, data) => trace('amazon', kind, data));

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

  /** Aspetta il turno verso il servizio. `false` se intanto è arrivato un comando più nuovo. */
  async function admitted(entry: Entry, step: ServiceCall, fresh: () => boolean): Promise<boolean> {
    if (!usesAmazon(step, known(entry.job.device))) return true;
    const since = Date.now();
    entry.queued = true;
    const request = await amazon(travelsAlone(step));
    entry.queued = false;
    if (!fresh()) return false;
    const waited = Date.now() - since;
    if (waited >= time.amazonJoinMs) trace(entry.job.device, 'queued', { ms: waited });
    entry.request = request;
    return true;
  }

  /** Invia i passi in ordine. `false` se uno fallisce: i successivi non partono. */
  async function transmit(entry: Entry, fresh: () => boolean): Promise<boolean> {
    const { job } = entry;
    entry.request = undefined;
    for (const step of job.steps) {
      if (job.careful) {
        // La pausa vale anche fra due comandi diversi, quindi un comando nuovo non la accorcia.
        const wait = (lastSent.get(job.device) ?? 0) + time.gapMs - Date.now();
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
        if (!fresh()) return false;
      }
      if (obsolete(job)) return false;
      if (!(await admitted(entry, step, fresh))) return false;
      waiting.delete(entry);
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

  function verify(entry: Entry, fresh: () => boolean): Promise<Confirmed> {
    const { reached, careful } = entry.job;
    return reached ? reads(entry, fresh, reached, careful ? 2 : 1) : Promise.resolve(null);
  }

  /** Rilegge finché `reached` vale per `needed` letture di seguito, o finché scade l'attesa. */
  async function reads(
    entry: Entry,
    fresh: () => boolean,
    reached: (device: BridgeDevice) => boolean,
    needed: number
  ): Promise<Confirmed> {
    const { job } = entry;
    const started = Date.now();
    let good = 0;
    let countedAt = -Infinity;
    for (;;) {
      try {
        const device = await read(job.device);
        // Stato presunto da Home Assistant: non prova nulla.
        if (!device || device.assumed) return null;
        const { readAt } = device;
        if (!device.state.online || !reached(device)) good = 0;
        // La stessa lettura rivista, o una troppo vicina, non aggiunge nulla.
        else if (!readAt || good === 0 || readAt - countedAt >= time.settleMs) {
          good++;
          countedAt = readAt ?? -Infinity;
        }
        trace(job.device, 'read', {
          good,
          light: device.light,
          playback: device.playback,
          readAt,
          ...device.state,
        });
      } catch (error) {
        degraded('verify', job, error);
        good = 0;
      }
      if (good >= needed) return true;
      if (
        !fresh() ||
        (good === 0 && Date.now() - started >= (job.slowMs ?? time[job.verify ?? 'verifyMs']))
      )
        return false;
      await pause(
        entry,
        job.slowMs ? time.slowPollMs : needed > 1 ? time.carefulPollMs : time.pollMs
      );
      if (!fresh()) return false;
    }
  }

  /** Completa il lavoro sullo stato di adesso. `false` se non si può nemmeno inviare. */
  async function prepare(entry: Entry): Promise<boolean> {
    const { job, version } = entry;
    if (!job.plan) return true;
    try {
      const device = await read(job.device);
      if (!device) throw new Error('dispositivo non trovato');
      if (entry.version === version) entry.job = { ...job, ...job.plan(device) };
      return true;
    } catch (error) {
      degraded('plan', job, error);
      return false;
    }
  }

  /** Aspetta il proprio turno nella coda del lavoro, se ne ha una. */
  function inTurn(entry: Entry): Promise<Confirmed> {
    const { queue } = entry.job;
    if (!queue) return run(entry);
    const turn = (queues.get(queue) ?? Promise.resolve()).then(() => run(entry));
    queues.set(queue, turn);
    return turn;
  }

  async function run(entry: Entry): Promise<Confirmed> {
    let version = -1;
    let attempt = 0;
    let started = 0;
    let refusals = 0;
    const fresh = () => version === entry.version;
    for (;;) {
      if (!fresh()) {
        version = entry.version;
        attempt = 0;
        started = Date.now();
        refusals = 0;
      }
      const ready = await prepare(entry);
      if (!fresh()) continue;
      const sent = ready && (await transmit(entry, fresh));
      if (!fresh()) continue;
      if (obsolete(entry.job)) return null;
      const confirmed = sent && (await verify(entry, fresh));
      if (!fresh()) continue;
      if (obsolete(entry.job)) return null;
      // Un comando rifiutato non è mai stato eseguito: si può rimandare anche un annuncio.
      if (sent && confirmed !== true && (await entry.request?.refused)) {
        if (!fresh()) continue;
        if (++refusals > time.amazonRetries) {
          entry.job.onRefused?.();
          return false;
        }
        trace(entry.job.device, 'retry', { refused: refusals });
        continue;
      }
      if (!fresh()) continue;
      const wait = attempt < (entry.job.maxRetries ?? Infinity) ? time.retryMs[attempt] : undefined;
      attempt++;
      if (
        confirmed !== false ||
        !entry.job.repeatable ||
        !!entry.job.slowMs ||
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
      const current = job.lane === null ? undefined : active.get(job.lane);
      trace(job.device, 'command', { lane: job.lane, steps: job.steps, replaces: !!current });
      if (current) {
        current.job = job.merge ? job.merge(current.job) : job;
        current.version++;
        current.wake();
        return current.outcome;
      }
      const twin = [...waiting].find(entry => job.same && entry.job.same === job.same);
      if (twin) {
        // Anche chi ha ripremuto deve sapere del rifiuto.
        const { onRefused } = twin.job;
        twin.job.onRefused = () => {
          onRefused?.();
          job.onRefused?.();
        };
        return twin.outcome;
      }
      const entry: Entry = {
        job,
        version: 0,
        wake: () => {},
        outcome: Promise.resolve(null),
        queued: false,
      };
      waiting.add(entry);
      if (job.lane !== null) active.set(job.lane, entry);
      entry.outcome = inTurn(entry).then(confirmed => {
        waiting.delete(entry);
        if (job.lane !== null) active.delete(job.lane);
        trace(job.device, 'outcome', { confirmed, ms: Date.now() - started });
        return confirmed;
      });
      return entry.outcome;
    },

    /** Un comando del dispositivo aspetta il turno del suo servizio. */
    queued: (device: string) =>
      [...waiting].some(entry => entry.queued && entry.job.device === device),

    /** Una lampada con un comando in corso non va toccata dagli automatismi. */
    busy: (lane: string) => active.has(lane),
  };
}
