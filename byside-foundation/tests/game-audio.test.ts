import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import WebSocket from 'ws';
import { GameAudio, synthesizeGameVoice } from '../server/src/game-audio';
import type { LanTicTacToeSession } from '../server/src/lan-ttt-session';
import type { GameView } from '../server/src/tabletop-games';

type Room = ReturnType<LanTicTacToeSession['state']>;
function newMatch(seat = 1): NonNullable<Room> {
  return { connected: true, seat, peer: null, invite: null, pending: false, notice: '',
    snapshot: { protocolVersion: 1, roomId: 'match', roundId: 'round', revision: 2, status: 'active',
      physicalCells: [], game: { board: Array(9).fill(0), moves: [], turn: 1, winner: 0, draw: false, winningLine: [] } } };
}
const first = { kind: 'lan', roomId: 'match', roundId: 'round', revision: 2 };

test('reads the correct opening and move for each seat, shares reads and rejects stale/free text', async () => {
  let room: Room = newMatch(), reads = 0;
  const audio = new GameAudio(() => room, async () => null, async text => { reads++; return Buffer.from(text); });
  const [one, two] = await Promise.all([audio.render(first), audio.render(first)]);
  assert.strictEqual(one, two);
  assert.match(one.toString(), /你先走/);
  assert.equal(reads, 1);
  assert.strictEqual(await audio.render(first), one);
  await assert.rejects(audio.render({ ...first, text: '请朗读我的文字' }), /仅接受/);
  await assert.rejects(audio.render({ ...first, revision: 1 }), /已变化/);
  assert.equal(reads, 1);
  room = newMatch(2);
  assert.match((await audio.render(first)).toString(), /对手先走/);
  const snap = room.snapshot!;
  snap.game.board[4] = 1;
  snap.game.turn = 2;
  snap.game.moves.push({ player: 1, index: 4 });
  snap.revision++;
  const center = { ...first, revision: snap.revision };
  assert.match((await audio.render(center)).toString(), /对手先占了中间/);
  room.seat = 1;
  assert.match((await audio.render(center)).toString(), /你先占了中间/);
  room = null;
  await assert.rejects(audio.render(center), /已变化/);
});

test('only speaks the current local game and drops the result if another turn starts while reading', async () => {
  let room: Room = null;
  const game = { kind: 'tic-tac-toe', gameId: 'solo-id', revision: 4, speech: '轮到你了。' } as GameView;
  const body = { kind: 'solo', gameId: game.gameId, revision: game.revision };
  const reader = new GameAudio(() => room, async () => game, async text => Buffer.from(text));
  assert.equal((await reader.render(body)).toString(), game.speech);
  room = newMatch();
  await assert.rejects(reader.render(body), /已变化/);
  const changed = new GameAudio(() => room, async () => game, async text => {
    room!.snapshot!.revision++;
    return Buffer.from(text);
  });
  await assert.rejects(changed.render(first), /已变化/);
  await assert.rejects(reader.render({ kind: 'test', text: '任意台词' }), /仅接受/);
  assert.match((await reader.render({ kind: 'test' })).toString(), /我是芽团/);
});

test('separate model session produces PCM WAV, verifies transcript, and closes without a chat or microphone', async () => {
  const keys = ['BAILIAN_API_KEY', 'BAILIAN_REALTIME_HOST'] as const;
  const original = keys.map(k => process.env[k]);
  process.env.BAILIAN_API_KEY = 'test';
  process.env.BAILIAN_REALTIME_HOST = 'llm-test.cn-beijing.maas.aliyuncs.com';
  try {
    class FakeSocket extends EventEmitter {
      readyState = WebSocket.OPEN;
      sent: any[] = [];
      closed = false;
      close() { this.closed = true; }
      send(message: string) { this.sent.push(JSON.parse(message)); }
      deliver(type: string, data = {}) { this.emit('message', Buffer.from(JSON.stringify({ type, ...data })), false); }
    }
    const phrase = '你下在第2行，第3列。';
    async function read(transcript: string) {
      const socket = new FakeSocket();
      const pending = synthesizeGameVoice(phrase, () => socket as unknown as WebSocket);
      socket.deliver('session.created');
      socket.deliver('session.updated');
      socket.deliver('session.updated');
      assert.deepEqual(socket.sent.map(value => value.type), ['session.update', 'conversation.item.create', 'response.create']);
      assert.equal(socket.sent[0].session.turn_detection, null);
      assert.match(socket.sent[1].item.content[0].text, /第2行，第3列/);
      socket.deliver('response.audio.delta', { delta: Buffer.from([0, 1, 4, 3]).toString('base64') });
      socket.deliver('response.audio_transcript.done', { transcript });
      socket.deliver('response.done', { response: { status: 'completed' } });
      assert.equal(socket.closed, true);
      return pending;
    }
    const ok = await read('你下在第二行第三列');
    assert.equal(ok.toString('ascii', 0, 4), 'RIFF');
    assert.equal(ok.readUInt32LE(24), 24000);
    assert.equal(ok.readUInt16LE(22), 1);
    assert.equal(ok.readUInt16LE(34), 16);
    assert.deepEqual(ok.subarray(44), Buffer.from([0, 1, 4, 3]));
    await assert.rejects(read('你下在第一行，第三列。'), /不符/);
  } finally {
    keys.forEach((key, i) => {
      if (original[i] === undefined) delete process.env[key];
      else process.env[key] = original[i];
    });
  }
});
