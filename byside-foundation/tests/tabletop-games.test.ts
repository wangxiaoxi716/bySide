import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { readGameView, runGameAction } from '../server/src/tabletop-games';

test('shared game commands persist, reject stale revisions, and apply a concurrent retry once', { timeout: 30000 }, async () => {
  const root = resolve(__dirname, '..');
  const dir = await mkdtemp(join(tmpdir(), 'byside-game-'));
  const database = join(dir, 'game.db');
  const prisma = join(root, 'node_modules/.bin/prisma');
  const schema = join(root, 'server/prisma/schema.prisma');
  const db = new PrismaClient({ datasourceUrl: `file:${database}` });
  const scope = { sessionId: 'default' };
  const run = (action: string, requestId: string, input: object) => runGameAction(db, action, { ...scope, requestId, input });
  try {
    const sql = execFileSync(prisma, ['migrate', 'diff', '--from-empty', '--to-schema-datamodel', schema, '--script'], { cwd: dir });
    execFileSync('sqlite3', [database], { input: sql });
    assert.equal(await readGameView(db, scope.sessionId), null);
    const opened = await run('start', 'open', { game: 'tic-tac-toe' });
    assert.equal(opened.changed, true);
    assert.equal(opened.view?.kind, 'tic-tac-toe');
    const position = { gameId: opened.view!.gameId, expectedRevision: opened.revision };
    const move = { ...position, row: 2, column: 2, suggestion: { index: 4 } };
    const [placed, retry, stale] = await Promise.all([
      run('place', 'center', move),
      run('place', 'center', move),
      run('place', 'other', { ...position, row: 1, column: 1 }),
    ]);
    assert.equal(placed.changed, true);
    assert.equal(retry.changed, false);
    assert.deepEqual(retry.view, placed.view);
    assert.equal(stale.code, 'STALE_GAME');
    assert.deepEqual(stale.view, placed.view);
    assert.equal(placed.revision, opened.revision + 1);
    const board = placed.view!.game.board as number[];
    assert.equal(board[4], 1);
    assert.equal(board.filter(cell => cell === 2).length, 1, 'illegal visual suggestion falls back to the rules');
    await assert.rejects(run('place', 'center', { ...move, column: 1 }), /请求 ID 已用于其他游戏操作/);
    await assert.rejects(run('place', 'invalid', { ...position, row: '2', column: 2 }), /行号无效/);

    const reopened = new PrismaClient({ datasourceUrl: `file:${database}` });
    try {
      assert.deepEqual(await readGameView(reopened, scope.sessionId), placed.view);
    } finally { await reopened.$disconnect(); }

    const ended = await run('operate', 'end', { gameId: position.gameId, expectedRevision: placed.revision, action: 'end' });
    assert.equal(ended.changed, true);
    assert.equal(ended.view, null);
    assert.equal((await run('status', 'empty', {})).revision, placed.revision + 1);
    const chess = await run('start', 'gomoku', { game: 'chess' });
    assert.equal(chess.view?.kind, 'chess');
    const chessMove = await run('place', 'chess-center', { gameId: chess.view!.gameId, expectedRevision: chess.revision, row: 8, column: 8 });
    assert.equal(chessMove.userMove, 'H8');
    const town = await run('start', 'town', { game: 'monopoly' });
    const rolled = await run('operate', 'town-roll', { gameId: town.view!.gameId, expectedRevision: town.revision, action: 'roll' });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.changed, true);
    assert.equal(rolled.view?.kind, 'monopoly');
  } finally {
    await db.$disconnect();
    await rm(dir, { recursive: true, force: true });
  }
});
