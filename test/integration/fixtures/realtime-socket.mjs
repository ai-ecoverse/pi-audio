import assert from 'node:assert/strict';

export function fakeSocket() {
  const state = { sent: [], url: undefined, init: undefined, onSend: undefined };
  const listeners = { open: [], message: [], close: [], error: [] };
  state.Socket = class {
    constructor(url, init) {
      state.url = url;
      state.init = init;
      queueMicrotask(() => state.emit('open'));
    }
    addEventListener(type, listener) {
      listeners[type].push(listener);
    }
    send(data) {
      const event = JSON.parse(data);
      state.sent.push(event);
      state.onSend?.(event);
    }
    close() {
      state.closed = true;
    }
  };
  state.emit = (type, event) => {
    for (const listener of listeners[type]) listener(event);
  };
  state.raw = (data) => state.emit('message', { data });
  state.server = (event) => state.raw(JSON.stringify(event));
  state.types = () => state.sent.map((event) => event.type);
  return state;
}

export function reader(session) {
  const events = session[Symbol.asyncIterator]();
  return async (type) => {
    const { value } = await events.next();
    assert.equal(value?.type, type);
    return value;
  };
}

export async function rest(session) {
  const events = [];
  for await (const event of session) events.push(event);
  return events;
}

export const showTool = {
  name: 'show_thread',
  description: 'Show a thread',
  parameters: { type: 'object', properties: { title: { type: 'string' } } },
};

export const history = [
  { role: 'user', content: 'The code name is Falcon.', timestamp: 1 },
  { role: 'assistant', content: [{ type: 'text', text: 'Falcon, got it.' }], timestamp: 2 },
  {
    role: 'toolResult',
    toolCallId: 'x',
    toolName: 'x',
    content: [{ type: 'text', text: 'skip' }],
    isError: false,
    timestamp: 3,
  },
  { role: 'user', content: [{ type: 'text', text: ' ' }], timestamp: 4 },
];

export const context = (voice) => ({
  instructions: 'Be brief.',
  voice,
  tools: [showTool],
  history: structuredClone(history),
});

export const result = (toolCallId, text) => ({
  role: 'toolResult',
  toolCallId,
  toolName: 'show_thread',
  content: [{ type: 'text', text }],
  isError: false,
  timestamp: 1,
});

export const chunk = {
  data: new Uint8Array([1, 0, 2, 0]),
  format: { encoding: 'pcm16', sampleRate: 24000, channels: 1 },
  timestamp: 0,
};
