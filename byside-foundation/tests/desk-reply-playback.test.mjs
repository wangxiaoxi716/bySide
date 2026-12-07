import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGameAnnouncements, createReplyPlayback } from '../original-ui/desk-reply-playback.mjs';

test('a confirmed move arriving during an announcement is spoken next', async () => {
  const played = [];
  const complete = [];
  const playback = createReplyPlayback({
    play(text) {
      played.push(text);
      return new Promise(resolve => complete.push(() => resolve({ status: 'ended' })));
    },
  });
  playback.announce('对手下在中间。', true);
  playback.announce('你选了右上角。', true);
  assert.deepEqual(played, ['对手下在中间。']);
  complete.shift()();
  await Promise.resolve();
  assert.deepEqual(played, ['对手下在中间。', '你选了右上角。']);
  complete.shift()();
});
import { createGame, playMove } from '../original-ui/tic-tac-toe-core.js';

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

test('game comments use local speech and yield to a new chat reply', async () => {
  const spoken = [];
  let commentSignal;
  const output = createReplyPlayback({
    play(text, { signal, localOnly }) {
      spoken.push([text, Boolean(localOnly)]);
      if (!localOnly) return Promise.resolve({ status: 'ended' });
      commentSignal = signal;
      return new Promise(resolve => signal.addEventListener('abort', () => resolve({ status: 'cancelled' }), { once: true }));
    },
  });
  output.receive([]);
  output.announce('关闭状态');
  output.enable(true);
  output.announce('这一手挡得真稳。');
  output.announce('忽略重叠播报');
  output.receive([{ id: 'reply', role: 'assistant', text: '在呢，有什么想聊的吗？' }]);
  assert.equal(commentSignal.aborted, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(spoken, [['这一手挡得真稳。', true], ['在呢，有什么想聊的吗？', false]]);
});

test('board audio announces each confirmed solo turn and skips old games and reconnect snapshots', () => {
  const spoken = [];
  const output = createGameAnnouncements((text, source) => spoken.push([text, source]));
  const solo = (revision, moves, speech) => ({ gameId: 'local', kind: 'tic-tac-toe', revision, speech,
    game: moves.reduce(playMove, createGame()) });
  output.room({ room: null, board: {} });
  output.solo(solo(1, [], '你先走。'));
  output.solo(solo(2, [4, 0], '我下在左上，轮到你了。'));
  output.solo(solo(2, [4, 0], '我下在左上，轮到你了。'));
  output.solo(null);
  output.solo(solo(3, [4, 0, 5, 3], '断线期间的棋步。'));
  output.solo(solo(4, [4, 0, 5, 3, 6, 2], '我下在右上。'));
  assert.deepEqual(spoken, [['我下在左上，轮到你了。', 'solo'], ['我下在右上。', 'solo']]);
});

test('room moves announce once per confirmed revision and suppress background solo moves', () => {
  const spoken = [];
  const output = createGameAnnouncements((text, source) => spoken.push([text, source]));
  const room = (revision, moves) => ({ board: {}, room: { seat: 1, connected: true, snapshot: {
    revision, roomId: 'r', roundId: 'round', status: 'active', game: moves.reduce(playMove, createGame()),
  } } });
  output.room(room(2, []));
  output.solo({ kind: 'tic-tac-toe', gameId: 'hidden', revision: 1, game: createGame() });
  output.solo({ kind: 'tic-tac-toe', gameId: 'hidden', revision: 2, game: playMove(createGame(), 4), speech: '隐藏对局。' });
  output.room(room(3, [4]));
  output.room(room(3, [4]));
  output.room(null);
  output.room(room(4, [4, 0]));
  assert.deepEqual(spoken, [['你先占了中间，这一步落得稳。', 'lan']]);
});

test('explicit board audio works while system chat playback is disabled', async () => {
  const spoken = [];
  const output = createReplyPlayback({ play: async text => { spoken.push(text); return { status: 'ended' }; } });
  output.announce('棋步播报', true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(spoken, ['棋步播报']);
});

test('new LAN rounds announce the opening once; a refreshed or reconnected console skips it', () => {
  const heard = [];
  const output = createGameAnnouncements((text, source, request) => heard.push([text, request]));
  const state = (roundId, connected, status = 'active', revision = 2) => ({
    board: {}, room: { seat: 2, connected, snapshot: { roomId: 'pair', roundId, status, revision, game: createGame() } },
  });
  output.room(state('one', false, 'waiting'));
  output.room(state('one', false));
  output.room(state('one', true));
  output.room(state('one', true));
  output.room(null);
  output.room(state('one', true));
  output.room(state('two', true, 'active', 4));
  assert.deepEqual(heard.map(([, request]) => request), [
    { kind: 'lan', roomId: 'pair', roundId: 'one', revision: 2 },
    { kind: 'lan', roomId: 'pair', roundId: 'two', revision: 4 },
  ]);
  assert.ok(heard.every(([text]) => text.includes('对手先走')));
  const late = createGameAnnouncements(() => assert.fail('a refreshed console must skip an existing opening'));
  late.room(state('two', false));
  late.room(state('two', true));
});

test('a queued move retains its own model audio request', async () => {
  const played = [], complete = [];
  const playback = createReplyPlayback({ play(text, { gameAudioRequest }) {
    played.push(gameAudioRequest);
    return new Promise(resolve => complete.push(() => resolve({ status: 'ended' })));
  } });
  const one = { kind: 'solo', gameId: 'one', revision: 2 }, two = { ...one, revision: 3 };
  playback.announce('第一手', true, one);
  playback.announce('第二手', true, two);
  complete.shift()();
  await Promise.resolve();
  assert.deepEqual(played, [one, two]);
  complete.shift()();
});

test('guest reconnecting to the same room reads a new empty round and never replays moves from the outage', () => {
  const calls = [];
  const output = createGameAnnouncements((_text, _source, request) => calls.push(request));
  const state = (roomId, roundId, revision, moves = [], connected = true) => ({ board: {}, room: {
    connected, seat: 2, snapshot: { roomId, roundId, revision, status: 'active', game: moves.reduce(playMove, createGame()) },
  } });
  output.room(state('room', 'a', 2));
  output.room(null);
  output.room(state('room', 'b', 3, [], false)); // host restarted during the outage
  output.room(null); // another interruption before we can play
  output.room(state('room', 'b', 3));
  output.room(null);
  output.room(state('room', 'b', 3)); // same empty round
  output.room(null);
  output.room(state('room', 'b', 4, [4])); // same round already advanced
  output.room(null);
  output.room(state('room', 'c', 6, [4])); // next round already advanced
  output.room(null);
  output.room(state('unseen-room', 'd', 7)); // no observed transition for this room
  assert.deepEqual(calls, [{ kind: 'lan', roomId: 'room', roundId: 'b', revision: 3 }]);
});
