import type { AudioFormat } from '../audio.ts';
import type { RealtimeModel } from '../models.ts';
import { registerVoiceModel } from '../models.ts';
import { registerRealtimeApiProvider } from '../registry.ts';
import { connectMuseSession, type MetaRealtimeOptions } from './session.ts';
import { voices } from './voices.ts';

const pcm: AudioFormat = { encoding: 'pcm16', sampleRate: 24000, channels: 1 };

export const museRealtimeVoice: RealtimeModel<'meta-realtime'> = {
  id: 'muse-realtime-voice-1.0',
  name: 'Muse Realtime Voice',
  api: 'meta-realtime',
  provider: 'meta',
  baseUrl: 'wss://api.meta.ai/v1/voice/realtime',
  type: 'realtime',
  transports: ['websocket'],
  toolCalls: 'async',
  inputFormat: pcm,
  outputFormat: pcm,
  maxSessionMs: 3_600_000,
  resumable: false,
  ephemeralAuth: false,
  voices,
  provisioning: 'none',
  delivery: { interrupt: 'native', when_idle: 'native', silent: 'native' },
  truncation: 'server',
  liveToolUpdate: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  audioCost: { perInputMinute: 0.02 },
};

export function registerMetaRealtime(options: MetaRealtimeOptions = {}): () => void {
  const unregisterModel = registerVoiceModel(museRealtimeVoice);
  const unregisterApi = registerRealtimeApiProvider({
    api: 'meta-realtime',
    connect: (model, context, connectOptions) =>
      connectMuseSession(model, context, connectOptions, options),
  });
  return () => {
    unregisterModel();
    unregisterApi();
  };
}

export type { DelegateEffort, DelegateOptions } from '../delegated.ts';
export type { MetaRealtimeOptions } from './session.ts';
