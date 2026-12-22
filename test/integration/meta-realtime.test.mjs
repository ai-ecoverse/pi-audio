import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectRealtime, getVoiceModel } from '@ai-ecoverse/pi-audio';
import { registerMetaRealtime } from '@ai-ecoverse/pi-audio/meta-realtime';
import { chunk, context, fakeSocket, reader, result } from './fixtures/realtime-socket.mjs';

async function openMuse(options = {}, connect = {}) {
  const socket = fakeSocket();
  const unregister = registerMetaRealtime({ socket: socket.Socket, ...options });
  const model = getVoiceModel('realtime', 'meta', 'muse-realtime-voice-1.0');
  const session = await connectRealtime(model, context('jade'), { apiKey: 'mk-test', ...connect });
  await new Promise((resolve) => setImmediate(resolve));
  const server = (message) =>
    socket.server({ event_id: 'e', type: message.type, message: { ...message } });
  return { socket, session, unregister, server, next: reader(session) };
}

test('muse keeps the key in the handshake and answers tools in call order', async () => {
  const { socket, session, unregister, server, next } = await openMuse({
    endpointingDelayMs: 400,
    delegationInstructions: 'It can show threads.',
    safetyIdentifier: 'user-1',
  });
  try {
    assert.equal(socket.url, 'wss://api.meta.ai/v1/voice/realtime');
    assert.equal(JSON.stringify(socket.init).includes('mk-test'), false);
    const [first] = socket.sent;
    assert.equal(first.authorization.access_token, 'mk-test');
    assert.equal(first.session.audio.output.voice, 'jade');
    assert.equal(first.session.audio.input.turn_detection.vad_settings.endpointing_delay_ms, 400);
    assert.equal(first.session.delegation_instructions, 'It can show threads.');
    assert.equal(first.session.safety_identifier, 'user-1');
    assert.deepEqual(first.session.preseeded_history, [
      { role: 'user', text: 'The code name is Falcon.' },
      { role: 'assistant', text: 'Falcon, got it.' },
    ]);
    session.appendAudio(chunk);
    assert.equal(socket.sent.length, 1);
    server({ type: 'session.created', session: { id: 's1' } });
    assert.equal((await next('session_start')).sessionId, 's1');
    session.appendAudio(chunk);
    assert.equal(socket.sent.at(-1).message.audio, 'AQACAA==');

    const call = (call_id) => ({
      type: 'delegation.tool_call',
      delegation_id: 'd1',
      call_id,
      name: 'show_thread',
      arguments: '{"title":"One"}',
    });
    server(call('c1'));
    server(call('c2'));
    assert.deepEqual((await next('tool_call')).call.arguments, { title: 'One' });
    await next('tool_call');
    server({ type: 'delegation.response.done', delegation_id: 'other', status: 'completed' });
    server({ type: 'delegation.response.done', delegation_id: 'd1', status: 'completed' });
    server({ type: 'input_audio_buffer.speech_started' });
    await next('input_speech_start');
    const before = socket.sent.length;
    session.respond('c2', result('c2', 'two'));
    session.respond('c1', result('c1', 'one'));
    assert.deepEqual(
      socket.sent.slice(before).map(({ message }) => message.item?.output.value ?? message.type),
      ['one', 'two', 'delegation.response.create']
    );
    server(call('c3'));
    await next('tool_call');
    server({ type: 'delegation.response.done', delegation_id: 'd1', status: 'superseded' });
    assert.equal((await next('tool_call_cancelled')).callId, 'c3');
  } finally {
    unregister();
    await session.close();
  }
});

test('muse drops audio after a barge-in until the next response and queues responses', async () => {
  const { socket, session, unregister, server, next } = await openMuse();
  try {
    server({ type: 'session.created', session: { id: 's1' } });
    await next('session_start');
    const heard = 'conversation.item.input_audio_transcription';
    server({ type: `${heard}.delta`, item_id: 'u1', delta: 'Count' });
    server({ type: `${heard}.delta`, item_id: 'u1', delta: ' up' });
    server({ type: `${heard}.completed`, item_id: 'u1', transcript: 'Count up.' });
    assert.equal((await next('input_transcript')).text, 'Count');
    assert.equal((await next('input_transcript')).text, 'Count up');
    assert.equal((await next('input_transcript')).final, true);
    server({ type: 'response.created' });
    server({ type: 'response.output_audio.delta', item_id: 'm1', delta: 'AQACAA==' });
    server({ type: 'response.output_audio_transcript.delta', item_id: 'm1', delta: 'One' });
    assert.equal((await next('output_audio')).itemId, 'm1');
    assert.equal((await next('output_transcript')).text, 'One');

    const types = () => socket.sent.map(({ message }) => message?.type);
    session.inject('Build done.', 'when_idle');
    assert.equal(types().includes('response.create'), false);
    server({ type: 'input_audio_buffer.speech_started' });
    server({ type: 'response.output_audio.delta', item_id: 'm1', delta: 'AQACAA==' });
    server({ type: 'response.output_audio_transcript.delta', item_id: 'm1', delta: 'Two' });
    server({ type: 'response.output_audio_transcript.done', item_id: 'm1', transcript: 'One' });
    server({ type: 'response.done', status: 'cancelled' });
    await next('input_speech_start');
    assert.equal((await next('output_transcript')).final, true);
    const done = await next('response_done');
    assert.deepEqual([done.itemId, done.interrupted], ['m1', true]);
    assert.equal(types().at(-1), 'response.create');

    server({ type: 'response.created' });
    server({ type: 'error', error: { message: 'too long' } });
    assert.equal((await next('error')).fatal, false);
    session.inject('Stop.', 'interrupt');
    assert.deepEqual(types().slice(-2), ['response.cancel', 'conversation.item.create']);
    server({ type: 'response.done', status: 'cancelled' });
    await next('response_done');
    const before = socket.sent.length;
    session.update({ instructions: 'New rules.' });
    session.sendText('hello');
    assert.match(socket.sent.at(-2)?.message.item?.content[0].text ?? '', /"hello"|New rules/);
    assert.ok(socket.sent.length > before);
    assert.throws(() => session.update({ tools: [] }), /unsupported/);
  } finally {
    unregister();
    await session.close();
  }
});

test('muse keeps a response muted when it is interrupted before it starts', async () => {
  const { session, unregister, server, next } = await openMuse();
  try {
    server({ type: 'session.created', session: { id: 's1' } });
    await next('session_start');
    const audio = { type: 'response.output_audio.delta', item_id: 'm1', delta: 'AQACAA==' };
    session.sendText('hello');
    session.interrupt();
    server({ type: 'response.created' });
    server(audio);
    server({ type: 'response.done', status: 'cancelled' });
    assert.equal((await next('response_done')).interrupted, true);
    session.sendText('again');
    session.interrupt();
    server({ type: 'response.done', status: 'cancelled' });
    await next('response_done');
    server({ type: 'response.created' });
    server(audio);
    await next('output_audio');
  } finally {
    unregister();
    await session.close();
  }
});

test('muse speaks again after the server refuses a response', async () => {
  const { socket, session, unregister, server, next } = await openMuse();
  try {
    server({ type: 'session.created', session: { id: 's1' } });
    await next('session_start');
    const creates = () => socket.sent.filter((event) => event.type === 'response.create');
    session.inject('Build done.', 'when_idle');
    server({ type: 'error', error: { message: 'other', event_id: 'pi-0' } });
    await next('error');
    server({ type: 'error', error: { message: 'refused', event_id: creates()[0].event_id } });
    await next('error');
    session.inject('Tests done.', 'when_idle');
    assert.equal(creates().length, 2);
    session.inject('Deploy done.', 'when_idle');
    assert.equal(creates().length, 2);
    server({ type: 'error', error: { message: 'refused without an id' } });
    await next('error');
    assert.equal(creates().length, 3);
  } finally {
    unregister();
    await session.close();
  }
});

test('muse bills connected time and reports a refused handshake', async () => {
  const open = await openMuse();
  open.server({ type: 'session.created', session: { id: 's1' } });
  open.server({ type: 'session.updated' });
  open.socket.raw('not json');
  await open.next('session_start');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const { usage } = await open.session.close();
  assert.ok(usage.audio.inputSeconds > 0);
  assert.ok(Math.abs(usage.cost.total - (usage.audio.inputSeconds / 60) * 0.02) < 1e-9);
  assert.throws(() => open.session.sendText('late'), /closed/);
  open.unregister();

  const controller = new AbortController();
  const refused = await openMuse({}, { signal: controller.signal });
  refused.server({ type: 'error', error: { message: 'bad key' } });
  assert.deepEqual(await refused.next('error'), { type: 'error', error: 'bad key', fatal: true });
  refused.socket.emit('close', { code: 1008, reason: '' });
  assert.match((await refused.next('error')).error, /1008/);
  controller.abort();
  assert.equal((await refused.session.close()).usage.cost.total, 0);
  refused.unregister();
});
