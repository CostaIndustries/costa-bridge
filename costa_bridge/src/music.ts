// Musica: Spotify sugli Echo, uno alla volta o tutti insieme (`docs` del sito: casa-spotify.md).
// Due strade: Spotify diretto, per i dispositivi che Spotify vede; una frase ad Alexa per gli altri.
import type { BridgeDevice } from './devices.ts';
import type { Job, ServiceCall } from './sender.ts';

export type Via = 'spotify' | 'alexa';

export interface Target {
  name: string;
  via: Via;
  /** Assente per ciò che non è un Echo (telefono, computer). */
  device?: string;
  group: boolean;
  online: boolean;
}

const isGroup = (speaker: BridgeDevice) => speaker.info.Modello === 'Speaker Group';

const visible = (music: BridgeDevice) =>
  String(music.state.values.sources ?? '')
    .split('|')
    .filter(Boolean);

/** Dove si può suonare: gli Echo di casa e gli altri dispositivi che Spotify vede. I gruppi prima. */
export function musicTargets(music: BridgeDevice, speakers: BridgeDevice[]): Target[] {
  const seen = visible(music);
  const echoes = speakers.map(speaker => ({
    name: speaker.name,
    via: seen.includes(speaker.name) ? ('spotify' as const) : ('alexa' as const),
    device: speaker.id,
    group: isGroup(speaker),
    online: speaker.state.online,
  }));
  const others = seen
    .filter(name => !speakers.some(speaker => speaker.name === name))
    .map(name => ({ name, via: 'spotify' as const, group: false, online: true }));
  return [...echoes, ...others].sort((a, b) => Number(b.group) - Number(a.group));
}

const playing = ({ state }: BridgeDevice) => state.values.player === 'playing';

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

function playPlan(
  music: BridgeDevice,
  { target, uri, title }: Record<string, unknown>,
  speakers: BridgeDevice[]
): Partial<Job> {
  const call = caller(music);
  const there = (now: BridgeDevice) => now.state.values.source === target && playing(now);

  if (visible(music).includes(String(target))) {
    const steps: ServiceCall[] = [];
    // Sempre prima il dispositivo: senza una riproduzione attiva ne verrebbe scelto uno a caso.
    if (music.state.values.source !== target) steps.push(call('select_source', { source: target }));
    if (uri) {
      steps.push(
        call('play_media', { media_content_type: String(uri).split(':')[1], media_content_id: uri })
      );
    } else if (!playing(music)) steps.push(call('media_play'));
    const track = String(uri).startsWith('spotify:track:');
    const fresh = restarted(music);
    return {
      steps,
      reached: now => there(now) && (!uri || (track ? now.playback?.track === uri : fresh(now))),
    };
  }

  const speaker = speakers.find(({ name }) => name === target);
  if (!speaker) throw new Error('altoparlante sconosciuto');
  // Un gruppo non riceve frasi: la dice uno qualunque degli Echo.
  const voice = isGroup(speaker)
    ? speakers.find(item => !isGroup(item) && item.state.online)
    : speaker;
  if (!voice) throw new Error('nessun Echo collegato');
  const where = isGroup(speaker) ? ` su ${target}` : '';
  const elsewhere = !there(music);
  const fresh = restarted(music);
  return {
    steps: [
      {
        service: 'alexa_devices.send_text_command',
        data: { device_id: voice.id, text_command: `riproduci ${title} da Spotify${where}` },
      },
    ],
    // Che cosa ha capito Alexa non si sa: si verifica che qualcosa sia partito, e dove.
    reached: now => there(now) && (elsewhere || fresh(now)),
  };
}

/** Passi e verifica, decisi quando tocca al comando: quelli prima di lui hanno cambiato lo stato. */
function plan(
  music: BridgeDevice,
  action: string,
  clean: Record<string, unknown>,
  speakers: BridgeDevice[]
): Partial<Job> {
  const call = caller(music);
  if (action === 'play') return playPlan(music, clean, speakers);
  if (action === 'set_volume') {
    return {
      steps: [call('volume_set', { volume_level: Number(clean.value) / 100 })],
      reached: ({ state }) => Math.abs(Number(state.values.volume) - Number(clean.value)) <= 2,
    };
  }
  switch (clean.command) {
    // Spotify rifiuta una pausa a musica ferma e una ripresa a musica in corso.
    case 'pause':
      return { steps: playing(music) ? [call('media_pause')] : [], reached: now => !playing(now) };
    case 'play':
      return { steps: playing(music) ? [] : [call('media_play')], reached: playing };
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
    const target = musicTargets(music, speakers()).find(({ name }) => name === clean.target);
    if (!target) throw new Error('altoparlante sconosciuto');
    if (target.via === 'alexa' && !clean.title) {
      throw new Error('su questo Echo va scelto che cosa ascoltare');
    }
    if (target.via === 'alexa' && !target.online) throw new Error('questo Echo non è collegato');
  }
  const skip = clean.command === 'next' || clean.command === 'previous';
  return {
    device: music.id,
    // Di due volumi vale l'ultimo, come di pausa e ripresa; i salti si fanno tutti.
    lane: skip ? null : `${music.id}:${action}`,
    queue: music.id,
    steps: [],
    reached: null,
    plan: now => plan(now, action, clean, speakers()),
    verify: 'musicVerifyMs',
    repeatable: !skip,
    maxRetries: 1,
    careful: false,
  };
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
