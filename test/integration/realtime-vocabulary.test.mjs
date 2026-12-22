import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectRealtime } from '@ai-ecoverse/pi-audio';
import { gemini38Live, registerGeminiLive } from '@ai-ecoverse/pi-audio/gemini-live';
import { gptLive12, registerOpenAILive } from '@ai-ecoverse/pi-audio/openai-live';
import { grokVoiceLatest, registerXaiRealtime } from '@ai-ecoverse/pi-audio/xai';
import { context, fakeSocket } from './fixtures/realtime-socket.mjs';

async function sent(register, model, vocabulary, use) {
  const socket = fakeSocket();
  const unregister = register({ socket: socket.Socket, vocabulary: ['Registered'] });
  try {
    const session = await connectRealtime(
      model,
      { ...context('eve'), ...(vocabulary && { vocabulary }) },
      { apiKey: 'k' }
    );
    await new Promise((resolve) => setImmediate(resolve));
    use?.(session);
    const events = [...socket.sent];
    await session.close();
    return events;
  } finally {
    unregister();
  }
}

test('grok hears the vocabulary as key terms within its limits, also after an update', async () => {
  const many = Array.from({ length: 120 }, (_, index) => `Term ${index}`);
  const events = await sent(
    registerXaiRealtime,
    grokVoiceLatest,
    [' Preservere ', 'Preservere', '', 'x'.repeat(51), 'y'.repeat(50), ...many],
    (session) => session.update({ instructions: 'Be brief.' })
  );
  const updates = events.filter(({ type }) => type === 'session.update');
  assert.equal(updates.length, 2);
  for (const { session } of updates) {
    const { model, keyterms } = session.audio.input.transcription;
    assert.equal(model, 'grok-transcribe');
    assert.equal(keyterms.length, 100);
    assert.deepEqual(keyterms.slice(0, 3), ['Preservere', 'y'.repeat(50), 'Term 0']);
  }
  const [plain] = await sent(registerXaiRealtime, grokVoiceLatest);
  assert.deepEqual(plain.session.audio.input.transcription, { model: 'grok-transcribe' });
});

test('gemini prefers the vocabulary of the session over the registered one', async () => {
  const heard = async (vocabulary) => {
    const [{ setup }] = await sent(registerGeminiLive, gemini38Live, vocabulary);
    return setup.inputAudioTranscription.customVocabulary;
  };
  assert.deepEqual(await heard(['Opspile']), ['Opspile']);
  assert.deepEqual(await heard(), ['Registered']);
});

test('gpt-live, which refuses unknown fields, is not sent the vocabulary', async () => {
  const events = await sent(registerOpenAILive, gptLive12, ['Opspile']);
  assert.equal(JSON.stringify(events).includes('Opspile'), false);
});
