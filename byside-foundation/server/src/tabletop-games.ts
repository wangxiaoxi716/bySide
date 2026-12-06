import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';

type GameKind = 'chess' | 'tic-tac-toe' | 'monopoly';
type GameOperation = 'roll' | 'buy' | 'skip' | 'continue' | 'undo' | 'restart' | 'end' | 'status';
type Suggestion = { index?: number; feedback?: string };
type GameState = Record<string, unknown>;
type Snapshot = {
  kind: GameKind; game: GameState; mode: 'solo' | 'pet'; speech: string;
  lastCard: unknown; lastRoll: unknown; voiceControlled: true;
};
export type GameView = Snapshot & { gameId: string; revision: number };
export interface GameActionResult extends Record<string, unknown> {
  ok: boolean;
  message: string;
  view: GameView | null;
  revision: number;
  changed: boolean;
  code?: 'STALE_GAME';
}

type Position = { gameId: string; expectedRevision: number };
type Command =
  | { action: 'start'; input: { game: GameKind } }
  | { action: 'place'; input: Position & { row: number; column: number; suggestion?: Suggestion } }
  | { action: 'operate'; input: Position & { action: GameOperation } }
  | { action: 'status'; input: Record<string, never> };

export type TextGameCommand =
  | Extract<Command, { action: 'start' }>
  | { action: 'place'; input: { row: number; column: number } }
  | { action: 'operate'; input: { action: GameOperation } };

const gameNames = { 五子棋: 'chess', 井字棋: 'tic-tac-toe', 大富翁: 'monopoly' } as const;
const textOperations = new Map<string, GameOperation>([
  ['退出桌游', 'end'], ['结束游戏', 'end'], ['结束这局', 'end'],
  ['掷骰子', 'roll'], ['扔骰子', 'roll'], ['悔棋', 'undo'],
  ['购买地块', 'buy'], ['跳过购买', 'skip'], ['重新开局', 'restart'],
]);

export function textGameCommand(value: string): TextGameCommand | null {
  const text = value.normalize('NFKC').replace(/[\s,，。!！?？、:：]/g, '')
    .replace(/^(?:hello|hi|嗨|你好)?芽团(?:你好)?/i, '');
  const start = /^(?:我想要?|我要|我想和你|我们|咱们|请|帮我|陪我|和我|跟我|一起)?(?:一起)?(?:开始|打开|玩|下|来)?(?:一盘|一局)?(五子棋|井字棋|大富翁)(?:吧|呀|好吗)?$/.exec(text);
  if (start) return { action: 'start', input: { game: gameNames[start[1] as keyof typeof gameNames] } };
  const position = text.replace(/^(?:我下在|下在|放在|落子)/, '');
  const location = /^第?([1-9]|1[0-5])行第?([1-9]|1[0-5])列$/.exec(position);
  if (location) return { action: 'place', input: { row: Number(location[1]), column: Number(location[2]) } };
  const coordinate = /^([A-O])([1-9]|1[0-5])$/i.exec(position);
  if (coordinate) return {
    action: 'place', input: { row: Number(coordinate[2]), column: coordinate[1].toUpperCase().charCodeAt(0) - 64 },
  };
  const action = textOperations.get(text);
  return action ? { action: 'operate', input: { action } } : null;
}

type ToolResult = { ok: boolean; message?: string } & Record<string, unknown>;
// The shared controller has no browser dependencies. Node 22 loads the same ES module as the UI.
const { createVoiceGameController } = require('../../original-ui/voice-games.js') as {
  createVoiceGameController(options?: { initialSnapshot: Snapshot | null }): {
    snapshot(): Snapshot | null;
    revision(): number;
    handleTool(tool: { name: string; arguments: string }): ToolResult;
    placePhysical(row: number, column: number, suggestion?: Suggestion): ToolResult;
  };
};

const kinds: readonly string[] = ['chess', 'tic-tac-toe', 'monopoly'];
const operations: readonly string[] = ['roll', 'buy', 'skip', 'continue', 'undo', 'restart', 'end', 'status'];
const queues = new WeakMap<PrismaClient, Promise<void>>();

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException(`${label}须为 JSON 对象`);
  return value as Record<string, unknown>;
}

function identifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,100}$/.test(value)) throw new BadRequestException(`${label}无效`);
  return value;
}

function integer(value: unknown, label: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new BadRequestException(`${label}无效`);
  return value;
}

function parseCommand(action: string, input: Record<string, unknown>): Command {
  if (action === 'start') {
    if (typeof input.game !== 'string' || !kinds.includes(input.game)) throw new BadRequestException('请选择五子棋、井字棋或大富翁');
    return { action, input: { game: input.game as GameKind } };
  }
  if (action === 'status') return { action, input: {} };
  if (action !== 'place' && action !== 'operate') throw new NotFoundException('游戏动作不存在');
  const gameId = identifier(input.gameId, '棋局 ID');
  const expectedRevision = integer(input.expectedRevision, '棋局版本', 1);
  if (action === 'operate') {
    if (typeof input.action !== 'string' || !operations.includes(input.action)) throw new BadRequestException('游戏操作无效');
    return { action, input: { gameId, expectedRevision, action: input.action as GameOperation } };
  }
  const row = integer(input.row, '行号', 1, 15), column = integer(input.column, '列号', 1, 15);
  let suggestion: Suggestion | undefined;
  if (input.suggestion != null) {
    const candidate = object(input.suggestion, '视觉建议');
    suggestion = {};
    if (candidate.index != null) suggestion.index = integer(candidate.index, '建议位置', 0, 224);
    if (candidate.feedback != null) {
      if (typeof candidate.feedback !== 'string' || candidate.feedback.length > 60) throw new BadRequestException('视觉反馈无效');
      suggestion.feedback = candidate.feedback.trim();
    }
  }
  return { action, input: { gameId, expectedRevision, row, column, suggestion } };
}

function sessionKey(sessionId: unknown): string {
  if (sessionId !== 'default') throw new NotFoundException('陪伴会话不存在');
  return sessionId;
}

function toView(record: { gameId: string; revision: number; view: string | null } | null): GameView | null {
  if (!record?.view) return null;
  return { ...(JSON.parse(record.view) as Snapshot), gameId: record.gameId, revision: record.revision };
}

export async function readGameView(db: PrismaClient, sessionId: string): Promise<GameView | null> {
  return toView(await db.gameSession.findUnique({ where: { sessionId: sessionKey(sessionId) } }));
}

export async function runTextGameAction(db: PrismaClient, command: TextGameCommand, requestId: string) {
  const sessionId = 'default';
  // A retry may arrive after the game action succeeded and advanced the board revision.
  const recorded = await db.gameCommand.findUnique({ where: { sessionId_requestId: { sessionId, requestId } } });
  if (recorded) return { ...(JSON.parse(recorded.result) as GameActionResult), changed: false };
  if (command.action === 'start') return runGameAction(db, command.action, { requestId, sessionId, input: command.input });
  const view = await readGameView(db, sessionId);
  if (!view) return { ok: false, message: '请先选一局五子棋、井字棋或大富翁。', changed: false, revision: 0, view: null };
  const input = { ...command.input, gameId: view.gameId, expectedRevision: view.revision };
  return runGameAction(db, command.action, { requestId, sessionId, input });
}

function operate(command: Command, old: GameView | null, revision: number): GameActionResult {
  const controller = createVoiceGameController({ initialSnapshot: old });
  const input = command.input;
  if ('gameId' in input && (!old || old.gameId !== input.gameId || old.revision !== input.expectedRevision)) {
    return { ok: false, code: 'STALE_GAME', message: '棋局已变化，请根据当前棋盘再操作。', view: old, revision, changed: false };
  }
  let outcome: ToolResult;
  switch (command.action) {
    case 'start':
      outcome = controller.handleTool({ name: 'open_tabletop_game', arguments: JSON.stringify(command.input) });
      break;
    case 'place':
      outcome = old?.kind === 'monopoly'
        ? { ok: false, message: '大富翁请掷骰子或决定是否购买。' }
        : controller.placePhysical(command.input.row, command.input.column, command.input.suggestion);
      break;
    default:
      outcome = controller.handleTool({ name: 'operate_tabletop_game', arguments: JSON.stringify({ action: command.action === 'status' ? 'status' : command.input.action }) });
  }
  const changed = controller.revision() > 0;
  if (!changed) return { ...outcome, message: outcome.message ?? old?.speech ?? '', view: old, revision, changed };

  const next = controller.snapshot();
  const replacing = !old || command.action === 'start' || (command.action === 'operate' && command.input.action === 'restart');
  const view = next ? { ...next, gameId: replacing ? randomUUID() : old.gameId, revision: revision + 1 } : null;
  return { ...outcome, message: outcome.message ?? next?.speech ?? '', view, revision: revision + 1, changed };
}

export async function runGameAction(db: PrismaClient, action: string, body: unknown): Promise<GameActionResult> {
  const payload = object(body, '动作请求');
  const sessionId = sessionKey(payload.sessionId);
  const requestId = identifier(payload.requestId, '请求 ID');
  const command = parseCommand(action, object(payload.input, '动作输入'));
  if (command.action === 'status') {
    const current = await db.gameSession.findUnique({ where: { sessionId } });
    return operate(command, toView(current), current?.revision ?? 0);
  }
  const fingerprint = createHash('sha256').update(JSON.stringify(command)).digest('hex');
  const key = { sessionId, requestId };
  // One writer per local store avoids competing SQLite read-to-write upgrades.
  const before = queues.get(db) ?? Promise.resolve();
  const transaction = before.then(() => db.$transaction(async tx => {
    const previous = await tx.gameCommand.findUnique({ where: { sessionId_requestId: key } });
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new ConflictException('请求 ID 已用于其他游戏操作');
      return { ...(JSON.parse(previous.result) as GameActionResult), changed: false };
    }

    const current = await tx.gameSession.findUnique({ where: { sessionId } });
    const result = operate(command, toView(current), current?.revision ?? 0);
    if (result.changed) {
      const update = {
        revision: result.revision,
        gameId: result.view?.gameId ?? current?.gameId ?? '',
        view: result.view ? JSON.stringify(result.view) : null,
      };
      await tx.gameSession.upsert({ where: { sessionId }, update, create: { sessionId, ...update } });
    }
    await tx.gameCommand.create({ data: { ...key, fingerprint, result: JSON.stringify(result) } });
    return result;
  }));
  const tail = transaction.then(() => undefined, () => undefined);
  queues.set(db, tail);
  try {
    return await transaction;
  } finally {
    if (queues.get(db) === tail) queues.delete(db);
  }
}
