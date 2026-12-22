import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectRealtime, getVoiceModel } from '@ai-ecoverse/pi-audio';
import { registerOpenAILive } from '@ai-ecoverse/pi-audio/openai-live';
import {
  chunk,
  context,
  fakeSocket,
  history,
  reader,
  rest,
  result,
} from './fixtures/realtime-socket.mjs';

async function openLive(options = {}, connect = {}) {
  const socket = fakeSocket();
  const unregister = registerOpenAILive({ socket: socket.Socket, settleMs: 20, ...options });
  const model = getVoiceModel('realtime', 'openai', 'gpt-live-1.2');
  const session = await connectRealtime(model, context('marin'), { apiKey: 'sk-test', ...connect });
  await new Promise((resolve) => setImmediate(resolve));
  return { socket, session, unregister, next: reader(session) };
}

const backend = (event) => ({ type: 'response.event', delegation_id: 'd1', event });

const liveCall = (id, args) =>
  backend({
    type: 'response.output_item.done',
    item: { type: 'function_call', call_id: id, name: 'show_thread', arguments: args },
  });

test('gpt-live starts with history and answers a parallel tool step in call order', async () => {
  const { socket, session, unregister, next } = await openLive({
    speechEagerness: 'low',
    delegate: { model: 'gpt-6-sol', instructions: 'Work.', effort: 'low' },
  });
  try {
    assert.equal(socket.url, 'wss://api.openai.com/v1/live/sessions');
    assert.equal(socket.init.headers.Authorization, 'Bearer sk-test');
    const [start] = socket.sent;
    assert.equal(start.type, 'session.start');
    assert.equal(start.session.model, 'gpt-live-1.2');
    assert.equal(start.session.speech_eagerness, 'low');
    assert.deepEqual(start.session.input, [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'The code name is Falcon.' }],
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Falcon, got it.' }],
      },
    ]);
    const { responses } = start.session.delegation;
    assert.equal(responses.model, 'gpt-6-sol');
    assert.equal(responses.instructions, 'Work.');
    assert.deepEqual(responses.reasoning, { effort: 'low' });
    assert.equal(responses.tools[0].name, 'show_thread');

    session.appendAudio(chunk);
    assert.equal(socket.sent.length, 1);
    socket.raw('not json');
    socket.server({ type: 'session.updated' });
    socket.server({ type: 'session.started', session: { id: 'live-1' } });
    assert.equal((await next('session_start')).sessionId, 'live-1');
    session.appendAudio(chunk);
    assert.deepEqual(socket.sent.at(-1), { type: 'session.input_audio.append', audio: 'AQACAA==' });

    socket.server(liveCall('c1', '{"title":"One"}'));
    socket.server(liveCall('c2', 'broken'));
    assert.deepEqual((await next('tool_call')).call.arguments, { title: 'One' });
    assert.deepEqual((await next('tool_call')).call.arguments, {});
    const before = socket.sent.length;
    session.respond('c2', result('c2', 'two'));
    session.respond('c1', result('c1', 'one'));
    session.respond('unknown', result('unknown', 'nothing'));
    assert.equal(socket.sent.length, before);
    socket.server(backend({ type: 'response.completed' }));
    socket.server({ type: 'session.input_transcript.delta', delta: 'Hi' });
    await next('input_transcript');
    assert.deepEqual(
      socket.sent.slice(before).map((event) => event.item?.output ?? event.type),
      ['one', 'two', 'response.create']
    );
  } finally {
    unregister();
    void session.close();
  }
});

test('gpt-live groups transcripts into turns and never reports a barge-in', async () => {
  const { socket, session, unregister, next } = await openLive();
  try {
    socket.server({ type: 'session.started', session: { id: 'live-1' } });
    await next('session_start');
    socket.server({ type: 'session.output_audio.delta', delta: 'AQACAA==' });
    const audio = await next('output_audio');
    socket.server({ type: 'session.output_transcript.delta', delta: 'Hel' });
    socket.server({ type: 'session.input_transcript.delta', delta: 'Wait' });
    socket.server({ type: 'session.output_transcript.delta', delta: 'lo' });
    socket.server({ type: 'session.input_transcript.delta', delta: ' up' });
    assert.equal((await next('output_transcript')).itemId, audio.itemId);
    assert.equal((await next('input_transcript')).text, 'Wait');
    assert.equal((await next('output_transcript')).text, 'lo');
    assert.equal((await next('input_transcript')).text, 'Wait up');
    const agent = await next('output_transcript');
    assert.deepEqual([agent.text, agent.final], ['Hello', true]);
    assert.equal((await next('response_done')).interrupted, false);
    const user = await next('input_transcript');
    assert.deepEqual([user.text, user.final], ['Wait up', true]);
    socket.server({ type: 'session.output_audio.delta', delta: 'AQACAA==' });
    assert.notEqual((await next('output_audio')).itemId, audio.itemId);
  } finally {
    unregister();
    void session.close();
  }
});

test('gpt-live maps delivery, typed text, updates and errors, and bills reported seconds', async () => {
  const { socket, session, unregister, next } = await openLive();
  try {
    socket.server({ type: 'session.started', session: { id: 'live-1' } });
    await next('session_start');
    const before = socket.sent.length;
    session.inject('context', 'silent');
    session.inject('say this', 'when_idle');
    session.sendText('hello');
    session.interrupt();
    assert.deepEqual(socket.types().slice(before), [
      'session.thinking.append',
      'session.commentary.append',
      'session.thinking.append',
      'session.instructions.append',
    ]);
    assert.match(socket.sent.at(-2).content, /"hello"/);
    const long = `${'word '.repeat(400)}${'x'.repeat(1600)}`;
    session.inject(long, 'silent');
    const parts = socket.sent.slice(before + 4).map((event) => event.content);
    assert.ok(parts.length > 2 && parts.every((part) => part.length <= 1500));
    assert.equal(parts.join('').replaceAll(' ', ''), long.replaceAll(' ', ''));

    assert.throws(() => session.update({ voice: 'halo' }), /voice/);
    session.update({ instructions: 'New rules.', tools: [], voice: 'marin' });
    assert.equal(socket.sent.at(-2).content, 'New rules.');
    assert.deepEqual(socket.sent.at(-1).session.delegation.responses.tools, []);

    socket.server(liveCall('c1', '{}'));
    await next('tool_call');
    socket.server(
      backend({ type: 'response.failed', response: { error: { message: 'overloaded' } } })
    );
    assert.equal((await next('tool_call_cancelled')).callId, 'c1');
    assert.deepEqual(await next('error'), { type: 'error', error: 'overloaded', fatal: false });
    socket.server(backend({ type: 'response.incomplete' }));
    assert.match((await next('error')).error, /delegated response failed/);
    socket.server(backend({ type: 'response.created' }));
    socket.server({ type: 'error', error: { message: 'bad append' } });
    assert.equal((await next('error')).fatal, false);
    socket.server({ type: 'session.usage.updated', usage: { seconds: 15 } });
    socket.server({ type: 'session.output_transcript.delta', delta: 'Bye' });

    socket.onSend = (event) => {
      if (event.type !== 'session.close') return;
      socket.server({ type: 'session.closed', usage: { seconds: 60 }, reason: 'client' });
    };
    const [{ usage }, again] = await Promise.all([session.close(), session.close()]);
    assert.equal(usage, again.usage);
    assert.equal(usage.audio.inputSeconds, 60);
    assert.equal(usage.cost.total, 0.05);
    assert.equal(socket.closed, true);
    assert.throws(() => session.inject('late', 'silent'), /closed/);
    const last = await rest(session);
    assert.deepEqual(
      last.map((event) => event.type),
      ['output_transcript', 'output_transcript', 'response_done']
    );
  } finally {
    unregister();
  }
});

test('gpt-live keeps only the recent history that fits', async () => {
  const socket = fakeSocket();
  const unregister = registerOpenAILive({ socket: socket.Socket });
  const long = [
    { role: 'user', content: 'old', timestamp: 1 },
    { role: 'user', content: 'x'.repeat(16_000), timestamp: 2 },
    ...history,
  ];
  const session = await connectRealtime(
    getVoiceModel('realtime', 'openai', 'gpt-live-1.2'),
    { ...context('marin'), history: long },
    { apiKey: 'k' }
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    socket.sent[0].session.input.map((item) => item.content[0].text),
    ['The code name is Falcon.', 'Falcon, got it.']
  );
  await session.close();
  unregister();
});

test('gpt-live reports failed starts, dropped sockets and unanswered closes', async () => {
  const refused = await openLive({}, { headers: { Authorization: null, 'x-test': '1' } });
  assert.deepEqual(refused.socket.init.headers, { 'x-test': '1' });
  refused.socket.server({ type: 'error', error: { message: 'no access' } });
  assert.deepEqual(await refused.next('error'), { type: 'error', error: 'no access', fatal: true });
  refused.socket.emit('close', { code: 1008, reason: 'policy' });
  assert.match((await refused.next('error')).error, /1008: policy/);
  assert.deepEqual(await rest(refused.session), []);
  await refused.session.close();
  refused.unregister();

  const controller = new AbortController();
  const silent = await openLive({ closeTimeoutMs: 5 }, { signal: controller.signal });
  silent.socket.server({ type: 'session.started', session: { id: 'live-2' } });
  await silent.next('session_start');
  controller.abort();
  assert.equal((await silent.session.close()).usage.audio.inputSeconds, 0);

  const model = getVoiceModel('realtime', 'openai', 'gpt-live-1.2');
  await assert.rejects(connectRealtime(model, context('marin'), {}), /credential/);
  await assert.rejects(
    connectRealtime(model, context('marin'), { apiKey: 'k', transport: 'webrtc' }),
    /webrtc/
  );
  await assert.rejects(
    connectRealtime(model, context('marin'), { apiKey: 'k', signal: controller.signal }),
    /aborted/
  );
  silent.unregister();
});
