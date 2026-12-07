import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { LanTicTacToeAuthority } from '../server/src/lan-ttt-room';

test('room authority admits O once, alternates real rules and recovers deduplicated moves after restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'byside-ttt-'));
  const file = join(dir, 'rooms.db');
  const root = resolve(__dirname, '..');
  const sql = execFileSync(join(root, 'node_modules/.bin/prisma'), ['migrate', 'diff', '--from-empty',
    '--to-schema-datamodel', join(root, 'server/prisma/schema.prisma'), '--script']);
  execFileSync('sqlite3', [file], { input: sql });
  let db = new PrismaClient({ datasourceUrl: 'file:' + file });
  try {
    let rooms = new LanTicTacToeAuthority(db);
    const { snapshot: initial, invite, key: aKey } = await rooms.create();
    const roomId = initial.roomId, bKey = 'B'.repeat(43);
    const joinCode = invite.split('.')[1];
    assert.equal(initial.status, 'waiting');
    await assert.rejects(rooms.read(roomId, bKey), /凭证/);
    await assert.rejects(rooms.join(roomId, 'A'.repeat(24), bKey), /房间码/);
    const ready = await rooms.join(roomId, joinCode, bKey);
    assert.equal((await rooms.join(roomId, joinCode, bKey)).revision, ready.revision);
    await assert.rejects(rooms.join(roomId, joinCode, 'C'.repeat(43)), /已满/);

    const place = (round: typeof ready, requestId: string, row: number, column: number) => ({
      requestId, expectedRevision: round.revision, roundId: round.roundId, row, column, source: 'physical',
    } as const);
    assert.equal((await rooms.move(roomId, bKey, place(ready, 'wrong-turn', 1, 1))).ok, false);
    const first = place(ready, 'a-center', 2, 2);
    const center = await rooms.move(roomId, aKey, first);
    assert.equal(center.ok, true);
    assert.equal(center.snapshot.game.board[4], 1);
    assert.equal(center.snapshot.game.turn, 2);
    assert.deepEqual(center.snapshot.physicalCells, [4]);
    await assert.rejects(rooms.move(roomId, aKey, { ...first, row: 1 }), /请求 ID/);
    assert.equal((await rooms.move(roomId, bKey, place(ready, 'stale', 1, 3))).ok, false);
    const occupied = await rooms.move(roomId, bKey, place(center.snapshot, 'occupied', 2, 2));
    assert.equal(occupied.ok, false);
    const upperRight = await rooms.move(roomId, bKey, place(center.snapshot, 'b-right', 1, 3));
    assert.equal(upperRight.snapshot.game.board[2], 2);
    assert.equal(upperRight.snapshot.game.turn, 1);

    await db.$disconnect();
    db = new PrismaClient({ datasourceUrl: 'file:' + file });
    rooms = new LanTicTacToeAuthority(db);
    assert.deepEqual((await rooms.read(roomId, bKey)).snapshot, upperRight.snapshot);
    assert.deepEqual(await rooms.move(roomId, aKey, first), center);
    const restarted = await rooms.restart(roomId, aKey, {
      expectedRevision: upperRight.snapshot.revision, roundId: ready.roundId, requestId: 'new-round',
    });
    assert.equal(restarted.ok, true);
    assert.notEqual(restarted.snapshot.roundId, ready.roundId);
    assert.equal(restarted.snapshot.revision, upperRight.snapshot.revision + 1);
    assert.deepEqual(restarted.snapshot.game.board, new Array(9).fill(0));
    assert.equal((await rooms.read(roomId, bKey)).snapshot.roundId, restarted.snapshot.roundId);
  } finally {
    await db.$disconnect();
    await rm(dir, { recursive: true, force: true });
  }
});
