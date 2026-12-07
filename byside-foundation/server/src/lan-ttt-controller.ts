import { BadRequestException, Body, Controller, ForbiddenException, Get, Headers, Inject, Param, Post, Req, Sse } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { distinctUntilChanged, map, merge, timer } from 'rxjs';
import { LanTicTacToeAuthority, parseMove, parseRound } from './lan-ttt-room';
import { LanTicTacToeSession } from './lan-ttt-session';
import { LanTicTacToeCalibration } from './lan-ttt-calibration';
import { LanTicTacToePairing, requirePhysicalBoard } from './lan-ttt-pairing';

function localOutput(req: Request) {
  if (req.get('X-BySide-LAN') === '1') throw new ForbiddenException('仅板端投影可提交实体落子和标定结果');
}

@ApiTags('联机井字棋')
@Controller('rooms')
export class LanTicTacToeController {
  private readonly pairing: LanTicTacToePairing;
  constructor(
    @Inject(LanTicTacToeAuthority) private readonly authority: LanTicTacToeAuthority,
    @Inject(LanTicTacToeSession) private readonly session: LanTicTacToeSession,
    @Inject(LanTicTacToeCalibration) private readonly calibration: LanTicTacToeCalibration,
  ) { this.pairing = new LanTicTacToePairing(session, calibration); }

  @Post()
  @ApiOperation({ summary: '在本机创建联机井字棋房间，分配 X 席位' })
  async host() { await this.session.host(); return this.local(); }

  @Post('pair')
  @ApiOperation({ summary: '让本机和预配置的对端开启实体联机井字棋' })
  async pair() {
    await this.pairing.start(process.env.BYSIDE_TTT_PEER?.trim() ?? '');
    return this.local();
  }

  @Post('join')
  @ApiOperation({ summary: '用局域网地址与房间码加入，分配 O 席位' })
  async connect(@Body() body: Record<string, unknown>) {
    const paired = body.physicalPair === true;
    if (paired) requirePhysicalBoard(this.calibration.state(), '本机');
    const room = await this.session.join(body.host, body.invite, paired);
    if (paired && room?.connected) this.calibration.setTrial(false);
    return this.local();
  }

  @Get('current')
  local() { return { room: this.session.state(), board: this.calibration.state(),
    pairingAvailable: Boolean(process.env.BYSIDE_TTT_PEER?.trim()) }; }

  @Sse('current/events')
  localEvents() {
    return merge(this.session.changes, this.calibration.changes, timer(0, 1500)).pipe(
      map(() => this.local()), distinctUntilChanged((a, b) => JSON.stringify(a) === JSON.stringify(b)),
      map(data => ({ type: 'desk-room.updated', data })),
    );
  }

  @Post('current/moves')
  @ApiOperation({ summary: '提交本机已识别的实体落子或调试落子' })
  async place(@Req() req: Request, @Body() body: Record<string, unknown>) {
    const input = parseMove(body);
    if (input.source === 'physical') {
      localOutput(req);
      if (!this.calibration.physicalReady(body.rendererId)) throw new ForbiddenException('板端标定或投影状态已变化');
    }
    await this.session.move(input);
    return this.local();
  }

  @Post('current/restart')
  async restartLocal(@Body() body: Record<string, unknown>) {
    await this.session.restart(parseRound(body));
    return this.local();
  }

  @Post('current/leave')
  async leave(@Body() body: Record<string, unknown>) {
    await this.session.leave(body.roundId === undefined ? null : parseRound(body));
    return this.local();
  }

  @Post('current/calibration')
  startCalibration(@Body() body: Record<string, unknown>) { this.calibration.begin(body); return this.local(); }

  @Post('current/calibration/verify')
  async verify(@Body() body: Record<string, unknown>) { await this.calibration.verify(body.profileId); return this.local(); }

  @Post('current/trial')
  trial(@Body() body: Record<string, unknown>) { this.calibration.setTrial(body.enabled); return this.local(); }

  @Post('current/renderer')
  async report(@Req() req: Request, @Body() body: Record<string, unknown>) {
    localOutput(req);
    const accepted = await this.calibration.report(body);
    return { accepted };
  }

  @Post(':roomId/join')
  join(@Param('roomId') id: string, @Headers('x-byside-room-key') key: string, @Body() body: Record<string, unknown>) {
    if (body.protocolVersion !== 1) throw new BadRequestException('联机协议版本不兼容');
    return this.authority.join(id, body.code, key);
  }

  @Get(':roomId')
  read(@Param('roomId') id: string, @Headers('x-byside-room-key') key: string) { return this.authority.read(id, key); }

  @Sse(':roomId/events')
  async events(@Param('roomId') id: string, @Headers('x-byside-room-key') key: string) {
    await this.authority.read(id, key, false);
    return this.authority.events(id, key);
  }

  @Post(':roomId/moves')
  move(@Param('roomId') id: string, @Headers('x-byside-room-key') key: string, @Body() body: Record<string, unknown>) {
    return this.authority.move(id, key, parseMove(body));
  }

  @Post(':roomId/close')
  close(@Param('roomId') id: string, @Headers('x-byside-room-key') key: string, @Body() body: Record<string, unknown>) {
    return this.authority.close(id, key, parseRound(body));
  }
}
