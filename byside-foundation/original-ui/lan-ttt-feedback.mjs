import { detectWin } from './tic-tac-toe-core.js';

function winningSpots(board, player) {
  return board.flatMap((value, index) => {
    if (value) return [];
    const next = board.slice();
    next[index] = player;
    return detectWin(next, index).length ? [index] : [];
  });
}

export function lanTicTacToeFeedback(room) {
  const snapshot = room?.snapshot;
  if (snapshot?.status !== 'active') return null;
  const { game } = snapshot;
  const { board, moves, winner, draw } = game;
  const move = moves.at(-1);
  if (!move) return { motion: 'happy', text: room.seat === game.turn
    ? '你先走，挑个你喜欢的位置。我在旁边陪你。'
    : '对手先走，我们一起看看第一颗会落在哪儿。' };
  if (winner === room.seat) return { motion: 'happy', text: '连成一线啦！这一局收得真漂亮。' };
  if (winner) return { motion: 'listening', text: '对手先连成一线。输一局也没关系，我陪你。' };
  if (draw) return { motion: 'happy', text: '平局！你们守得都很稳，这一局好精彩。' };

  const { index, player } = move;
  const mine = player === room.seat;
  const before = board.slice();
  before[index] = 3 - player;
  if (detectWin(before, index).length) return { motion: mine ? 'happy' : 'curious', text: mine
    ? '你挡住了对手的一条线，这一步看得真准。'
    : '对手挡住了你的一条线。别急，我们再看看。' };

  before[index] = 0;
  const threats = winningSpots(board, player);
  const oldThreats = winningSpots(before, player);
  if (threats.length && threats.some(cell => !oldThreats.includes(cell))) {
    if (threats.length > 1) return { motion: mine ? 'happy' : 'curious', text: mine
      ? '这一手留了两条连线机会，你看得真远。'
      : '对手有两条连线机会。形势紧张，我陪你慢慢看。' };
    return { motion: 'curious', text: mine
      ? '这一步接得好，再添一颗就能连成线了。'
      : '对手再添一颗就能连线。慢慢看，还有你的这一手。' };
  }

  if (moves.length <= 2 && index === 4) return { motion: mine ? 'happy' : 'curious', text: mine
    ? '你先占了中间，这一步落得稳。'
    : '对手先占了中间。别着急，轮到你啦。' };
  if (moves.length <= 2 && [0, 2, 6, 8].includes(index)) return { motion: 'curious', text: mine
    ? '你选了角落，接下来还有不少走法呢。'
    : '对手选了角落。你慢慢想，我陪你。' };
  return { motion: mine ? 'listening' : 'curious', text: mine
    ? '这一手落好啦，看看对手怎么接。'
    : '对手落子了。轮到你，按自己的节奏来。' };
}

export function newlyConfirmedMove(previous, current) {
  const before = previous?.snapshot, after = current?.snapshot;
  return Boolean(previous?.connected && current?.connected && before?.status === 'active' && after?.status === 'active' &&
    before.roomId === after.roomId && before.roundId === after.roundId && after.revision > before.revision &&
    after.game.moves.length === before.game.moves.length + 1);
}
