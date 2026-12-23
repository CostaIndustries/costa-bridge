// Musica: Spotify sugli Echo, uno alla volta o tutti insieme (`docs` del sito: casa-spotify.md).
// Un solo flusso: Alexa avvia, su qualunque Echo o gruppo; da lì in poi comanda Spotify.
import type { BridgeDevice } from './devices.ts';
import type { Job, ServiceCall } from './sender.ts';

const RECENT_MS = 3000;

export interface Target {
  name: string;
  device: string;
  group: boolean;
  online: boolean;
}

const isGroup = (speaker: BridgeDevice) => speaker.info.Modello === 'Speaker Group';

/** Dove si può suonare: gli Echo di casa, i gruppi prima. */
export function musicTargets(speakers: BridgeDevice[]): Target[] {
  return speakers
    .map(speaker => ({
      name: speaker.name,
      device: speaker.id,
      group: isGroup(speaker),
      online: speaker.state.online,
    }))
    .sort((a, b) => Number(b.group) - Number(a.group));
}

const playing = ({ state }: BridgeDevice) => state.values.player === 'playing';

/**
 * Il volume vero. Quello di Spotify all'avvio è vecchio e sui gruppi resta a metà strada: vale quello
 * dell'Echo che sta suonando, se è uno di casa.
 */
export function musicVolume({ state }: BridgeDevice, speakers: BridgeDevice[]) {
  const speaker = speakers.find(({ name }) => name === state.values.source);
  return speaker?.state.values.volume ?? state.values.volume ?? null;
}

/** Lo stato si è letto adesso, non fino a 10 s fa: solo così «è già in pausa» è una certezza. */
const recent = ({ readAt }: BridgeDevice) => !!readAt && Date.now() - readAt < RECENT_MS;

/** Un altro brano, oppure lo stesso ricominciato. */
const restarted = (before: BridgeDevice) => (now: BridgeDevice) => {
  const [old, current] = [before.playback, now.playback];
  if (!current?.track) return false;
  return (
    current.track !== old?.track ||
    (current.position !== null && (current.position <= 3 || current.position < (old.position ?? 0)))
  );
};

/** Comando di Home Assistant sul lettore Spotify. */
const caller =
  (music: BridgeDevice) =>
  (service: string, data: Record<string, unknown> = {}): ServiceCall => ({
    service: `media_player.${service}`,
    data: { entity_id: music.entities.main, ...data },
  });

/**
 * Lo spostamento fatto da Spotify non si usa: riesce subito a parole, ma la musica può tornare
 * sull'altoparlante di prima. Alexa inoltre avvia anche gli Echo che Spotify non elenca.
 */
function playPlan(
  music: BridgeDevice,
  { target, title }: Record<string, unknown>,
  speakers: BridgeDevice[]
): Partial<Job> {
  const speaker = speakers.find(({ name }) => name === target);
  if (!speaker) throw new Error('altoparlante sconosciuto');
  // Un gruppo non riceve frasi: la dice uno qualunque degli Echo.
  const voice = isGroup(speaker)
    ? speakers.find(item => !isGroup(item) && item.state.online)
    : speaker;
  if (!voice) throw new Error('nessun Echo collegato');
  const there = (now: BridgeDevice) => now.state.values.source === target && playing(now);
  const fresh = restarted(music);
  // Una volta visto l'avvio basta che la musica resti lì: alla lettura dopo il brano è già avanti.
  let started = !there(music);
  return {
    steps: [
      {
        service: 'alexa_devices.send_text_command',
        // Il posto si dice sempre: senza, un Echo che sta suonando in un gruppo riparte su tutto il gruppo.
        data: {
          device_id: voice.id,
          text_command: `riproduci ${title} da Spotify su ${target}`,
        },
      },
    ],
    // Che cosa ha capito Alexa non si sa: si verifica che qualcosa sia partito, e dove.
    reached: now => {
      if (!there(now)) return false;
      started ||= fresh(now);
      return started;
    },
  };
}

/** Passi e verifica, decisi quando tocca al comando: quelli prima di lui hanno cambiato lo stato. */
function plan(
  music: BridgeDevice,
  action: string,
  clean: Record<string, unknown>,
  speakers: () => BridgeDevice[]
): Partial<Job> {
  const call = caller(music);
  if (action === 'play') return playPlan(music, clean, speakers());
  if (action === 'set_volume') {
    const close = (volume: unknown) => Math.abs(Number(volume) - Number(clean.value)) <= 2;
    return {
      steps: [call('volume_set', { volume_level: Number(clean.value) / 100 })],
      // Basta uno dei due: ognuno, a turno, arriva in ritardo.
      reached: now => close(now.state.values.volume) || close(musicVolume(now, speakers())),
    };
  }
  // Spotify rifiuta una pausa a musica ferma e una ripresa a musica in corso: si evita se è certo.
  const already = recent(music) && playing(music) === (clean.command === 'play');
  switch (clean.command) {
    case 'pause':
      return { steps: already ? [] : [call('media_pause')], reached: now => !playing(now) };
    case 'play':
      return { steps: already ? [] : [call('media_play')], reached: playing };
    case 'next':
      return {
        steps: [call('media_next_track')],
        reached: now => !!now.playback?.track && now.playback.track !== music.playback?.track,
      };
    default:
      return { steps: [call('media_previous_track')], reached: restarted(music) };
  }
}

export function musicJob(
  music: BridgeDevice,
  action: string,
  clean: Record<string, unknown>,
  speakers: () => BridgeDevice[]
): Job {
  if (action === 'play') {
    const target = musicTargets(speakers()).find(({ name }) => name === clean.target);
    if (!target) throw new Error('altoparlante sconosciuto');
    if (!target.online) throw new Error('questo Echo non è collegato');
  }
  const skip = clean.command === 'next' || clean.command === 'previous';
  return {
    device: music.id,
    // Di due volumi vale l'ultimo, come di pausa e ripresa; i salti si fanno tutti.
    lane: skip ? null : `${music.id}:${action}`,
    queue: music.id,
    steps: [],
    reached: null,
    plan: now => plan(now, action, clean, speakers),
    verify: 'musicVerifyMs',
    repeatable: !skip,
    maxRetries: action === 'play' ? 2 : 1,
    // Un avvio può tornare sul dispositivo di prima: vale solo se regge per due letture vere.
    careful: action === 'play',
  };
}

/** Alexa cerca per nome e può sbagliare playlist: si dice solo se il nome di quella partita si sa. */
export function wrongPlaylist(
  { state }: BridgeDevice,
  { playlist }: Record<string, unknown>
): string | undefined {
  const started = state.values.playlist;
  if (typeof playlist !== 'string' || !started || started === playlist.trim()) return undefined;
  return `È partita un’altra playlist: ${started}`;
}

/** Perché un comando non è riuscito, da ciò che si legge dopo. */
export function musicFailure(
  music: BridgeDevice,
  action: string,
  params: Record<string, unknown>
): string {
  if (!music.state.online) return 'Home Assistant non raggiunge Spotify';
  const { source } = music.state.values;
  if (action === 'play') {
    if (!playing(music)) return `${params.target} non ha iniziato a suonare`;
    if (source !== params.target) return `La musica sta suonando su ${source}`;
    return `${params.target} suona ancora quello di prima`;
  }
  if (!source) return 'Nessuna riproduzione attiva su Spotify';
  if (action === 'set_volume') return `${source} non ha cambiato volume`;
  return `${source} non ha risposto`;
}
