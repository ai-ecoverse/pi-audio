import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectRealtime, getVoiceModel } from '@ai-ecoverse/pi-audio';
import { registerOpenAIRealtime } from '@ai-ecoverse/pi-audio/openai-realtime';
import { registerXaiRealtime } from '@ai-ecoverse/pi-audio/xai';
import { context, fakeSocket } from './fixtures/realtime-socket.mjs';

test('xai and openai realtime seed history, and xai resumption does not repeat it', async () => {
  const seeded = async (register, provider, id, connect, history) => {
    const socket = fakeSocket();
    const unregister = register({ socket: socket.Socket });
    const model = getVoiceModel('realtime', provider, id);
    const session = await connectRealtime(
      model,
      { ...context('eve'), ...(history && { history }) },
      { apiKey: 'k', ...connect }
    );
    await new Promise((resolve) => setImmediate(resolve));
    await session.close();
    unregister();
    return socket.sent;
  };
  const xai = await seeded(registerXaiRealtime, 'xai', 'grok-voice-latest');
  const openai = await seeded(registerOpenAIRealtime, 'openai', 'gpt-realtime-2');
  for (const sent of [xai, openai]) {
    assert.deepEqual(
      sent.map((event) => event.type),
      ['session.update', 'conversation.item.create', 'conversation.item.create']
    );
    assert.deepEqual(
      sent.slice(1).map(({ item }) => [item.role, item.content[0].type, item.content[0].text]),
      [
        ['user', 'input_text', 'The code name is Falcon.'],
        ['assistant', 'output_text', 'Falcon, got it.'],
      ]
    );
  }
  const capped = await seeded(registerXaiRealtime, 'xai', 'grok-voice-latest', {}, [
    { role: 'user', content: 'x'.repeat(16_000), timestamp: 1 },
    { role: 'user', content: 'recent', timestamp: 2 },
  ]);
  assert.deepEqual(
    capped.slice(1).map(({ item }) => item.content[0].text),
    ['recent']
  );
  const resumed = await seeded(registerXaiRealtime, 'xai', 'grok-voice-latest', {
    resumeHandle: 'conv-1',
  });
  assert.deepEqual(
    resumed.map((event) => event.type),
    ['session.update']
  );
});
