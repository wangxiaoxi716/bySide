import { transformPoint } from './plane-geometry.mjs';

export const LAN_BOARD_MM = 180;
export const LAN_CELL_MM = LAN_BOARD_MM / 3;
export const LAN_SCAN_MS = 320;
export const BOARD_CORNERS = Object.freeze([
  {x: 0, y: 0}, {x: LAN_BOARD_MM, y: 0}, {x: LAN_BOARD_MM, y: LAN_BOARD_MM}, {x: 0, y: LAN_BOARD_MM},
]);

// The lens calibration maps raw radius r to r / (1 + k1*r*r).
export function toRawCamera(point, width, height, k1) {
  if (!point || !k1) return point;
  const dx = point.x - width / 2, dy = point.y - height / 2;
  const r = Math.hypot(dx, dy);
  if (r === 0) return point;
  if (1 - 4 * k1 * r * r <= 0) return null;
  const scale = 2 / (1 + Math.sqrt(1 - 4 * k1 * r * r));
  return { x: width / 2 + dx * scale, y: height / 2 + dy * scale };
}

export function createCellSampler(profile) {
  const { cameraWidth: width, cameraHeight: height, mmToCamera, k1 } = profile;
  const inset = 6, step = 3;
  const entries = Array.from({ length: 9 }, (_, index) => {
    const originX = index % 3 * LAN_CELL_MM, originY = Math.floor(index / 3) * LAN_CELL_MM;
    const samples = [];
    for (let y = inset; y <= LAN_CELL_MM - inset; y += step) {
      for (let x = inset; x <= LAN_CELL_MM - inset; x += step) {
        const p = toRawCamera(transformPoint(mmToCamera, { x: originX + x, y: originY + y }), width, height, k1);
        if (!p) continue;
        const px = Math.round(p.x), py = Math.round(p.y);
        if (px >= 0 && px < width && py >= 0 && py < height) samples.push({ x, y, offset: 4 * (py * width + px) });
      }
    }
    return samples;
  });
  if (entries.some(cell => cell.length !== 289)) throw new Error('九格采样超出摄像头画面，请重新标定');
  return ({ width: frameWidth, height: frameHeight, data }) => {
    if (frameWidth !== width || frameHeight !== height || data.length !== width * height * 4) return null;
    return entries.map(samples => {
      // Colored projector reflections can raise one channel on a dark piece.
      const tones = samples.map(({ offset }) =>
        (54 * data[offset] + 183 * data[offset + 1] + 19 * data[offset + 2]) >> 8);
      const median = tones.slice().sort((a, b) => a - b)[tones.length >> 1];
      const limit = Math.min(162, Math.max(35, median * 0.62));
      const dark = samples.filter((_, index) => tones[index] < limit);
      const darkFraction = dark.length / samples.length;
      const x = dark.length ? dark.reduce((sum, p) => sum + p.x, 0) / dark.length : 0;
      const y = dark.length ? dark.reduce((sum, p) => sum + p.y, 0) / dark.length : 0;
      const centerOffset = dark.length ? Math.hypot(x - LAN_CELL_MM / 2, y - LAN_CELL_MM / 2) : null;
      let kind = 'clear';
      if (darkFraction > 0.06) {
        const spanX = Math.max(...dark.map(p => p.x)) - Math.min(...dark.map(p => p.x)) + step;
        const spanY = Math.max(...dark.map(p => p.y)) - Math.min(...dark.map(p => p.y)) + step;
        const density = dark.length * step * step / (spanX * spanY);
        const shape = Math.min(spanX, spanY) / Math.max(spanX, spanY);
        const round = density >= 0.49 && shape >= 0.6 && Math.max(spanX, spanY) <= 41;
        kind = darkFraction <= 0.35 && centerOffset <= 20 && round ? 'stone' : 'occluded';
      }
      return { kind, median, darkFraction, centerOffset, centroid: dark.length ? {x, y} : null };
    });
  };
}

export function createPlacementConfirmation() {
  let lastSequence, lastAt, baseline, clearFrames, candidate, accepted;
  function resetProgress() { baseline = false; clearFrames = 0; candidate = null; }
  function reset() { lastSequence = 0; lastAt = 0; accepted = false; resetProgress(); }
  reset();
  return {
    reset,
    update({ cells, sequence, now, board, seat, physicalCells }) {
      if (!cells || !Number.isFinite(now) || !Number.isSafeInteger(sequence) || sequence <= lastSequence) return null;
      if (now - lastAt > 640) resetProgress();
      lastSequence = sequence;
      lastAt = now;
      if (accepted) return { phase: 'submitted' };
      if (physicalCells.some(index => board[index] === seat && cells[index]?.kind !== 'stone')) {
        candidate = null;
        clearFrames = 0;
        return { phase: 'old-stone' };
      }
      const free = cells.flatMap((cell, index) => board[index] === 0 ? [{ ...cell, index }] : []);
      if (free.some(cell => cell.kind === 'occluded')) {
        candidate = null;
        clearFrames = 0;
        return { phase: 'obstructed' };
      }
      const stones = free.filter(cell => cell.kind === 'stone');
      if (!baseline) {
        if (stones.length) { clearFrames = 0; return { phase: 'clear-early' }; }
        baseline = ++clearFrames >= 2;
        return { phase: baseline ? 'ready' : 'baseline' };
      }
      if (stones.length !== 1) {
        candidate = null;
        return { phase: stones.length ? 'multiple' : 'ready' };
      }
      const { index, centroid } = stones[0];
      if (candidate?.index !== index || Math.hypot(candidate.initial.x - centroid.x, candidate.initial.y - centroid.y) > 4.5) {
        candidate = { index, frames: 1, initial: centroid };
      } else candidate.frames++;
      const { frames } = candidate;
      if (frames < 3) return { phase: 'confirming', index, frames };
      accepted = true;
      return { phase: 'confirmed', index, frames, accepted: index };
    },
  };
}
