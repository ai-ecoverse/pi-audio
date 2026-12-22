import type { JsonObject, Message, Tool, ToolResultMessage } from '@earendil-works/pi-ai';
import { VoiceRequestError } from './errors.ts';
import type { VoiceWire, VoiceWireTarget } from './openai-realtime/socket.ts';
import type { RealtimeEvent, RealtimeOptions } from './realtime.ts';

export type DelegatedWireFactory = (target: VoiceWireTarget) => VoiceWire;

export type DelegateEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface DelegateOptions {
  model?: string;
  instructions?: string;
  effort?: DelegateEffort;
}

export interface HistoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function parseRecord(value: unknown): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(text(value)));
  } catch {
    return undefined;
  }
}

export function parseArguments(value: unknown): JsonObject {
  return (parseRecord(value) ?? {}) as JsonObject;
}

export function functionTool(tool: Tool): JsonObject {
  return {
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters as unknown as JsonObject,
  };
}

export function resultText(result: ToolResultMessage): string {
  return result.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

export function historyTurns(messages: Message[] | undefined): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  for (const message of messages ?? []) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const content =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n');
    if (content.trim().length > 0) turns.push({ role: message.role, text: content });
  }
  return turns;
}

export function recentTurns(turns: HistoryTurn[], maxTurns: number, maxChars: number) {
  const kept: HistoryTurn[] = [];
  let left = maxChars;
  for (const turn of turns.toReversed()) {
    if (kept.length >= maxTurns || turn.text.length > left) break;
    left -= turn.text.length;
    kept.unshift(turn);
  }
  return kept;
}

export function seedTurns(messages: Message[] | undefined): HistoryTurn[] {
  return recentTurns(historyTurns(messages), 128, 16_000);
}

export function splitText(value: string, maxChars: number): string[] {
  const parts: string[] = [];
  let rest = value;
  while (rest.length > maxChars) {
    const space = rest.lastIndexOf(' ', maxChars);
    const end = space > maxChars / 2 ? space : maxChars;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

export function requireApiKey(options: RealtimeOptions | undefined): string {
  if (options?.signal?.aborted === true) throw new VoiceRequestError('aborted', 'session aborted');
  const key = options?.apiKey;
  if (typeof key === 'string' && key.length > 0) return key;
  throw new VoiceRequestError('error', 'missing realtime credential');
}

export function mergeHeaders(
  options: RealtimeOptions | undefined,
  defaults: Record<string, string>
): Record<string, string> {
  const headers = { ...defaults };
  for (const [key, value] of Object.entries(options?.headers ?? {})) {
    if (value === null) delete headers[key];
    else headers[key] = value;
  }
  return headers;
}

export class EventFeed implements AsyncIterable<RealtimeEvent> {
  readonly #queue: RealtimeEvent[] = [];
  readonly #waiters: Array<(event: RealtimeEvent | undefined) => void> = [];
  #ended = false;

  push(event: RealtimeEvent): void {
    if (this.#ended) return;
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) waiter(event);
    else this.#queue.push(event);
  }

  end(): void {
    this.#ended = true;
    for (const waiter of this.#waiters.splice(0)) waiter(undefined);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<RealtimeEvent> {
    while (true) {
      const queued = this.#queue.shift();
      if (queued !== undefined) {
        yield queued;
        continue;
      }
      if (this.#ended) return;
      const next = await new Promise<RealtimeEvent | undefined>((resolve) => {
        this.#waiters.push(resolve);
      });
      if (next === undefined) return;
      yield next;
    }
  }
}

interface ToolStep {
  outputs: Map<string, string | undefined>;
  complete: boolean;
}

export class ToolSteps {
  readonly #steps = new Map<string, ToolStep>();
  readonly #flush: (outputs: Array<{ callId: string; output: string }>) => void;

  constructor(flush: (outputs: Array<{ callId: string; output: string }>) => void) {
    this.#flush = flush;
  }

  call(stepId: string, callId: string): void {
    const step = this.#steps.get(stepId) ?? { outputs: new Map(), complete: false };
    step.outputs.set(callId, undefined);
    this.#steps.set(stepId, step);
  }

  answer(callId: string, output: string): boolean {
    for (const [stepId, step] of this.#steps) {
      if (!step.outputs.has(callId)) continue;
      step.outputs.set(callId, output);
      this.#settle(stepId, step);
      return true;
    }
    return false;
  }

  complete(stepId: string): void {
    const step = this.#steps.get(stepId);
    if (step === undefined) return;
    step.complete = true;
    this.#settle(stepId, step);
  }

  cancel(stepId: string): string[] {
    const step = this.#steps.get(stepId);
    this.#steps.delete(stepId);
    return step === undefined ? [] : [...step.outputs.keys()];
  }

  #settle(stepId: string, step: ToolStep): void {
    if (!step.complete) return;
    const outputs: Array<{ callId: string; output: string }> = [];
    for (const [callId, output] of step.outputs) {
      if (output === undefined) return;
      outputs.push({ callId, output });
    }
    this.#steps.delete(stepId);
    this.#flush(outputs);
  }
}
