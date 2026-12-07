import { randomId } from './random-id.mjs';

const rooms = '/api/v1/rooms';

export async function roomRequest(path, body) {
  const response = await fetch(`${rooms}${path}`, {
    cache: 'no-store', signal: AbortSignal.timeout(path === '/pair' ? 18000 : 8500),
    ...(body !== undefined && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.message || '联机井字棋服务暂时不可用');
  return data;
}

export function subscribeRoom(receive, disconnect = () => {}) {
  const source = new EventSource(`${rooms}/current/events`);
  source.addEventListener('desk-room.updated', event => {
    let state;
    try { state = JSON.parse(event.data); } catch { return; }
    if (state?.board) receive(state);
  });
  source.addEventListener('error', disconnect);
  return () => source.close();
}

export function roundRequest(snapshot) {
  return { requestId: randomId(), roundId: snapshot.roundId, expectedRevision: snapshot.revision };
}

export const seatName = seat => seat === 1 ? 'X' : 'O';

export function roomStatus(room) {
  const snapshot = room?.snapshot;
  if (!snapshot) return '正在连接房主';
  if (snapshot.status === 'closed') return '对局已结束';
  if (snapshot.status === 'waiting') return '等待另一台 RDK 加入';
  const { game } = snapshot;
  if (game.winner) return `${seatName(game.winner)} 获胜`;
  if (game.draw) return '平局';
  if (!room.connected) return '联机暂停 · 正在重连';
  if (room.pending) return '正在确认落子';
  return game.turn === room.seat ? `轮到你 · ${seatName(room.seat)}` : `等待对手 · ${seatName(game.turn)}`;
}
