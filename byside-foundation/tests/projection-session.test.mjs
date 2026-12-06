import test from 'node:test';
import assert from 'node:assert/strict';
import { commandFromVoice, connectProjectionSession, gameCommand, projectionGame } from '../original-ui/projection-session.mjs';
import { renderGameProjection } from '../original-ui/game-ar-view.js';
import { createGame } from '../original-ui/tic-tac-toe-core.js';

class TestStream extends EventTarget {
  static current;
  constructor(path) { super(); this.path = path; TestStream.current = this; }
  publish(snapshot) {
    this.dispatchEvent(new MessageEvent('presentation.updated', { data: JSON.stringify(snapshot) }));
  }
  close() { this.closed = true; }
}

const game = { gameId: 'test-game', revision: 7, voiceControlled: true, kind: 'tic-tac-toe', game: createGame() };
const presentation = (revision, view = game, sessionId = 'default') => ({
  sessionId, revision, game: view, voice: null, companion: { speech: '你好' },
});

test('presentation initializes from API and keeps newer SSE state when a stale response arrives', async () => {
  const rendered = [];
  let finish;
  const client = connectProjectionSession('default', state => rendered.push(state), {
    fetcher: () => new Promise(resolve => { finish = resolve; }),
    EventStream: TestStream,
  });
  assert.equal(TestStream.current.path, '/api/v1/sessions/default/presentation/events');
  const first = client.refresh();
  finish(Response.json(presentation(7)));
  await first;
  const later = client.refresh();
  TestStream.current.publish(presentation(9, null));
  finish(Response.json(presentation(8)));
  await later;
  TestStream.current.publish(presentation(10, game, 'unrelated'));
  TestStream.current.publish(presentation(6));
  assert.deepEqual(rendered.map(value => value.revision), [7, 9]);
  assert.equal(client.snapshot().game, null);
  client.close();
  assert.equal(TestStream.current.closed, true);
});

test('mouse and voice send the same revision-checked move, and a conflict reloads the board', async () => {
  const requests = [];
  const fromClick = gameCommand('place', game, { row: 2, column: 3 });
  const fromVoice = commandFromVoice({
    name: 'operate_tabletop_game', arguments: '{"action":"place","row":2,"column":3}',
  }, game);
  assert.deepEqual(fromVoice, fromClick);
  const client = connectProjectionSession('default', () => {}, {
    fetcher(path, options) {
      requests.push({ path, options });
      return options.method === 'POST'
        ? Response.json({ ok: false, code: 'STALE_GAME', message: '棋局已变化' })
        : Response.json(presentation(8));
    },
    EventStream: TestStream,
  });
  const result = await client.action(fromClick.name, fromClick.input, 'click-1');
  assert.equal(result.code, 'STALE_GAME');
  assert.equal(requests[0].path, '/api/v1/extensions/games/actions/place');
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    requestId: 'click-1', sessionId: 'default',
    input: { gameId: 'test-game', expectedRevision: 7, row: 2, column: 3 },
  });
  assert.equal(client.snapshot().revision, 8);
  client.close();
});

test('only the control renderer exposes playable empty cells', () => {
  const state = projectionGame(game);
  assert.doesNotMatch(renderGameProjection(state), /data-projection-cell/);
  assert.equal(renderGameProjection(state, { interactive: true }).match(/data-projection-cell/g)?.length, 9);
  const occupied = { ...game, game: { ...game.game, board: [1, ...game.game.board.slice(1)] } };
  assert.doesNotMatch(renderGameProjection(projectionGame(occupied), { interactive: true }), /data-projection-cell="0"/);
});

test('the HTTP LAN control can send game actions without crypto.randomUUID', async t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const getRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues } });
  t.after(() => Object.defineProperty(globalThis, 'crypto', descriptor));

  const requests = [];
  const client = connectProjectionSession('default', () => {}, {
    fetcher(_path, options) {
      if (options.method === 'POST') requests.push(JSON.parse(options.body));
      return Response.json(options.method === 'POST' ? { ok: true } : presentation(8));
    },
    EventStream: TestStream,
  });
  t.after(() => client.close());

  await client.action('start', { game: 'tic-tac-toe' });
  await client.action('operate', { action: 'end' });
  assert.equal(requests.length, 2);
  assert.ok(requests.every(({ requestId }) => /^[a-f0-9-]{32,36}$/.test(requestId)));
  assert.notEqual(requests[0].requestId, requests[1].requestId);
});
