import { BadRequestException, Body, ConflictException, Controller, Inject, Post, Res, ServiceUnavailableException } from '@nestjs/common';
import type { Response } from 'express';
import WebSocket from 'ws';
import type { LanTicTacToeSession } from './lan-ttt-session';
import type { GameView } from './tabletop-games';
import { bailianHost } from './realtime';

type Room = ReturnType<LanTicTacToeSession['state']>;
const { lanTicTacToeFeedback } = require('../../original-ui/lan-ttt-feedback.mjs') as {
  lanTicTacToeFeedback(room: Room): { text: string } | null;
};

const audition = '你好，我是芽团。现在可以听到我的棋局播报啦。';
const stale = () => new ConflictException('棋局已变化，已跳过这次播报');
const unavailable = (message: string) => new ServiceUnavailableException(message);

function wav(pcm: Buffer) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.length, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(24000, 24); head.writeUInt32LE(48000, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

function spokenWords(value: string) {
  const digits = '零一二三四五六七八九';
  return value.normalize('NFKC').toLowerCase().replace(/\d+/g, raw => {
    const n = Number(raw);
    if (n < 10) return digits[n];
    if (n < 20) return '十' + (digits[n % 10] === '零' ? '' : digits[n % 10]);
    return raw;
  }).replace(/[\p{P}\p{Z}\s]/gu, '');
}

/** A short standalone model read, with no chat mutations, images, tools or microphone input. */
export async function synthesizeGameVoice(text: string, connect = (url: string, key: string) =>
  new WebSocket(url, { headers: { Authorization: `Bearer ${key}` }, maxPayload: 1024 * 1024, handshakeTimeout: 7000 })) {
  const host = bailianHost(), key = process.env.BAILIAN_API_KEY;
  if (!host || !key) throw unavailable('此 RDK 尚未配置百炼模型原声');
  const socket = connect(`wss://${host}/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime`, key);
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0, transcript = '', settled = false, requested = false;
    const timer = setTimeout(() => finish('百炼棋局原声生成超时'), 17000);
    function finish(error?: string) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket.readyState === WebSocket.OPEN) socket.close();
      else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      if (error) reject(unavailable(error));
      else resolve(wav(Buffer.concat(chunks, size)));
    }
    const send = (event: object) => socket.send(JSON.stringify(event));
    socket.on('error', () => finish('连接百炼棋局原声失败'));
    socket.on('close', () => finish('百炼棋局原声连接已中断'));
    socket.on('message', (data, binary) => {
      if (settled) return;
      if (binary) return finish('百炼返回了无效的音频事件');
      let event;
      try { event = JSON.parse(data.toString()); } catch { return finish('百炼返回了无效的音频事件'); }
      switch (event?.type) {
        case 'session.created':
          send({ type: 'session.update', session: { modalities: ['text', 'audio'],
            voice: process.env.BAILIAN_REALTIME_VOICE || 'Tina', turn_detection: null,
            instructions: '你是芽团的棋局播报员。请用自然、亲切的普通话，逐字朗读给定台词。只读台词，保留原有坐标。' } });
          break;
        case 'session.updated':
          if (requested) return;
          requested = true;
          send({ type: 'conversation.item.create', item: { type: 'message', role: 'user',
            content: [{ type: 'input_text', text: `请逐字朗读这句台词：${JSON.stringify(text)}` }] } });
          send({ type: 'response.create' });
          break;
        case 'response.audio.delta': {
          if (typeof event.delta !== 'string') return finish('百炼返回了无效的音频');
          const pcm = Buffer.from(event.delta, 'base64');
          size += pcm.length;
          if (size > 48000 * 30) return finish('棋局原声超出长度限制');
          chunks.push(pcm);
          break;
        }
        case 'response.audio_transcript.delta':
          if (typeof event.delta === 'string') transcript = (transcript + event.delta).slice(0, 1000);
          break;
        case 'response.audio_transcript.done':
          if (typeof event.transcript === 'string') transcript = event.transcript.slice(0, 1000);
          break;
        case 'response.done':
          if (event.response?.status && event.response.status !== 'completed') return finish('百炼未完整生成棋局原声');
          if (!size || size % 2) return finish('百炼没有返回完整音频');
          if (spokenWords(transcript) !== spokenWords(text)) return finish('百炼原声与当前棋局台词不符，已跳过本次播报');
          finish();
          break;
        case 'error':
          finish('百炼棋局原声服务返回错误，请检查联网、模型授权和额度');
      }
    });
  });
}

export class GameAudio {
  private readonly audio = new Map<string, Buffer>();
  private readonly pending = new Map<string, Promise<Buffer>>();
  private readonly failedUntil = new Map<string, number>();
  constructor(private readonly room: () => Room, private readonly solo: () => Promise<GameView | null>,
    private readonly read = synthesizeGameVoice) {}

  private async line(body: Record<string, unknown>) {
    const fields = body.kind === 'lan' ? ['kind', 'roomId', 'roundId', 'revision'] :
      body.kind === 'solo' ? ['kind', 'gameId', 'revision'] : ['kind'];
    if (Object.keys(body).some(key => !fields.includes(key))) throw new BadRequestException('仅接受棋局事件标识');
    if (body.kind === 'test') return audition;
    const room = this.room();
    if (body.kind === 'lan') {
      const snap = room?.snapshot;
      if (!room?.connected || snap?.status !== 'active' || body.roomId !== snap.roomId ||
          body.roundId !== snap.roundId || body.revision !== snap.revision) throw stale();
      const feedback = lanTicTacToeFeedback(room);
      if (!feedback) throw stale();
      return feedback.text;
    }
    if (body.kind === 'solo') {
      const game = await this.solo();
      if (room || !game || !['tic-tac-toe', 'chess'].includes(game.kind) || body.gameId !== game.gameId ||
          body.revision !== game.revision || !game.speech?.trim() || game.speech.length > 200) throw stale();
      return game.speech.trim();
    }
    throw new BadRequestException('请选择有效的棋局播报');
  }

  async render(body: Record<string, unknown>) {
    const text = await this.line(body);
    const key = JSON.stringify([process.env.BAILIAN_REALTIME_VOICE || 'Tina', text]);
    const cached = this.audio.get(key);
    if (cached) return cached;
    let reading = this.pending.get(key);
    if (!reading) {
      const now = Date.now();
      for (const [k, expires] of this.failedUntil) if (expires <= now) this.failedUntil.delete(k);
      if (this.failedUntil.has(key) || this.pending.size >= 2) throw unavailable('模型原声暂时繁忙，请稍后再试');
      reading = this.read(text).then(audio => {
        // At most 24 short lines per board, reused across repeated snapshots and consoles.
        if (this.audio.size >= 24) this.audio.delete(this.audio.keys().next().value!);
        this.audio.set(key, audio);
        return audio;
      }).catch(error => {
        this.failedUntil.set(key, Date.now() + 5000);
        throw error;
      }).finally(() => this.pending.delete(key));
      this.pending.set(key, reading);
    }
    const audio = await reading;
    // The next turn may have arrived while the model was reading the old line.
    await this.line(body);
    return audio;
  }
}

@Controller('game-audio')
export class GameAudioController {
  constructor(@Inject(GameAudio) private readonly audio: GameAudio) {}
  @Post()
  async read(@Body() body: Record<string, unknown>, @Res() res: Response) {
    const audio = await this.audio.render(body);
    res.status(200).set({ 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' }).send(audio);
  }
}
