import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { LanTicTacToeRoom, PrismaClient } from '@prisma/client';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Observable, Subject, merge, timer } from 'rxjs';

export type Seat = 1 | 2;
type Board = {
  board: (0 | Seat)[];
  moves: { index: number; player: Seat }[];
  turn: Seat;
  winner: 0 | Seat;
  draw: boolean;
  winningLine: number[];
};
export type RoomSnapshot = {
  protocolVersion: 1;
  roomId: string;
  roundId: string;
  revision: number;
  status: 'waiting' | 'active' | 'closed';
  game: Board;
  physicalCells: number[];
};
export type RoomUpdate = { snapshot: RoomSnapshot; guestOnline: boolean };
export type RoundRequest = { requestId: string; roundId: string; expectedRevision: number };
export type MoveRequest = RoundRequest & { row: number; column: number; source: 'physical' | 'manual' };
export type RoomResult = { ok: boolean; snapshot: RoomSnapshot; message?: string };

const { createGame, playMove } = require('../../original-ui/tic-tac-toe-core.js') as {
  createGame: () => Board;
  playMove: (game: Board, index: number) => Board;
};
export const roomKey = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const parseSnapshot = (record: LanTicTacToeRoom) => JSON.parse(record.state) as RoomSnapshot;
export const validRoomId = (value: unknown): value is string => typeof value === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const validInvite = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{24}$/.test(value);
const validKey = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{43}$/.test(value);
const validRequestId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,80}$/.test(value);
const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

export function parseInvite(value: unknown) {
  const [id, code, extra] = typeof value === 'string' ? value.trim().split('.') : [];
  if (!validRoomId(id) || !validInvite(code) || extra !== undefined) throw new BadRequestException('房间码无效');
  return { id, code };
}

export function parseRound(value: Record<string, unknown>): RoundRequest {
  const { requestId, roundId, expectedRevision } = value;
  if (!validRequestId(requestId) || !validRoomId(roundId) || !integer(expectedRevision, 1, Number.MAX_SAFE_INTEGER)) {
    throw new BadRequestException('落子请求 ID、局次或版本无效');
  }
  return { requestId, roundId, expectedRevision };
}

export function parseMove(value: Record<string, unknown>): MoveRequest {
  const round = parseRound(value), { row, column, source } = value;
  if (!integer(row, 1, 3) || !integer(column, 1, 3) || (source !== 'physical' && source !== 'manual')) {
    throw new BadRequestException('格位应为第 1 至 3 行、第 1 至 3 列');
  }
  return { ...round, row, column, source };
}

export function serializeOperations() {
  let tail = Promise.resolve();
  return <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(operation);
    tail = result.then(() => {}, () => {});
    return result;
  };
}

export class LanTicTacToeAuthority {
  readonly changes = new Subject<string>();
  private readonly write = serializeOperations();
  private readonly guestSeen = new Map<string, number>();
  constructor(private readonly db: PrismaClient, private readonly now = Date.now) {}

  async create() {
    const id = randomUUID(), code = randomBytes(18).toString('base64url'), key = roomKey();
    const snapshot: RoomSnapshot = {
      protocolVersion: 1, roomId: id, roundId: randomUUID(), revision: 1,
      status: 'waiting', game: createGame(), physicalCells: [],
    };
    await this.db.lanTicTacToeRoom.create({
      data: { id, inviteHash: digest(code), hostHash: digest(key), state: JSON.stringify(snapshot) },
    });
    return { snapshot, key, invite: `${id}.${code}` };
  }

  private async record(id: string) {
    if (!validRoomId(id)) throw new NotFoundException('找不到井字棋房间');
    const record = await this.db.lanTicTacToeRoom.findUnique({ where: { id } });
    if (!record) throw new NotFoundException('找不到井字棋房间');
    return record;
  }

  private seat(record: LanTicTacToeRoom, key: unknown): Seat {
    if (validKey(key)) {
      const hash = digest(key);
      if (hash === record.hostHash) return 1;
      if (hash === record.guestHash) return 2;
    }
    throw new ForbiddenException('房间凭证无效');
  }

  private online(id: string) {
    return this.now() - (this.guestSeen.get(id) ?? -Infinity) < 5500;
  }

  async read(id: string, key: unknown, heartbeat = true): Promise<RoomUpdate> {
    const record = await this.record(id), snapshot = parseSnapshot(record);
    if (this.seat(record, key) === 2 && heartbeat && snapshot.status !== 'closed') {
      this.guestSeen.set(id, this.now());
    }
    return { snapshot, guestOnline: this.online(id) && snapshot.status === 'active' };
  }

  async join(id: string, code: unknown, key: unknown) {
    if (!validInvite(code) || !validKey(key)) throw new BadRequestException('房间码或设备凭证无效');
    return this.write(async () => {
      const room = await this.record(id);
      if (digest(code) !== room.inviteHash) throw new ForbiddenException('房间码有误');
      const snapshot = parseSnapshot(room), hash = digest(key);
      if (snapshot.status === 'closed') throw new ConflictException('该房间已结束');
      if (room.guestHash && room.guestHash !== hash) throw new ConflictException('房间已满');
      if (hash === room.hostHash) throw new ConflictException('请从另一台设备加入');
      if (!room.guestHash) {
        snapshot.status = 'active';
        snapshot.revision++;
        await this.db.lanTicTacToeRoom.update({ where: { id }, data: { guestHash: hash, state: JSON.stringify(snapshot) } });
      }
      this.guestSeen.set(id, this.now());
      this.changes.next(id);
      return snapshot;
    });
  }

  move(id: string, key: unknown, request: MoveRequest) {
    return this.apply(id, key, request, 'move', (snapshot, seat) => {
      if (snapshot.status !== 'active' || !this.online(id)) return '等待两端连通后落子';
      if (snapshot.game.turn !== seat) return '还没有轮到你';
      const index = (request.row - 1) * 3 + request.column - 1;
      const game = playMove(snapshot.game, index);
      if (game === snapshot.game) return '此格已占用或这局已结束';
      snapshot.game = game;
      if (request.source === 'physical') snapshot.physicalCells.push(index);
    });
  }

  restart(id: string, key: unknown, request: RoundRequest) {
    return this.apply(id, key, request, 'restart', (snapshot, seat) => {
      if (seat !== 1) return '请由房主重开';
      if (snapshot.status !== 'active' || !this.online(id)) return '等待对手连接后重开';
      snapshot.roundId = randomUUID();
      snapshot.game = createGame();
      snapshot.physicalCells = [];
    });
  }

  close(id: string, key: unknown, request: RoundRequest) {
    return this.apply(id, key, request, 'close', snapshot => { snapshot.status = 'closed'; });
  }

  private apply(id: string, key: unknown, request: RoundRequest, action: string,
    change: (snapshot: RoomSnapshot, seat: Seat) => string | void): Promise<RoomResult> {
    return this.write(async () => {
      const room = await this.record(id);
      const seat = this.seat(room, key);
      const receiptId = { roomId: id, requestId: request.requestId };
      const fingerprint = digest(JSON.stringify([seat, action, request]));
      const snapshot = parseSnapshot(room);
      const result = await this.db.$transaction(async tx => {
        const recorded = await tx.lanTicTacToeReceipt.findUnique({ where: { roomId_requestId: receiptId } });
        if (recorded) {
          if (recorded.fingerprint !== fingerprint) throw new ConflictException('请求 ID 已用于其他动作');
          return JSON.parse(recorded.result) as RoomResult;
        }
        let message: string | void;
        if (snapshot.roundId !== request.roundId || snapshot.revision !== request.expectedRevision) message = '棋局已变化，请查看最新棋盘';
        else if (snapshot.status === 'closed') message = '房间已结束';
        else message = change(snapshot, seat);
        if (message) return { ok: false, snapshot, message };
        snapshot.revision++;
        const result: RoomResult = { ok: true, snapshot };
        await tx.lanTicTacToeRoom.update({ where: { id }, data: { state: JSON.stringify(snapshot) } });
        await tx.lanTicTacToeReceipt.create({ data: { ...receiptId, fingerprint, result: JSON.stringify(result) } });
        return result;
      });
      if (result.ok) {
        if (result.snapshot.status === 'closed') this.guestSeen.delete(id);
        this.changes.next(id);
      }
      return result;
    });
  }

  events(id: string, key: string) {
    return new Observable<{ id: string; type: string; data: RoomUpdate }>(subscriber => {
      let loading = false, dirty = false;
      const pump = async () => {
        dirty = true;
        if (loading) return;
        loading = true;
        try {
          while (dirty && !subscriber.closed) {
            dirty = false;
            const data = await this.read(id, key, false);
            if (!subscriber.closed) subscriber.next({ id: String(data.snapshot.revision), type: 'room.updated', data });
          }
        } catch (error) { subscriber.error(error); }
        finally { loading = false; }
      };
      const updates = merge(this.changes, timer(0, 1600)).subscribe(changed => {
        if (typeof changed === 'number' || changed === id) void pump();
      });
      return () => updates.unsubscribe();
    });
  }
}
