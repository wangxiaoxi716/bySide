import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGame, playMove } from '../original-ui/tic-tac-toe-core.js';
import { lanTicTacToeFeedback, newlyConfirmedMove } from '../original-ui/lan-ttt-feedback.mjs';

function room(indices, seat = 1) {
  return { seat, connected: true, snapshot: {
    roomId: 'room', roundId: 'round', status: 'active', revision: 2 + indices.length,
    game: indices.reduce(playMove, createGame()),
  } };
}

test('opening and positional feedback are written from the local seat', () => {
  assert.match(lanTicTacToeFeedback(room([], 1)).text, /你先走/);
  assert.match(lanTicTacToeFeedback(room([], 2)).text, /对手先走/);
  assert.match(lanTicTacToeFeedback(room([4], 1)).text, /你先占了中间/);
  assert.match(lanTicTacToeFeedback(room([4], 2)).text, /对手先占了中间/);
  assert.match(lanTicTacToeFeedback(room([4, 8], 2)).text, /角落/);
});

test('blocking, threats and simultaneous threats are grounded in the rules', () => {
  assert.match(lanTicTacToeFeedback(room([0, 3, 1, 2], 2)).text, /挡住了.*一条线/);
  assert.match(lanTicTacToeFeedback(room([0, 3, 1, 2], 1)).text, /对手挡住了.*一条线/);
  assert.match(lanTicTacToeFeedback(room([0, 4, 1], 1)).text, /再添一颗/);
  assert.match(lanTicTacToeFeedback(room([0, 4, 8, 3, 2], 1)).text, /两条连线机会/);
});

test('win, loss and draw have distinct feedback on both ends', () => {
  const won = [4, 2, 0, 1, 8];
  assert.equal(lanTicTacToeFeedback(room(won, 1)).motion, 'happy');
  assert.match(lanTicTacToeFeedback(room(won, 1)).text, /连成一线啦/);
  assert.match(lanTicTacToeFeedback(room(won, 2)).text, /对手先连成一线/);
  assert.match(lanTicTacToeFeedback(room([0, 1, 2, 4, 3, 5, 7, 6, 8])).text, /平局/);
});

test('only the next live move may be spoken, even when snapshots are repeated or restored', () => {
  const opening = room([]), move = room([4]);
  assert.equal(newlyConfirmedMove(opening, move), true);
  assert.equal(newlyConfirmedMove(undefined, move), false);
  assert.equal(newlyConfirmedMove(move, structuredClone(move)), false);
  assert.equal(newlyConfirmedMove(opening, { ...move, pending: true, snapshot: opening.snapshot }), false);
  assert.equal(newlyConfirmedMove(opening, room([4, 8])), false);
  assert.equal(newlyConfirmedMove({ ...opening, connected: false }, move), false);
  assert.equal(newlyConfirmedMove(opening, { ...move, snapshot: { ...move.snapshot, roundId: 'new' } }), false);
  assert.equal(lanTicTacToeFeedback({ ...move, snapshot: { ...move.snapshot, status: 'closed' } }), null);
});
