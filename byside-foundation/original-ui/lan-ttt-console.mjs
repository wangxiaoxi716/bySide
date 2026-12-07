import { roundRequest, roomRequest, roomStatus, seatName, subscribeRoom } from './lan-ttt-client.mjs';
import { lanTicTacToeFeedback } from './lan-ttt-feedback.mjs';

export function mountLanTicTacToeConsole(section, onRoom, onState, { beforeLeave, afterLeave } = {}) {
  const find = selector => section.querySelector(selector);
  const pair = find('#room-pair');
  const host = find('#room-host'), join = find('#room-join'), leave = find('#room-leave'), restart = find('#room-restart');
  const joinForm = find('#room-join-form'), inviteRow = find('#room-invite-row'), invite = find('#room-invite');
  const indicator = find('#room-connection'), notice = find('#room-notice'), calibrate = find('#room-calibrate');
  const feedback = find('#room-feedback'), feedbackText = feedback.querySelector('span');
  const trial = find('#room-trial'), verify = find('#room-verify'), calibrationNotice = find('#room-calibration-notice');
  const grid = find('#room-cells'), summary = find('#room-scan-notice');
  const dialog = find('#room-calibration-dialog'), canvas = find('#room-reference-frame'), referenceKind = find('#room-reference-kind');
  const width = find('#room-reference-width'), height = find('#room-reference-height');
  const form = find('#room-reference-form'), submit = find('#room-reference-submit'), hint = find('#room-reference-hint');
  const context = canvas.getContext('2d');
  const corners = [];
  const labels = ['左上', '右上', '右下', '左下'];
  let state, available = false, pending = false, pairing = false, error = '', reference, boardKey = '';
  const cells = Array.from({ length: 9 }, (_, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.index = index;
    button.setAttribute('aria-label', `调试落子 第 ${Math.floor(index / 3) + 1} 行第 ${index % 3 + 1} 列`);
    grid.append(button);
    return button;
  });

  function render() {
    const { room, board } = state || {};
    const snapshot = room?.snapshot, game = snapshot?.game;
    const inRoom = Boolean(room);
    const ready = available && !pending;
    pair.hidden = !state?.pairingAvailable || (!pairing && (room?.seat === 2 || snapshot?.status === 'active' && room.connected));
    pair.disabled = !ready;
    pair.textContent = pairing ? '正在连接两台 RDK…' : '一键开始双机对弈';
    host.disabled = !ready;
    join.disabled = !ready;
    host.hidden = inRoom;
    joinForm.hidden = inRoom;
    leave.hidden = !inRoom;
    leave.disabled = !ready;
    restart.hidden = room?.seat !== 1 || snapshot?.status !== 'active';
    restart.disabled = !ready || !room?.connected || room?.pending;
    inviteRow.hidden = !room?.invite;
    if (room?.invite && invite.value !== room.invite) invite.value = room.invite;
    indicator.dataset.online = String(available && Boolean(room?.connected));
    indicator.textContent = !available ? '正在连接本机 RDK' : room ? `本端 ${seatName(room.seat)} · ${roomStatus(room)}` : '尚未加入';
    const opening = room?.connected && snapshot?.status === 'active' && !game.moves.length && !board?.trial && !board?.job;
    const hint = opening ? '双方先清空九格。看到「等待放置黑棋子」后，X 方先放一颗黑子并移开手。' : '';
    notice.textContent = error || room?.notice || hint;
    notice.dataset.error = String(Boolean(error));
    const reaction = board?.job || board?.trial ? null : lanTicTacToeFeedback(room);
    const words = reaction?.text || '';
    if (feedbackText.textContent !== words) feedbackText.textContent = words;
    feedback.hidden = !reaction;
    const scan = board?.renderer?.inspection;
    const canPlace = ready && room?.connected && !room.pending && !board?.job && !board?.trial &&
      snapshot?.status === 'active' && game.turn === room.seat && !game.winner && !game.draw;
    grid.hidden = !game && !board?.trial;
    const key = JSON.stringify([game, scan, board?.trial, canPlace]);
    if (key !== boardKey) {
      boardKey = key;
      const last = game?.moves.at(-1)?.index;
      cells.forEach((cell, index) => {
        const occupied = !board?.trial && game?.board[index];
        const observed = scan?.cells[index];
        cell.disabled = !canPlace || Boolean(occupied);
        cell.dataset.latest = String(last === index && !board?.trial);
        cell.dataset.winning = String(Boolean(!board?.trial && game?.winningLine.includes(index)));
        cell.dataset.piece = occupied ? seatName(occupied) : '';
        cell.dataset.kind = observed?.kind || '';
        const text = document.createElement('strong');
        text.textContent = occupied ? seatName(occupied) : String(index + 1);
        const detail = document.createElement('small');
        if (observed) detail.textContent = `${Math.round(observed.darkFraction * 100)}%${observed.centerOffset == null ? '' : ` · ${observed.centerOffset.toFixed(1)} mm`}`;
        cell.replaceChildren(text, detail);
      });
    }
    const renderer = board?.renderer;
    const stats = board?.profile ? `${board.profile.cameraWidth}×${board.profile.cameraHeight} · ${board.profile.matchedDots}/81 光点 · RMS ${board.profile.rmsPx.toFixed(2)} px` : '';
    calibrate.disabled = !ready || !renderer?.fullscreen || Boolean(board.job);
    trial.disabled = !ready || !board?.applicable || Boolean(board?.job);
    trial.textContent = board?.trial ? '结束逐格测试' : '逐格试放黑子';
    verify.hidden = !board?.profile || board.profile.verified;
    verify.disabled = !ready || !board?.applicable || Boolean(board?.job);
    calibrationNotice.textContent = [!renderer ? '等待 RDK 投影输出上线' : !renderer.fullscreen ? '请将 RDK 投影输出设为全屏'
      : board.job ? renderer.status || '点阵校准即将开始'
        : board.applicable && board.profile.verified ? '棋盘已校准'
        : board.notice || (board.applicable ? '请按棋盘边长 180 mm 核尺' : '等待棋盘标定'),
      stats].filter(Boolean).join(' · ');
    summary.textContent = scan
      ? `帧 #${scan.sequence} · ${renderer.status}${scan.index == null ? '' : ` · 第 ${Math.floor(scan.index / 3) + 1} 行第 ${scan.index % 3 + 1} 列`}${scan.frames ? ` · ${scan.frames}/3` : ''}`
      : renderer?.status && !board?.job ? renderer.status : '';
    onRoom(inRoom);
  }

  async function run(path, body) {
    if (pending) return;
    pending = true;
    pairing = path === '/pair';
    error = '';
    render();
    let left = false;
    try {
      state = await roomRequest(path, body);
      left = path === '/current/leave' && !state.room;
    }
    catch (err) { error = err.message; }
    finally { pending = false; pairing = false; render(); }
    if (left) {
      onState(state);
      afterLeave?.();
    }
  }

  pair.addEventListener('click', () => void run('/pair', {}));
  host.addEventListener('click', () => void run('', {}));
  joinForm.addEventListener('submit', event => {
    event.preventDefault();
    void run('/join', { host: find('#room-peer').value, invite: find('#room-code').value });
  });
  leave.addEventListener('click', () => {
    if (pending || !state?.room) return;
    beforeLeave?.();
    void run('/current/leave', state.room.snapshot ? roundRequest(state.room.snapshot) : {});
  });
  restart.addEventListener('click', () => void run('/current/restart', roundRequest(state.room.snapshot)));
  invite.addEventListener('click', () => invite.select());
  grid.addEventListener('click', event => {
    const button = event.target.closest('button[data-index]');
    if (!button || button.disabled) return;
    const index = Number(button.dataset.index);
    void run('/current/moves', { ...roundRequest(state.room.snapshot), source: 'manual',
      row: Math.floor(index / 3) + 1, column: index % 3 + 1 });
  });
  trial.addEventListener('click', () => void run('/current/trial', { enabled: !state.board.trial }));
  verify.addEventListener('click', () => void run('/current/calibration/verify', { profileId: state.board.profile.id }));

  function drawReference() {
    const w = canvas.width, h = canvas.height;
    context.drawImage(reference.bitmap, 0, 0);
    context.fillStyle = '#ccf877';
    context.strokeStyle = '#ccf877';
    context.lineWidth = Math.max(2, w / 420);
    context.font = `600 ${Math.max(15, w / 62)}px sans-serif`;
    context.beginPath();
    corners.forEach((point, index) => {
      const x = point.x * w, y = point.y * h;
      if (index === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    });
    if (corners.length === 4) context.closePath();
    context.stroke();
    corners.forEach((point, index) => context.fillText(String(index + 1), point.x * w + 6, point.y * h - 6));
    submit.disabled = corners.length !== 4;
    const kind = referenceKind.value === 'q12' ? '极值内角点' : '外角';
    hint.textContent = corners.length < 4 ? `请选择玩家视角的${labels[corners.length]}${kind}` : '顺序正确后开始投影标定';
  }

  calibrate.addEventListener('click', async () => {
    if (pending) return;
    pending = true;
    error = '';
    render();
    try {
      const response = await fetch('/api/v1/desk-device/camera.jpg', { cache: 'no-store', signal: AbortSignal.timeout(4200) });
      const cameraId = response.headers.get('X-Camera-Id');
      if (!response.ok || !cameraId) throw new Error('未取得 T25 最新画面，请确认摄像头预览后重试');
      const bitmap = await createImageBitmap(await response.blob());
      reference = { bitmap, cameraId, cameraWidth: bitmap.width, cameraHeight: bitmap.height };
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      corners.length = 0;
      drawReference();
      dialog.showModal();
    } catch (err) { error = err.message; }
    finally { pending = false; render(); }
  });
  canvas.addEventListener('click', event => {
    if (!reference || corners.length === 4) return;
    const rect = canvas.getBoundingClientRect();
    corners.push({ x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height });
    drawReference();
  });
  find('#room-reference-reset').addEventListener('click', () => { corners.length = 0; drawReference(); });
  find('#room-reference-close').addEventListener('click', () => dialog.close());
  referenceKind.addEventListener('change', () => {
    const q12 = referenceKind.value === 'q12';
    width.readOnly = height.readOnly = q12;
    if (q12) { width.value = 150; height.value = 105; }
    if (reference) drawReference();
  });
  dialog.addEventListener('close', () => { reference?.bitmap.close(); reference = undefined; });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!reference || corners.length !== 4) return;
    const { bitmap, ...camera } = reference;
    const body = { ...camera, corners: corners.slice(), kind: referenceKind.value, widthMm: width.valueAsNumber, heightMm: height.valueAsNumber };
    dialog.close();
    void run('/current/calibration', body);
  });
  const disconnect = subscribeRoom(value => {
    state = value;
    available = true;
    render();
    onState(value);
  }, () => { available = false; render(); onState(null); });
  render();
  return disconnect;
}
