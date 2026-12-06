import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReplyPlayback } from '../original-ui/desk-reply-playback.mjs';

test('the console reads only new assistant replies and never replays the same history', async () => {
  const spoken = [];
  const output = createReplyPlayback({
    play: async (text, { onStart }) => {
      spoken.push(text);
      onStart();
      return { status: 'ended' };
    },
  });
  const history = [{ id: 'old', role: 'assistant', text: '上一次的回复' }];
  output.receive(history);
  output.enable(true);
  const incoming = [...history, { id: 'request', role: 'user', text: '你好' }, { id: 'new', role: 'assistant', text: '在呢' }];
  output.receive(incoming);
  output.receive(incoming);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(spoken, ['在呢']);
});

test('turning output off stops the current reply and discards the queued reply', async () => {
  const spoken = [];
  let currentSignal;
  const output = createReplyPlayback({
    play: (text, { signal }) => new Promise(resolve => {
      spoken.push(text);
      currentSignal = signal;
      signal.addEventListener('abort', () => resolve({ status: 'cancelled' }), { once: true });
    }),
  });
  output.receive([]);
  output.enable(true);
  output.receive([{ id: '1', role: 'assistant', text: '第一条' }, { id: '2', role: 'assistant', text: '第二条' }]);
  output.enable(false);
  assert.equal(currentSignal.aborted, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(spoken, ['第一条']);
});
