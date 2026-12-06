import assert from 'node:assert/strict';
import { test } from 'node:test';
import { playRealtimeReply } from '../original-ui/realtime-reply.mjs';

function mockAudio(t) {
  let socket;
  const sources = [];
  class Context {
    currentTime = 0;
    destination = {};
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createBuffer(_channels, count, rate) {
      assert.equal(rate, 24000);
      return { duration: count / rate, getChannelData: () => new Float32Array(count) };
    }
    createBufferSource() {
      const source = { connect() {}, start() {}, stop() { this.stopped = true; } };
      sources.push(source);
      return source;
    }
  }
  class Socket {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = 1;
    sent = [];
    constructor() { socket = this; }
    send(value) { this.sent.push(JSON.parse(value)); }
    close() { this.readyState = 3; }
  }
  for (const [name, value] of Object.entries({ AudioContext: Context, WebSocket: Socket, location: { protocol: 'http:', host: '127.0.0.1:4173' } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else delete globalThis[name]; });
  }
  return { get socket() { return socket; }, sources };
}

const nextTick = () => new Promise(resolve => setImmediate(resolve));
const ready = { type: 'session.ready', provider: 'bailian-realtime' };
const message = (socket, value) => socket.onmessage({ data: JSON.stringify(value) });

test('the browser plays original PCM, submits once, and finishes after the last audio buffer', async t => {
  const playback = mockAudio(t);
  let finished = false, playing = 0;
  const reply = playRealtimeReply('你好', { onPlay: () => playing++ }).then(result => { finished = true; return result; });
  await nextTick();
  const { socket, sources } = playback;
  socket.onopen();
  message(socket, ready);
  message(socket, ready);
  assert.equal(socket.sent[0].textOnly, true);
  assert.deepEqual(socket.sent.filter(event => event.type === 'input.text'), [{ type: 'input.text', text: '你好' }]);
  socket.onmessage({ data: new Int16Array([32, 98, -62, 112]).buffer });
  socket.onmessage({ data: new Int16Array([8, 52, -11, 37]).buffer });
  assert.equal(playing, 1);
  message(socket, { type: 'assistant.text.done', text: '你好呀' });
  message(socket, { type: 'response.done' });
  assert.equal(socket.sent.at(-1).type, 'session.close');
  assert.equal(finished, false);
  sources[0].onended();
  assert.equal(finished, false);
  sources[1].onended();
  assert.equal(await reply, '你好呀');
});

test('stopping model audio releases the connection and cancels queued sound', async t => {
  const playback = mockAudio(t);
  const abort = new AbortController();
  const reply = playRealtimeReply('你好', { signal: abort.signal });
  const rejected = assert.rejects(reply, { name: 'AbortError' });
  await nextTick();
  message(playback.socket, ready);
  playback.socket.onmessage({ data: new Int16Array([32, 98, -62, 112]).buffer });
  abort.abort();
  await rejected;
  assert.equal(playback.sources[0].stopped, true);
  assert.equal(playback.socket.readyState, 3);
});
