import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { LanTicTacToeLocal, PrismaClient } from '@prisma/client';
import { BlockList, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { Subject } from 'rxjs';
import {
  LanTicTacToeAuthority, parseInvite, roomKey, serializeOperations,
  type MoveRequest, type RoomResult, type RoomSnapshot, type RoomUpdate, type RoundRequest,
} from './lan-ttt-room';

const localId = 'default';
const pulseMs = 1400;
type PendingMove = MoveRequest;

export function lanRoomRoute(value: unknown, interfaces = networkInterfaces()) {
  const input = typeof value === 'string' ? value.trim() : '';
  const match = /^(?:http:\/\/)?([\d.]+)(?::4173)?\/?$/.exec(input);
  const ip = match?.[1] || '';
  if (!isIPv4(ip) || !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip)) {
    throw new BadRequestException('请输入同一网段房主的局域网 IPv4 地址（4173 端口）');
  }
  let localAddress = '', bestPrefix = -1;
  for (const nic of Object.values(interfaces).flat()) {
    if (!nic || nic.internal || nic.family !== 'IPv4' || !nic.cidr) continue;
    if (nic.address === ip) throw new BadRequestException('请填写另一台 RDK 的地址');
    const prefix = Number(nic.cidr.split('/')[1]), subnet = new BlockList();
    subnet.addSubnet(nic.address, prefix, 'ipv4');
    if (prefix > bestPrefix && subnet.check(ip, 'ipv4')) {
      localAddress = nic.address;
      bestPrefix = prefix;
    }
  }
  if (!localAddress) throw new BadRequestException('对端地址不在此设备直连的局域网内');
  return { origin: `http://${ip}:4173`, localAddress };
}

export function lanRoomOrigin(value: unknown, interfaces = networkInterfaces()) {
  return lanRoomRoute(value, interfaces).origin;
}

class PeerError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function roomUrl(binding: LanTicTacToeLocal, path = '') {
  return `${binding.peer}/api/v1/rooms/${binding.roomId}${path}`;
}

async function request<T>(binding: LanTicTacToeLocal, path: string, body?: object): Promise<T> {
  const response = await fetch(roomUrl(binding, path), {
    method: body ? 'POST' : 'GET',
    headers: { 'X-BySide-Room-Key': binding.key, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(2900),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const message = typeof data?.message === 'string' ? data.message.slice(0, 120) : `房主服务返回 ${response.status}`;
    throw new PeerError(response.status, message);
  }
  return response.json() as Promise<T>;
}

function validateSnapshot(snapshot: RoomSnapshot, binding: LanTicTacToeLocal) {
  const game = snapshot?.game;
  if (snapshot?.protocolVersion !== 1 || snapshot.roomId !== binding.roomId ||
      !['waiting', 'active', 'closed'].includes(snapshot.status) ||
      typeof snapshot.roundId !== 'string' || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 ||
      !game || !Array.isArray(game.board) || game.board.length !== 9 || game.board.some(cell => ![0, 1, 2].includes(cell)) ||
      !Array.isArray(game.moves) || ![1, 2].includes(game.turn) || ![0, 1, 2].includes(game.winner) ||
      typeof game.draw !== 'boolean' || !Array.isArray(game.winningLine) || !Array.isArray(snapshot.physicalCells)) {
    throw new Error('房主棋局格式不兼容');
  }
  return snapshot;
}

/** Keep the controller and HDMI output independent from the connection to the other RDK. */
export class LanTicTacToeSession {
  readonly changes = new Subject<void>();
  private readonly write = serializeOperations();
  private readonly stopWatching: { unsubscribe: () => void };
  private binding?: LanTicTacToeLocal;
  private snapshot?: RoomSnapshot;
  private connected = false;
  private notice = '';
  private stream?: AbortController;
  private timer?: NodeJS.Timeout;
  private pulseQueued = false;
  constructor(private readonly db: PrismaClient, private readonly authority: LanTicTacToeAuthority,
    private readonly resolveOrigin = lanRoomOrigin) {
    this.stopWatching = this.authority.changes.subscribe(id => {
      if (this.binding?.roomId === id && !this.binding.peer) this.pulse();
    });
  }

  async onModuleInit() {
    const binding = await this.db.lanTicTacToeLocal.findUnique({ where: { id: localId } });
    if (binding) this.attach(binding);
    this.timer = setInterval(() => this.pulse(), pulseMs).unref();
    this.pulse();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    this.stream?.abort();
    this.stopWatching.unsubscribe();
  }

  state() {
    const binding = this.binding;
    return binding ? { seat: binding.seat, peer: binding.peer,
      invite: binding.seat === 1 && this.snapshot?.status === 'waiting' ? binding.invite : null,
      snapshot: this.snapshot ?? null, connected: this.connected, pending: Boolean(binding.pending), notice: this.notice } : null;
  }

  pulse() {
    if (!this.binding || this.pulseQueued) return;
    this.pulseQueued = true;
    void this.write(() => this.sync()).catch(() => {
      this.connected = false;
      this.changes.next();
    }).finally(() => { this.pulseQueued = false; });
  }

  private attach(binding?: LanTicTacToeLocal) {
    this.binding = binding;
    this.connected = false;
    this.notice = '';
    this.snapshot = binding?.snapshot ? JSON.parse(binding.snapshot) : undefined;
    this.stream?.abort();
    this.stream = undefined;
    if (binding?.peer && this.snapshot?.status === 'active') this.startStream(binding);
    this.changes.next();
  }

  private async storeSnapshot(snapshot: RoomSnapshot) {
    if (!this.binding) return;
    const binding = this.binding;
    validateSnapshot(snapshot, binding);
    if (this.snapshot && snapshot.revision <= this.snapshot.revision) return;
    const closed = snapshot.status === 'closed';
    this.binding = await this.db.lanTicTacToeLocal.update({ where: { id: localId },
      data: { snapshot: JSON.stringify(snapshot), ...(closed && { pending: null }) } });
    this.snapshot = snapshot;
    if (closed) {
      this.connected = false;
      this.stream?.abort();
    }
    this.changes.next();
  }

  private async sync() {
    const binding = this.binding;
    if (!binding || this.snapshot?.status === 'closed') return;
    try {
      if (!this.snapshot && binding.peer) {
        const code = parseInvite(binding.invite).code;
        await this.storeSnapshot(await request<RoomSnapshot>(binding, '/join', { code, protocolVersion: 1 }));
        this.notice = '';
      }
      const update = binding.peer ? await request<RoomUpdate>(binding, '') : await this.authority.read(binding.roomId, binding.key);
      await this.storeSnapshot(update.snapshot);
      this.connected = update.guestOnline === true && update.snapshot.status === 'active';
      if (binding.peer && this.connected && !this.stream) this.startStream(binding);
      if (this.binding?.pending && this.connected) await this.deliver();
    } catch (error) {
      this.connected = false;
      if (error instanceof PeerError && error.status >= 400 && error.status < 500) {
        this.notice = error.message;
        if (!this.snapshot) {
          await this.db.lanTicTacToeLocal.delete({ where: { id: localId } });
          this.attach();
          throw new ConflictException(error.message);
        }
      }
    } finally {
      this.changes.next();
    }
  }

  private startStream(binding: LanTicTacToeLocal) {
    const stream = new AbortController();
    this.stream = stream;
    void this.readStream(binding, stream.signal).catch(() => {}).finally(() => {
      if (this.stream === stream) this.stream = undefined;
    });
  }

  private async readStream(binding: LanTicTacToeLocal, signal: AbortSignal) {
    const deadline = new AbortController();
    let timeout = setTimeout(() => deadline.abort(), 5100);
    const streamSignal = AbortSignal.any([signal, deadline.signal]);
    try {
      const response = await fetch(roomUrl(binding, '/events'), {
        headers: { 'X-BySide-Room-Key': binding.key, Accept: 'text/event-stream' }, redirect: 'error', signal: streamSignal,
      });
      if (!response.ok || !response.body) return;
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > 16000) throw new Error('棋局事件过大');
        let end: RegExpExecArray | null;
        while ((end = /\r?\n\r?\n/.exec(buffer))) {
          const event = buffer.slice(0, end.index);
          buffer = buffer.slice(end.index + end[0].length);
          const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
          if (!data || !/^event:\s*room\.updated\s*$/m.test(event)) continue;
          const update = JSON.parse(data) as RoomUpdate;
          clearTimeout(timeout);
          timeout = setTimeout(() => deadline.abort(), 5100);
          await this.write(async () => {
            if (streamSignal.aborted || binding.key !== this.binding?.key) return;
            await this.storeSnapshot(update.snapshot);
          });
        }
      }
    } finally {
      clearTimeout(timeout);
      deadline.abort();
    }
  }

  private async createHost() {
    this.requireFree();
    const { snapshot, key, invite } = await this.authority.create();
    const data = { roomId: snapshot.roomId, seat: 1, key, invite, peer: null, pending: null, snapshot: JSON.stringify(snapshot) };
    this.attach(await this.db.lanTicTacToeLocal.upsert({ where: { id: localId }, create: data, update: data }));
    return invite;
  }

  host() {
    return this.write(async () => {
      await this.createHost();
      return this.state();
    });
  }

  preparePairHost() {
    return this.write(async () => {
      await this.releaseClosedRoom();
      if (!this.binding) return this.createHost();
      if (this.binding.seat !== 1) throw new ConflictException('本机已在其他房间，请先退出');
      return this.binding.invite;
    });
  }

  refresh() { return this.write(() => this.sync()); }

  private async releaseClosedRoom() {
    if (this.snapshot?.status !== 'closed') return;
    await this.db.lanTicTacToeLocal.delete({ where: { id: localId } });
    this.attach();
  }

  join(host: unknown, invite: unknown, paired = false) {
    return this.write(async () => {
      const peer = this.resolveOrigin(host);
      const { id, code } = parseInvite(invite);
      if (paired) await this.releaseClosedRoom();
      if (this.binding?.peer !== peer || this.binding?.roomId !== id ||
          this.binding.invite !== `${id}.${code}` || (!paired && this.snapshot)) {
        this.requireFree();
        const data = { roomId: id, seat: 2, key: roomKey(), peer, invite: `${id}.${code}`, pending: null, snapshot: null };
        this.attach(await this.db.lanTicTacToeLocal.upsert({ where: { id: localId }, create: data, update: data }));
      }
      await this.sync();
      return this.state();
    });
  }

  private requireFree() {
    if (this.binding) throw new ConflictException('请先退出本机当前房间');
  }

  move(input: MoveRequest) {
    return this.write(async () => {
      const binding = this.binding, snapshot = this.snapshot;
      if (!binding || !snapshot || !this.connected) throw new ServiceUnavailableException('两端尚未连通');
      if (binding.pending) throw new ConflictException('正在确认上一手，请稍等');
      if (snapshot.status !== 'active' || snapshot.roundId !== input.roundId ||
          snapshot.revision !== input.expectedRevision || snapshot.game.winner || snapshot.game.draw ||
          snapshot.game.turn !== binding.seat || snapshot.game.board[(input.row - 1) * 3 + input.column - 1] !== 0) {
        throw new ConflictException('当前局面不能在此格落子，请查看棋盘和轮次');
      }
      this.binding = await this.db.lanTicTacToeLocal.update({ where: { id: localId }, data: { pending: JSON.stringify(input) } });
      this.notice = '';
      this.changes.next();
      await this.deliver();
      return this.state();
    });
  }

  private async deliver() {
    const binding = this.binding;
    if (!binding?.pending) return;
    const input = JSON.parse(binding.pending) as PendingMove;
    let outcome: RoomResult;
    try {
      outcome = binding.peer ? await request<RoomResult>(binding, '/moves', input)
        : await this.authority.move(binding.roomId, binding.key, input);
    } catch (error) {
      if (!(error instanceof PeerError) || error.status >= 500) {
        this.connected = false;
        this.notice = '等待落子确认，重连后会重新核对';
        this.changes.next();
        return;
      }
      this.notice = error.message;
      this.binding = await this.db.lanTicTacToeLocal.update({ where: { id: localId }, data: { pending: null } });
      this.changes.next();
      return;
    }
    await this.storeSnapshot(outcome.snapshot);
    this.binding = await this.db.lanTicTacToeLocal.update({ where: { id: localId }, data: { pending: null } });
    this.notice = outcome.message || '';
    this.changes.next();
  }

  restart(input: RoundRequest) {
    return this.write(async () => {
      const binding = this.binding;
      if (binding?.seat !== 1 || binding.pending) throw new ConflictException('重开需由房主操作，且没有待确认落子');
      const outcome = await this.authority.restart(binding.roomId, binding.key, input);
      await this.storeSnapshot(outcome.snapshot);
      this.notice = outcome.message || '';
      this.changes.next();
      return this.state();
    });
  }

  leave(input: RoundRequest | null) {
    return this.write(async () => {
      const binding = this.binding;
      if (!binding) return null;
      if (this.snapshot && this.snapshot.status !== 'closed') {
        if (!input) throw new ConflictException('需要房间当前局次和版本');
        const outcome = binding.peer ? await request<RoomResult>(binding, '/close', input).catch(error => {
          throw new ServiceUnavailableException(error instanceof PeerError ? error.message : '暂时无法通知房主，重连后再退出');
        }) : await this.authority.close(binding.roomId, binding.key, input);
        if (!outcome.ok) {
          await this.storeSnapshot(outcome.snapshot);
          if (outcome.snapshot.status !== 'closed') throw new ConflictException(outcome.message);
        }
      }
      await this.db.lanTicTacToeLocal.delete({ where: { id: localId } });
      this.attach();
      return null;
    });
  }
}
