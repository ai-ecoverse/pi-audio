import type { JsonObject, ToolResultMessage, Usage } from '@earendil-works/pi-ai';
import type { AudioChunk } from '../audio.ts';
import { blankUsage } from '../blank-usage.ts';
import { decodeAudioBase64, encodeAudioBase64 } from '../convert.ts';
import {
  type DelegatedWireFactory,
  type DelegateOptions,
  EventFeed,
  functionTool,
  historyTurns,
  mergeHeaders,
  parseArguments,
  parseRecord,
  recentTurns,
  record,
  requireApiKey,
  resultText,
  splitText,
  ToolSteps,
  text,
} from '../delegated.ts';
import { VoiceRequestError } from '../errors.ts';
import type { Delivery, RealtimeModel } from '../models.ts';
import {
  openVoiceSocket,
  type VoiceSocketConstructor,
  type VoiceWire,
} from '../openai-realtime/socket.ts';
import type {
  RealtimeContext,
  RealtimeEvent,
  RealtimeOptions,
  RealtimeSession,
} from '../realtime.ts';
import { realtimeSocket } from '../realtime.ts';
import { priceAudio } from '../usage.ts';

export interface OpenAILiveOptions {
  wire?: DelegatedWireFactory;
  socket?: VoiceSocketConstructor;
  delegate?: DelegateOptions;
  speechEagerness?: 'low' | 'medium' | 'high';
  settleMs?: number;
  closeTimeoutMs?: number;
}

const maxAppendChars = 1500;
const maxHistoryTurns = 128;
const maxHistoryChars = 16_000;

const appendTypes: Record<Delivery, string> = {
  silent: 'session.thinking.append',
  when_idle: 'session.commentary.append',
  interrupt: 'session.instructions.append',
};

type Speaker = 'user' | 'agent';

interface Utterance {
  text: string;
  timer: ReturnType<typeof setTimeout> | undefined;
}

function responsesConfig(context: RealtimeContext, delegate: DelegateOptions): JsonObject {
  const config: JsonObject = {
    model: delegate.model ?? 'gpt-6-luna',
    instructions: delegate.instructions ?? context.instructions,
    tools: context.tools.map(functionTool),
    tool_choice: 'auto',
  };
  if (delegate.effort !== undefined) config.reasoning = { effort: delegate.effort };
  return config;
}

function historyInput(context: RealtimeContext): JsonObject[] {
  const turns = recentTurns(historyTurns(context.history), maxHistoryTurns, maxHistoryChars);
  return turns.map((turn) => ({
    type: 'message',
    role: turn.role,
    content: [{ type: turn.role === 'user' ? 'input_text' : 'output_text', text: turn.text }],
  }));
}

function sessionStart(
  model: RealtimeModel<string>,
  context: RealtimeContext,
  options: OpenAILiveOptions
): JsonObject {
  const session: JsonObject = {
    model: model.id,
    instructions: context.instructions,
    input: historyInput(context),
    audio: {
      format: { type: 'audio/pcm', rate: model.inputFormat.sampleRate },
      output: { voice: context.voice },
    },
    delegation: {
      type: 'responses',
      responses: responsesConfig(context, options.delegate ?? {}),
    },
  };
  if (options.speechEagerness !== undefined) session.speech_eagerness = options.speechEagerness;
  return { type: 'session.start', session };
}

class LiveSession implements RealtimeSession {
  readonly model: RealtimeModel<string>;
  readonly #context: RealtimeContext;
  readonly #options: OpenAILiveOptions;
  readonly #wire: VoiceWire;
  readonly #feed = new EventFeed();
  readonly #utterances = new Map<Speaker, Utterance>();
  readonly #steps = new ToolSteps((outputs) => this.#sendOutputs(outputs));
  readonly #finalized = Promise.withResolvers<void>();
  #started = false;
  #closed = false;
  #closing: Promise<{ usage: Usage }> | undefined;
  #seconds = 0;
  readonly #items: Record<Speaker, number> = { user: 1, agent: 1 };

  constructor(
    model: RealtimeModel<string>,
    context: RealtimeContext,
    options: OpenAILiveOptions,
    wire: VoiceWire
  ) {
    this.model = model;
    this.#context = { ...context };
    this.#options = options;
    this.#wire = wire;
  }

  start(signal: AbortSignal | undefined): void {
    this.#send(sessionStart(this.model, this.#context, this.#options));
    signal?.addEventListener('abort', () => void this.close(), { once: true });
    void this.#read();
  }

  appendAudio(chunk: AudioChunk): void {
    this.#assertOpen();
    if (!this.#started) return;
    this.#send({ type: 'session.input_audio.append', audio: encodeAudioBase64(chunk.data) });
  }

  sendText(value: string): void {
    this.#append('silent', `The user typed ${JSON.stringify(value)}. Reply aloud now.`);
  }

  inject(value: string, delivery: Delivery): void {
    this.#append(delivery, value);
  }

  respond(callId: string, result: ToolResultMessage): void {
    this.#assertOpen();
    this.#steps.answer(callId, resultText(result));
  }

  interrupt(): void {
    this.#append('interrupt', 'Stop speaking now and listen to the user.');
  }

  update(patch: Partial<Pick<RealtimeContext, 'instructions' | 'tools' | 'voice'>>): void {
    this.#assertOpen();
    if (patch.voice !== undefined && patch.voice !== this.#context.voice) {
      throw new VoiceRequestError('error', 'live voice update is unsupported');
    }
    if (patch.instructions !== undefined) {
      this.#context.instructions = patch.instructions;
      this.#append('interrupt', patch.instructions);
    }
    if (patch.tools !== undefined) this.#context.tools = patch.tools;
    const responses = responsesConfig(this.#context, this.#options.delegate ?? {});
    this.#send({ type: 'session.update', session: { delegation: { responses } } });
  }

  close(): Promise<{ usage: Usage }> {
    this.#closing ??= this.#shutDown();
    return this.#closing;
  }

  [Symbol.asyncIterator](): AsyncIterator<RealtimeEvent> {
    return this.#feed[Symbol.asyncIterator]();
  }

  async #shutDown(): Promise<{ usage: Usage }> {
    if (this.#started && !this.#closed) {
      this.#send({ type: 'session.close' });
      const timeout = Promise.withResolvers<void>();
      const timer = setTimeout(timeout.resolve, this.#options.closeTimeoutMs ?? 5000);
      await Promise.race([this.#finalized.promise, timeout.promise]);
      clearTimeout(timer);
    }
    this.#end();
    this.#wire.close();
    return { usage: priceAudio(this.model.audioCost, { inputSeconds: this.#seconds }) };
  }

  #end(): void {
    this.#settle('user');
    this.#settle('agent');
    this.#closed = true;
    this.#finalized.resolve();
    this.#feed.end();
  }

  #assertOpen(): void {
    if (this.#closed || this.#closing !== undefined) {
      throw new VoiceRequestError('error', 'session is closed');
    }
  }

  #send(event: JsonObject): void {
    this.#wire.send(JSON.stringify(event));
  }

  #append(delivery: Delivery, value: string): void {
    this.#assertOpen();
    for (const content of splitText(value, maxAppendChars)) {
      this.#send({ type: appendTypes[delivery], delegation_id: null, content });
    }
  }

  #sendOutputs(outputs: Array<{ callId: string; output: string }>): void {
    for (const { callId, output } of outputs) {
      this.#send({
        type: 'response.item.create',
        item: { type: 'function_call_output', call_id: callId, output },
      });
    }
    this.#send({ type: 'response.create' });
  }

  #itemId(speaker: Speaker): string {
    return `${speaker}-${this.#items[speaker]}`;
  }

  #settle(speaker: Speaker): void {
    const utterance = this.#utterances.get(speaker);
    if (utterance === undefined) return;
    clearTimeout(utterance.timer);
    this.#utterances.delete(speaker);
    const itemId = this.#itemId(speaker);
    this.#items[speaker] += 1;
    if (speaker === 'user') {
      this.#feed.push({ type: 'input_transcript', itemId, text: utterance.text, final: true });
      return;
    }
    this.#feed.push({ type: 'output_transcript', itemId, text: utterance.text, final: true });
    this.#feed.push({ type: 'response_done', itemId, interrupted: false, usage: blankUsage() });
  }

  #transcript(speaker: Speaker, delta: string): void {
    const utterance = this.#utterances.get(speaker) ?? { text: '', timer: undefined };
    this.#utterances.set(speaker, utterance);
    clearTimeout(utterance.timer);
    utterance.timer = setTimeout(() => this.#settle(speaker), this.#options.settleMs ?? 1200);
    utterance.text += delta;
    const itemId = this.#itemId(speaker);
    if (speaker === 'agent') {
      this.#feed.push({ type: 'output_transcript', itemId, text: delta, final: false });
      return;
    }
    this.#feed.push({ type: 'input_transcript', itemId, text: utterance.text, final: false });
  }

  #backend(delegationId: string, event: Record<string, unknown>): void {
    const type = text(event.type);
    const item = record(event.item);
    if (type === 'response.output_item.done' && item?.type === 'function_call') {
      const id = text(item.call_id);
      this.#steps.call(delegationId, id);
      this.#feed.push({
        type: 'tool_call',
        blocking: false,
        call: {
          type: 'toolCall',
          id,
          name: text(item.name),
          arguments: parseArguments(item.arguments),
        },
      });
      return;
    }
    if (type === 'response.completed') {
      this.#steps.complete(delegationId);
      return;
    }
    if (type !== 'response.failed' && type !== 'response.incomplete') return;
    for (const callId of this.#steps.cancel(delegationId)) {
      this.#feed.push({ type: 'tool_call_cancelled', callId });
    }
    const detail = record(record(event.response)?.error);
    this.#feed.push({
      type: 'error',
      error: text(detail?.message) || 'the delegated response failed',
      fatal: false,
    });
  }

  #apply(event: Record<string, unknown>): void {
    switch (event.type) {
      case 'session.started':
        this.#started = true;
        this.#feed.push({ type: 'session_start', sessionId: text(record(event.session)?.id) });
        return;
      case 'session.output_audio.delta':
        this.#feed.push({
          type: 'output_audio',
          itemId: this.#itemId('agent'),
          chunk: {
            data: decodeAudioBase64(text(event.delta)),
            format: this.model.outputFormat,
            timestamp: 0,
          },
        });
        return;
      case 'session.input_transcript.delta':
        this.#transcript('user', text(event.delta));
        return;
      case 'session.output_transcript.delta':
        this.#transcript('agent', text(event.delta));
        return;
      case 'response.event':
        this.#backend(text(event.delegation_id), record(event.event) ?? {});
        return;
      case 'session.usage.updated':
        this.#meter(event.usage);
        return;
      case 'session.closed':
        this.#meter(event.usage);
        this.#end();
        return;
      case 'error':
        this.#feed.push({
          type: 'error',
          error: text(record(event.error)?.message),
          fatal: !this.#started,
        });
        return;
      default:
        return;
    }
  }

  #meter(usage: unknown): void {
    const seconds = record(usage)?.seconds;
    if (typeof seconds === 'number') this.#seconds = seconds;
  }

  async #read(): Promise<void> {
    try {
      for await (const raw of this.#wire.incoming) {
        const event = parseRecord(raw);
        if (event !== undefined) this.#apply(event);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#feed.push({ type: 'error', error: message, fatal: true });
    } finally {
      this.#end();
    }
  }
}

export async function connectLiveSession(
  model: RealtimeModel<string>,
  context: RealtimeContext,
  options: RealtimeOptions | undefined,
  live: OpenAILiveOptions
): Promise<RealtimeSession> {
  const key = requireApiKey(options);
  const target = {
    ...realtimeSocket(model.baseUrl, options),
    headers: mergeHeaders(options, { Authorization: `Bearer ${key}` }),
  };
  const wire = live.wire?.(target) ?? openVoiceSocket(target, live.socket);
  const session = new LiveSession(model, context, live, wire);
  session.start(options?.signal);
  return session;
}
