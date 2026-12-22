import type { JsonObject, ToolResultMessage, Usage } from '@earendil-works/pi-ai';
import type { AudioChunk } from '../audio.ts';
import { blankUsage } from '../blank-usage.ts';
import { decodeAudioBase64, encodeAudioBase64 } from '../convert.ts';
import {
  type DelegatedWireFactory,
  type DelegateOptions,
  EventFeed,
  functionTool,
  mergeHeaders,
  parseArguments,
  parseRecord,
  record,
  requireApiKey,
  resultText,
  seedTurns,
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

export interface MetaRealtimeOptions {
  wire?: DelegatedWireFactory;
  socket?: VoiceSocketConstructor;
  delegate?: DelegateOptions;
  delegationInstructions?: string;
  endpointingDelayMs?: number;
  safetyIdentifier?: string;
}

const maxItemChars = 3000;

function handshake(
  model: RealtimeModel<string>,
  context: RealtimeContext,
  key: string,
  options: MetaRealtimeOptions
): JsonObject {
  const delegate = options.delegate ?? {};
  const input: JsonObject = {
    format: { type: 'audio/pcm', rate: model.inputFormat.sampleRate },
  };
  if (options.endpointingDelayMs !== undefined) {
    input.turn_detection = {
      create_response: true,
      vad_settings: { type: 'native_vad', endpointing_delay_ms: options.endpointingDelayMs },
    };
  }
  const session: JsonObject = {
    instructions: context.instructions,
    audio: {
      input,
      output: {
        format: { type: 'audio/pcm', rate: model.outputFormat.sampleRate },
        voice: context.voice,
      },
    },
    delegation: {
      type: 'RESPONSES',
      responses: {
        model: delegate.model ?? 'muse-ember-1.1',
        instructions: delegate.instructions ?? context.instructions,
        reasoning: { effort: delegate.effort ?? 'low' },
        tools: context.tools.map(functionTool),
      },
    },
  };
  const history = seedTurns(context.history);
  if (history.length > 0) {
    session.preseeded_history = history.map((turn) => ({ role: turn.role, text: turn.text }));
  }
  if (options.delegationInstructions !== undefined) {
    session.delegation_instructions = options.delegationInstructions;
  }
  if (options.safetyIdentifier !== undefined) {
    session.safety_identifier = options.safetyIdentifier;
  }
  return { model: model.id, authorization: { access_token: key }, session };
}

class MuseSession implements RealtimeSession {
  readonly model: RealtimeModel<string>;
  readonly #wire: VoiceWire;
  readonly #feed = new EventFeed();
  readonly #steps = new ToolSteps((outputs) => this.#sendOutputs(outputs));
  readonly #inputText = new Map<string, string>();
  #startedAt: number | undefined;
  #seconds = 0;
  #events = 0;
  #itemId = '';
  #busy = false;
  #heldCreate = false;
  #muted = false;
  #requested: string | undefined;
  #cancelled = false;
  #closed = false;

  constructor(model: RealtimeModel<string>, wire: VoiceWire) {
    this.model = model;
    this.#wire = wire;
  }

  start(first: JsonObject, signal: AbortSignal | undefined): void {
    this.#wire.send(JSON.stringify(first));
    signal?.addEventListener('abort', () => void this.close(), { once: true });
    void this.#read();
  }

  appendAudio(chunk: AudioChunk): void {
    this.#assertOpen();
    if (this.#startedAt === undefined) return;
    this.#send({ type: 'input_audio_buffer.append', audio: encodeAudioBase64(chunk.data) });
  }

  sendText(value: string): void {
    this.inject(`The user typed ${JSON.stringify(value)}. Answer it aloud now.`, 'when_idle');
  }

  inject(value: string, delivery: Delivery): void {
    this.#assertOpen();
    if (delivery === 'interrupt' && this.#busy) this.interrupt();
    for (const part of splitText(value, maxItemChars)) {
      this.#send({
        type: 'conversation.item.create',
        item: {
          type: 'instruction',
          role: 'developer',
          content: [{ type: 'input_text', text: part }],
        },
      });
    }
    if (delivery !== 'silent') this.#createResponse();
  }

  respond(callId: string, result: ToolResultMessage): void {
    this.#assertOpen();
    this.#steps.answer(callId, resultText(result));
  }

  interrupt(): void {
    this.#assertOpen();
    this.#muted = true;
    this.#cancelled = this.#requested !== undefined;
    this.#send({ type: 'response.cancel' });
  }

  update(patch: Partial<Pick<RealtimeContext, 'instructions' | 'tools' | 'voice'>>): void {
    this.#assertOpen();
    if (patch.tools !== undefined || patch.voice !== undefined) {
      throw new VoiceRequestError('error', 'live tool and voice updates are unsupported');
    }
    if (patch.instructions !== undefined) this.inject(patch.instructions, 'silent');
  }

  async close(): Promise<{ usage: Usage }> {
    this.#end();
    this.#wire.close();
    return { usage: priceAudio(this.model.audioCost, { inputSeconds: this.#seconds }) };
  }

  [Symbol.asyncIterator](): AsyncIterator<RealtimeEvent> {
    return this.#feed[Symbol.asyncIterator]();
  }

  #end(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#startedAt !== undefined) this.#seconds = (Date.now() - this.#startedAt) / 1000;
    this.#feed.end();
  }

  #assertOpen(): void {
    if (this.#closed) throw new VoiceRequestError('error', 'session is closed');
  }

  #send(message: JsonObject & { type: string }): string {
    this.#events += 1;
    const id = `pi-${this.#events}`;
    this.#wire.send(JSON.stringify({ event_id: id, type: message.type, message }));
    return id;
  }

  #createResponse(): void {
    if (this.#busy) {
      this.#heldCreate = true;
      return;
    }
    this.#heldCreate = false;
    this.#busy = true;
    this.#requested = this.#send({ type: 'response.create' });
  }

  #sendOutputs(outputs: Array<{ callId: string; output: string }>): void {
    for (const { callId, output } of outputs) {
      this.#send({
        type: 'delegation.item.create',
        item: {
          type: 'function_call_output',
          call_id: callId,
          output: { type: 'text', value: output },
        },
      });
    }
    this.#send({ type: 'delegation.response.create' });
  }

  #item(message: Record<string, unknown>): string {
    this.#itemId = text(message.item_id) || text(message.response_id) || this.#itemId;
    return this.#itemId;
  }

  #input(message: Record<string, unknown>, final: boolean): void {
    const itemId = text(message.item_id);
    const heard = this.#inputText.get(itemId) ?? '';
    const next = final ? text(message.transcript) || heard : heard + text(message.delta);
    if (final) this.#inputText.delete(itemId);
    else this.#inputText.set(itemId, next);
    this.#feed.push({ type: 'input_transcript', itemId, text: next, final });
  }

  #output(message: Record<string, unknown>, final: boolean): void {
    if (this.#muted && !final) return;
    const value = text(final ? message.transcript : message.delta);
    this.#feed.push({ type: 'output_transcript', itemId: this.#item(message), text: value, final });
  }

  #audio(message: Record<string, unknown>): void {
    if (this.#muted) return;
    this.#feed.push({
      type: 'output_audio',
      itemId: this.#item(message),
      chunk: {
        data: decodeAudioBase64(text(message.delta)),
        format: this.model.outputFormat,
        timestamp: 0,
      },
    });
  }

  #toolCall(message: Record<string, unknown>): void {
    const id = text(message.call_id);
    this.#steps.call(text(message.delegation_id), id);
    this.#feed.push({
      type: 'tool_call',
      blocking: false,
      call: {
        type: 'toolCall',
        id,
        name: text(message.name),
        arguments: parseArguments(message.arguments),
      },
    });
  }

  #stepDone(message: Record<string, unknown>): void {
    const delegationId = text(message.delegation_id);
    const status = text(message.status) || text(record(message.response)?.status);
    if (status === '' || status === 'completed') {
      this.#steps.complete(delegationId);
      return;
    }
    for (const callId of this.#steps.cancel(delegationId)) {
      this.#feed.push({ type: 'tool_call_cancelled', callId });
    }
  }

  #release(): void {
    this.#busy = false;
    this.#requested = undefined;
    this.#cancelled = false;
  }

  #failed(error: Record<string, unknown>): void {
    this.#feed.push({
      type: 'error',
      error: text(error.message),
      fatal: this.#startedAt === undefined,
    });
    if (this.#requested === undefined) return;
    if (text(error.event_id) !== '' && error.event_id !== this.#requested) return;
    this.#release();
    if (this.#heldCreate) this.#createResponse();
  }

  #responseDone(message: Record<string, unknown>): void {
    this.#release();
    const status = text(message.status) || text(record(message.response)?.status);
    this.#feed.push({
      type: 'response_done',
      itemId: this.#itemId,
      interrupted: status === 'cancelled',
      usage: blankUsage(),
    });
    if (this.#heldCreate) this.#createResponse();
  }

  #apply(message: Record<string, unknown>): void {
    switch (message.type) {
      case 'session.created':
        this.#startedAt = Date.now();
        this.#feed.push({ type: 'session_start', sessionId: text(record(message.session)?.id) });
        return;
      case 'input_audio_buffer.speech_started':
        this.#muted = true;
        this.#feed.push({ type: 'input_speech_start' });
        return;
      case 'conversation.item.input_audio_transcription.delta':
        this.#input(message, false);
        return;
      case 'conversation.item.input_audio_transcription.completed':
        this.#input(message, true);
        return;
      case 'response.created':
        this.#busy = true;
        this.#muted = this.#cancelled;
        this.#requested = undefined;
        this.#cancelled = false;
        return;
      case 'response.output_audio.delta':
        this.#audio(message);
        return;
      case 'response.output_audio_transcript.delta':
        this.#output(message, false);
        return;
      case 'response.output_audio_transcript.done':
        this.#output(message, true);
        return;
      case 'response.done':
        this.#responseDone(message);
        return;
      case 'delegation.tool_call':
        this.#toolCall(message);
        return;
      case 'delegation.response.done':
        this.#stepDone(message);
        return;
      case 'error':
        this.#failed(record(message.error) ?? {});
        return;
      default:
        return;
    }
  }

  async #read(): Promise<void> {
    try {
      for await (const raw of this.#wire.incoming) {
        const event = parseRecord(raw);
        const message = record(event?.message) ?? event;
        if (message !== undefined) this.#apply(message);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#feed.push({ type: 'error', error: message, fatal: true });
    } finally {
      this.#end();
    }
  }
}

export async function connectMuseSession(
  model: RealtimeModel<string>,
  context: RealtimeContext,
  options: RealtimeOptions | undefined,
  meta: MetaRealtimeOptions
): Promise<RealtimeSession> {
  const key = requireApiKey(options);
  const target = {
    ...realtimeSocket(model.baseUrl, options),
    headers: mergeHeaders(options, {}),
  };
  const wire = meta.wire?.(target) ?? openVoiceSocket(target, meta.socket);
  const session = new MuseSession(model, wire);
  session.start(handshake(model, context, key, meta), options?.signal);
  return session;
}
