import type { AudioFormat } from '../audio.ts';
import type { RealtimeModel } from '../models.ts';
import { registerVoiceModel } from '../models.ts';
import { registerRealtimeApiProvider } from '../registry.ts';
import { connectLiveSession, type OpenAILiveOptions } from './session.ts';
import { voices } from './voices.ts';

const pcm: AudioFormat = { encoding: 'pcm16', sampleRate: 24000, channels: 1 };

export const gptLive12: RealtimeModel<'openai-live'> = {
  id: 'gpt-live-1.2',
  name: 'GPT-Live 1.2',
  api: 'openai-live',
  provider: 'openai',
  baseUrl: 'wss://api.openai.com/v1/live/sessions',
  type: 'realtime',
  transports: ['websocket'],
  toolCalls: 'async',
  inputFormat: pcm,
  outputFormat: pcm,
  resumable: false,
  ephemeralAuth: false,
  voices,
  provisioning: 'none',
  delivery: { interrupt: 'native', when_idle: 'native', silent: 'native' },
  truncation: 'server',
  liveToolUpdate: true,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  audioCost: { perInputMinute: 0.05 },
};

export function registerOpenAILive(options: OpenAILiveOptions = {}): () => void {
  const unregisterModel = registerVoiceModel(gptLive12);
  const unregisterApi = registerRealtimeApiProvider({
    api: 'openai-live',
    connect: (model, context, connectOptions) =>
      connectLiveSession(model, context, connectOptions, options),
  });
  return () => {
    unregisterModel();
    unregisterApi();
  };
}

export type { DelegateEffort, DelegateOptions } from '../delegated.ts';
export type { OpenAILiveOptions } from './session.ts';
