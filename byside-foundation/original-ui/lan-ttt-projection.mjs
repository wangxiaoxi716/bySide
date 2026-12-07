import { BOARD_CORNERS, LAN_SCAN_MS, createCellSampler, createPlacementConfirmation } from './lan-ttt-vision.mjs';
import { COARSE_SPEC, FINE_SPEC, gridPoints } from './calibration-projector.mjs';
import { scaleH } from './calibration-homography.mjs';
import { transformPoint, planeTransform, cssMatrix } from './plane-geometry.mjs';
import { captureLanCalibration } from './lan-ttt-calibration.mjs';
import { roundRequest, roomRequest, roomStatus, subscribeRoom } from './lan-ttt-client.mjs';
import { createDeskFrameFeed } from './desk-device.mjs';
import { characterArt } from './stage.js';
import { randomId } from './random-id.mjs';
import { boardMarkup } from './lan-ttt-board-view.mjs';
import { lanTicTacToeFeedback } from './lan-ttt-feedback.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const phases = {
  baseline: '正在确认空格',
  ready: '等待放置黑棋子',
  'clear-early': '请拿起提前放下的棋子，再放入空格',
  'old-stone': '请将已确认的实体棋子放回原格',
  obstructed: '请移开手或格内遮挡',
  multiple: '检测到多个空格有棋子，请只放一颗',
  confirming: '正在确认新落子',
  confirmed: '已确认黑棋子',
  submitted: '等待房间确认',
};
const stageLabels = { blank: '采集空白背景', coarse: '识别 3×3 粗点阵', fine: '识别 9×9 细点阵' };

function normalLayout(width, height) {
  const size = Math.min(width * .56, height * .74);
  const left = (width - size) / 2, top = (height - size) / 2;
  return planeTransform(BOARD_CORNERS, [
    { x: left, y: top }, { x: left + size, y: top },
    { x: left + size, y: top + size }, { x: left, y: top + size },
  ]);
}

export function mountLanTicTacToeProjection({ geometry, companion, physical }) {
  const panel = document.createElement('div');
  panel.className = 'lan-ttt-output';
  panel.hidden = true;
  panel.innerHTML = `<svg class="lan-ttt-projected-board" viewBox="0 0 180 180" aria-label="联机井字棋棋盘"></svg>
    <canvas hidden aria-hidden="true"></canvas>
    <aside>
      <div class="lan-ttt-mascot"></div>
      <div class="lan-ttt-companion-copy">
        <p class="lan-ttt-turn" role="status"></p>
        <p class="lan-ttt-bubble" aria-live="polite" hidden></p>
      </div>
    </aside>`;
  document.body.append(panel);
  const svg = panel.querySelector('svg'), canvas = panel.querySelector('canvas'), aside = panel.querySelector('aside');
  const mascot = aside.querySelector('.lan-ttt-mascot'), turn = aside.querySelector('.lan-ttt-turn');
  const bubble = aside.querySelector('.lan-ttt-bubble');
  const markerContext = canvas.getContext('2d');
  const samplerCanvas = document.createElement('canvas');
  const samplerContext = samplerCanvas.getContext('2d', { willReadFrequently: true });
  const rendererId = randomId();
  const gate = createPlacementConfirmation();
  let state, online = false, closed = false, frame, camera, filter, profileId, stage, currentJob, result;
  let inspection, notice = '', scanKey = '', scannedAt = 0, sent = false;
  let reporting = false, reportTimer, lastArt = '', lastSvg = '', lastPattern = '';
  const active = () => Boolean(state?.room || state?.board.job || state?.board.trial);
  const ownsOutput = () => physical && state?.board.renderer?.id === rendererId;
  const profileMatches = () => state?.board.profile && JSON.stringify(state.board.profile.geometry) === JSON.stringify(geometry()) &&
    (!physical || camera?.cameraId === state.board.profile.cameraId && camera.cameraWidth === state.board.profile.cameraWidth &&
      camera.cameraHeight === state.board.profile.cameraHeight);

  function paintPattern(pattern) {
    const [w, h, dpr] = geometry();
    const key = JSON.stringify([pattern, w, h, dpr]);
    if (lastPattern === key) return;
    lastPattern = key;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    markerContext.setTransform(dpr, 0, 0, dpr, 0, 0);
    markerContext.fillStyle = 'black';
    markerContext.fillRect(0, 0, w, h);
    if (!pattern || pattern === 'blank') return;
    markerContext.fillStyle = '#00ff00';
    const radius = Math.max(7, Math.min(w, h) * .0075);
    for (const p of gridPoints(pattern === 'coarse' ? COARSE_SPEC : FINE_SPEC)) {
      markerContext.beginPath();
      markerContext.arc(p.u * w, p.v * h, radius * p.mul, 0, Math.PI * 2);
      markerContext.fill();
    }
  }

  function draw() {
    panel.hidden = !active();
    if (panel.hidden) return;
    const board = state.board, room = state.room;
    const pattern = board.job ? (physical ? stage : board.renderer?.stage) || 'blank' : null;
    canvas.hidden = !pattern;
    svg.toggleAttribute('hidden', Boolean(pattern || (!room && !board.trial)));
    aside.hidden = Boolean(pattern);
    if (pattern) { paintPattern(pattern); return; }
    const [w, h] = geometry();
    const matrix = (physical ? profileMatches() : board.applicable) ? scaleH(board.profile.mmToProjector, w, h) : normalLayout(w, h);
    svg.style.transform = cssMatrix(matrix);
    const markup = boardMarkup(room, physical ? inspection : board.renderer?.inspection, board.trial);
    if (markup !== lastSvg) { svg.innerHTML = markup; lastSvg = markup; }
    const label = board.trial ? '逐格试放 · 180 mm' : roomStatus(online ? room : { ...room, connected: false });
    const text = !board.trial && room?.notice ? room.notice : label;
    if (turn.textContent !== text) turn.textContent = text;
    const feedback = board.trial ? null : lanTicTacToeFeedback(room);
    const words = feedback?.text || '';
    if (bubble.textContent !== words) bubble.textContent = words;
    bubble.hidden = !feedback;
    const corners = BOARD_CORNERS.map(point => transformPoint(matrix, point));
    const left = Math.min(...corners.map(point => point.x)), right = Math.max(...corners.map(point => point.x));
    const top = Math.min(...corners.map(point => point.y)), bottom = Math.max(...corners.map(point => point.y));
    const spaces = [
      { x: right + 12, y: top, width: w - right - 22, height: Math.min(h - top, bottom - top) },
      { x: 10, y: top, width: left - 22, height: Math.min(h - top, bottom - top), alignRight: true },
      { x: left, y: 8, width: right - left, height: top - 16 },
      { x: left, y: bottom + 8, width: right - left, height: h - bottom - 16 },
    ].map(space => {
      const row = space.width >= 270 && space.height >= 100;
      const stacked = space.width >= 118 && space.height >= 181;
      const layout = row ? 'row' : stacked ? 'stack' : 'text';
      const score = (row || stacked ? 16000 : 0) + Math.min(space.width, 208) * Math.max(0, Math.min(space.height, 130));
      return { ...space, layout, score: space.width >= 96 && space.height >= 58 ? score : 0 };
    }).sort((a, b) => b.score - a.score);
    const space = spaces[0];
    const width = Math.min(space.width, space.layout === 'row' ? 328 : 220);
    const x = space.alignRight ? space.x + space.width - width : space.x;
    aside.hidden = !space.score;
    aside.dataset.layout = space.layout;
    aside.style.cssText = `left:${x}px; top:${space.y}px; width:${width}px; max-height:${space.height}px;`;
    const actor = companion();
    const art = characterArt({ ...actor, character: 'yatuan', motion: feedback?.motion || actor.motion }, { decorateAnimation: false });
    if (lastArt !== art) { mascot.innerHTML = art; lastArt = art; }
    mascot.hidden = space.layout === 'text';
  }

  function reportSoon() {
    if (!physical || closed || reportTimer || reporting) return;
    reportTimer = setTimeout(() => { reportTimer = undefined; void report(); }, 80);
  }

  async function report() {
    if (!online || reporting || closed) return;
    reporting = true;
    try {
      await roomRequest('/current/renderer', { rendererId, camera, geometry: geometry(), status: notice,
        stage, inspection, ...result });
    } catch { /* The next heartbeat repeats the latest status and calibration result. */ }
    finally { reporting = false; }
  }

  function pixels(bitmap) {
    if (samplerCanvas.width !== bitmap.width || samplerCanvas.height !== bitmap.height) {
      samplerCanvas.width = bitmap.width;
      samplerCanvas.height = bitmap.height;
    }
    samplerContext.drawImage(bitmap, 0, 0);
    return samplerContext.getImageData(0, 0, bitmap.width, bitmap.height);
  }

  function clearCandidate() {
    gate.reset();
    scannedAt = 0;
    inspection = null;
    sent = false;
  }

  function readyToScan() {
    const { room, board } = state;
    const snapshot = room?.snapshot;
    if (!online || !ownsOutput() || !profileMatches() || board.job) return false;
    return board.trial || board.profile.verified && room?.connected && !room.pending &&
      snapshot?.status === 'active' && !snapshot.game.winner && !snapshot.game.draw && snapshot.game.turn === room.seat;
  }

  function detect() {
    if (!readyToScan() || sent) return;
    const time = performance.now();
    if (time - scannedAt < LAN_SCAN_MS - 65) return;
    scannedAt = time;
    const { room, board } = state;
    if (profileId !== board.profile.id) {
      filter = createCellSampler(board.profile);
      profileId = board.profile.id;
    }
    const cells = filter(pixels(frame.bitmap));
    const snapshot = room?.snapshot;
    const observed = gate.update({ cells, sequence: Number(frame.sequence), now: time,
      board: board.trial ? new Array(9).fill(0) : snapshot.game.board,
      seat: room?.seat || 1, physicalCells: board.trial ? [] : snapshot.physicalCells });
    if (!observed) return;
    const { phase, index, frames = 0, accepted } = observed;
    inspection = { phase, index, frames, sequence: Number(frame.sequence),
      cells: cells.map(({ kind, darkFraction, centerOffset }) => ({ kind, darkFraction, centerOffset })) };
    notice = phases[phase];
    if (accepted === undefined) { reportSoon(); return; }
    if (board.trial) {
      reportSoon();
      gate.reset();
      return;
    }
    sent = true;
    void submit(snapshot, accepted);
  }

  async function submit(snapshot, index) {
    try {
      const update = await roomRequest('/current/moves', { ...roundRequest(snapshot), rendererId, source: 'physical',
        row: Math.floor(index / 3) + 1, column: index % 3 + 1 });
      if (!update.room?.pending && update.room?.snapshot?.revision <= snapshot.revision) clearCandidate();
    } catch (error) {
      notice = error.message;
      clearCandidate();
    }
    reportSoon();
  }

  const feed = createDeskFrameFeed({
    interval: LAN_SCAN_MS - 40,
    async onFrame(blob, sequence, signal, cameraId) {
      const bitmap = await createImageBitmap(blob);
      if (signal.aborted) { bitmap.close(); return; }
      frame?.bitmap.close();
      frame = { bitmap, sequence, at: performance.now() };
      camera = { cameraId, cameraWidth: bitmap.width, cameraHeight: bitmap.height };
      if (state?.board.job) void maybeCalibrate();
      else if (readyToScan()) {
        try { detect(); }
        catch (error) { notice = error.message; reportSoon(); }
      }
    },
    onUnavailable() {
      frame?.bitmap.close();
      frame = undefined;
      camera = null;
      clearCandidate();
      notice = '等待 T25 摄像头画面';
      reportSoon();
    },
  });

  async function maybeCalibrate() {
    const job = state?.board.job;
    if (!ownsOutput() || !job || !frame || currentJob === job.id || result?.jobId === job.id) return;
    currentJob = job.id;
    notice = '';
    inspection = null;
    const initial = geometry();
    function check() {
      if (!online || closed || currentJob !== job.id || state?.board.job?.id !== job.id ||
          !ownsOutput() || JSON.stringify(initial) !== JSON.stringify(geometry())) {
        throw new Error('投影窗口或连接发生变化，请重新校准');
      }
    }
    try {
      if (!initial[5] || camera?.cameraId !== job.reference.cameraId) throw new Error('摄像头或全屏输出已变化');
      const profile = await captureLanCalibration({ reference: job.reference, geometry: initial, check,
        setStage(value) { stage = value; notice = stageLabels[value]; draw(); reportSoon(); },
        async takeFrame(delay) {
          const after = performance.now() + delay;
          await pause(delay);
          for (let attempt = 0; attempt < 10; attempt++) {
            check();
            if (frame && frame.at >= after && camera?.cameraId === job.reference.cameraId) return pixels(frame.bitmap);
            await pause(110);
          }
          throw new Error('等待摄像头新帧超时');
        },
      });
      check();
      result = { jobId: job.id, profile };
      notice = '标定完成，等待实尺和九格检查';
    } catch (error) {
      result = { jobId: job.id, error: error.message };
      notice = error.message;
    } finally {
      currentJob = undefined;
      queueMicrotask(reportSoon);
    }
  }

  function key(value) {
    const r = value.room, b = value.board;
    return JSON.stringify([online, b.renderer?.id, b.profile?.id, b.profile?.verified, b.job?.id, b.trial,
      r?.connected, r?.pending, r?.snapshot?.roundId, r?.snapshot?.revision]);
  }

  function receive(value) {
    online = true;
    state = value;
    const nextKey = key(value);
    if (nextKey !== scanKey) {
      clearCandidate();
      scanKey = nextKey;
      if (!value.board.job) { stage = undefined; notice = ''; }
    }
    if (result && result.jobId !== value.board.job?.id) result = undefined;
    if (physical) {
      if (ownsOutput() && (value.board.job || value.board.trial || value.board.profile && (!camera || value.room?.snapshot?.status === 'active'))) {
        feed.start();
      } else {
        feed.stop();
        frame?.bitmap.close();
        frame = undefined;
      }
      if (value.board.job) void maybeCalibrate();
    }
    draw();
  }

  const unsubscribe = subscribeRoom(receive, () => {
    online = false;
    clearCandidate();
    feed.stop();
    frame?.bitmap.close();
    frame = undefined;
    draw();
  });
  const heartbeat = physical ? setInterval(reportSoon, 1400) : undefined;
  return {
    draw,
    close() {
      closed = true;
      unsubscribe();
      feed.stop();
      frame?.bitmap.close();
      clearTimeout(reportTimer);
      clearInterval(heartbeat);
      panel.remove();
    },
  };
}
