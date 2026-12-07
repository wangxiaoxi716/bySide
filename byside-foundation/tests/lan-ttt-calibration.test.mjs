import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COARSE_SPEC, FINE_SPEC, gridPoints } from '../original-ui/calibration-projector.mjs';
import { fitLanBoard } from '../original-ui/lan-ttt-calibration.mjs';
import { transformPoint } from '../original-ui/plane-geometry.mjs';
import { BOARD_CORNERS, toRawCamera } from '../original-ui/lan-ttt-vision.mjs';

test('dot grids and measured reference agree on a 180 mm board under rotated camera geometry', () => {
  const width = 1280, height = 720;
  const cameraFromProjector = (u, v) => ({ x: 1010 - 700 * v, y: 100 + 505 * u });
  const dots = spec => gridPoints(spec).map(p => ({...cameraFromProjector(p.u, p.v), area: 80 * p.mul * p.mul}));
  const measured = [{x:.25,y:.35},{x:.75,y:.35},{x:.75,y:.65},{x:.25,y:.65}];
  const source = {
    cameraId: 'a'.repeat(16), cameraWidth: width, cameraHeight: height,
    corners: measured.map(p => { const q = cameraFromProjector(p.x, p.y); return {x:q.x / width,y:q.y / height}; }),
    kind: 'rectangle', widthMm: 180, heightMm: 180,
  };
  const profile = fitLanBoard(source, [1024, 768, 1, 0, 0, true], {width,height}, dots(COARSE_SPEC), dots(FINE_SPEC));
  assert.equal(profile.matchedDots, 81);
  assert.ok(profile.rmsPx < 1e-6);
  BOARD_CORNERS.forEach((point, i) => {
    const corner = transformPoint(profile.mmToProjector, point);
    assert.ok(Math.hypot(corner.x - measured[i].x, corner.y - measured[i].y) < 1e-7);
  });
});

test('sampling inverts radial calibration before looking up camera pixels', () => {
  const width = 1280, height = 720, dx = 220, dy = -150, k1 = 2e-7;
  const f = 1 / (1 + k1 * (dx * dx + dy * dy));
  const raw = toRawCamera({x:640 + dx * f, y:360 + dy * f}, width, height, k1);
  assert.ok(Math.abs(raw.x - 860) < 1e-7 && Math.abs(raw.y - 210) < 1e-7);
});

test('stable fine grid compares projected labels and ignores moving highlights outside them', async () => {
  const { labelCoarse } = await import('../original-ui/calibration-projector.mjs');
  const { stableFineDots } = await import('../original-ui/lan-ttt-calibration.mjs');
  const dots = spec => gridPoints(spec).map(p => ({ x: 160 + 880 * p.u, y: 70 + 510 * p.v, area: 50 * p.mul * p.mul }));
  const coarse = labelCoarse(dots(COARSE_SPEC));
  const pattern = dots(FINE_SPEC);
  const before = [...pattern, {x:45,y:64,area:31}, {x:1010,y:700,area:26}];
  const following = [...pattern.map(dot => ({...dot,x:dot.x+.32,y:dot.y-.21})), {x:65,y:700,area:29}];
  assert.equal(stableFineDots(before, following, coarse.H).length,81);
  const moved = pattern.map((p, i) => i % 2 === 0 ? {...p,x:p.x+6} : p);
  assert.equal(stableFineDots(before, moved, coarse.H), null);
});

test('corner refinement handles a six-pixel window in its final pass', async () => {
  const { refineCorner } = await import('../original-ui/calibration-detection.mjs');
  const width = 40, height = 40;
  const image = Uint8Array.from({length: width * height}, (_, i) =>
    (i % width < 20) === (Math.floor(i / width) < 20) ? 232 : 36);
  const corner = refineCorner(image, width, height, 20, 20, 6);
  assert.ok(corner && Math.hypot(corner.x - 20, corner.y - 20) < 1);
});
