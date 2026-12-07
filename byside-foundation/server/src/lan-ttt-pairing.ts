import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { LanTicTacToeCalibration } from './lan-ttt-calibration';
import { parseInvite, serializeOperations } from './lan-ttt-room';
import { lanRoomRoute, type LanTicTacToeSession } from './lan-ttt-session';

type Board = ReturnType<LanTicTacToeCalibration['state']>;
type Room = ReturnType<LanTicTacToeSession['state']>;
type Desk = { board: Board; room: Room };

export function requirePhysicalBoard(board: Board, label: string) {
  if (!board?.renderer) throw new ConflictException(`${label}尚未收到投影端心跳，请等待投影恢复后重试`);
  if (!board.renderer.fullscreen) throw new ConflictException(`${label}的投影已连接，请在投影端进入全屏后重试`);
  if (board.job) throw new ConflictException(`${label}正在标定，请稍后再开始`);
  if (!board.profile) throw new ConflictException(`${label}需先完成 180 mm 棋盘标定`);
  if (!board.renderer.camera) throw new ConflictException(`${label}的投影端尚未收到桌面摄像头画面`);
  if (!board.applicable) throw new ConflictException(`${label}的标定与当前投影或摄像头不匹配，请重新标定`);
  if (!board.profile.verified) throw new ConflictException(`${label}需先核对 180 mm 棋盘并确认标定`);
}

async function peerDesk(origin: string, path: '/current' | '/join', body?: object): Promise<Desk> {
  let response: Response;
  try {
    response = await fetch(`${origin}/api/v1/rooms${path}`, {
      redirect: 'error', signal: AbortSignal.timeout(body ? 8000 : 3500),
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new ServiceUnavailableException('第二台 RDK 未回应，请检查网线和调试服务，再点击重试');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ConflictException(`第二台 RDK：${typeof data?.message === 'string' ? data.message.slice(0, 140) : response.status}`);
  if (!data?.board || !('room' in data)) throw new ServiceUnavailableException('第二台 RDK 未返回井字棋状态');
  return data;
}

/** The operator selects the partner in board configuration. Requests never supply an outbound URL. */
export class LanTicTacToePairing {
  private readonly run = serializeOperations();
  constructor(private readonly session: LanTicTacToeSession, private readonly calibration: LanTicTacToeCalibration,
    private readonly route = lanRoomRoute, private readonly peer = peerDesk) {}

  start(configuredPeer: string) {
    return this.run(async () => {
      if (!configuredPeer) throw new ConflictException('请先在房主 RDK 配置联机对端');
      const { origin, localAddress } = this.route(configuredPeer);
      requirePhysicalBoard(this.calibration.state(), '本机');
      const remote = await this.peer(origin, '/current');
      requirePhysicalBoard(remote.board, '第二台 RDK');
      const localRoom = this.session.state(), remoteRoom = remote.room;
      if (remoteRoom && remoteRoom.snapshot?.status !== 'closed' &&
          (remoteRoom.seat !== 2 || remoteRoom.peer !== `http://${localAddress}:4173` ||
           !localRoom?.snapshot || (remoteRoom.snapshot && remoteRoom.snapshot.roomId !== localRoom.snapshot.roomId))) {
        throw new ConflictException('第二台 RDK 已在其他房间，请先从该房间退出');
      }
      if (localRoom?.snapshot?.status === 'active' &&
          (!remoteRoom || remoteRoom.snapshot?.status === 'closed')) {
        throw new ConflictException('本机已有进行中的其他对局，请先退出');
      }
      const invite = await this.session.preparePairHost();
      const { id } = parseInvite(invite);
      const joined = await this.peer(origin, '/join', { host: localAddress, invite, physicalPair: true });
      if (joined.room?.seat !== 2 || joined.room.snapshot?.roomId !== id ||
          joined.room.snapshot.status !== 'active' || !joined.room.connected || joined.board.trial) {
        throw new ServiceUnavailableException('第二台 RDK 尚未就座，请检查连通性再点击重试');
      }
      await this.session.refresh();
      const host = this.session.state();
      if (host?.seat !== 1 || host.snapshot?.roomId !== id || !host.connected) {
        throw new ServiceUnavailableException('房主尚未收到对端确认，请点击重试');
      }
      requirePhysicalBoard(this.calibration.state(), '本机');
      this.calibration.setTrial(false);
    });
  }
}
