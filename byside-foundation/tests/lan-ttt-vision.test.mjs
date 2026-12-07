import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCellSampler, createPlacementConfirmation } from '../original-ui/lan-ttt-vision.mjs';

const size = 180;
const calibration = { cameraWidth: size, cameraHeight: size, mmToCamera: [1,0,0,0,1,0,0,0,1], k1: 0 };
const frame = (stones = [], block = []) => {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const stone = stones.some(index => Math.hypot(x - (30 + 60 * (index % 3)), y - (30 + 60 * Math.floor(index / 3))) <= 11);
    const covered = block.includes(Math.floor(x / 60) + 3 * Math.floor(y / 60));
    const offset = 4 * (x + size * y);
    const tone = stone || covered ? 31 : x < 60 ? 126 : 179;
    data.set([tone, tone, tone, 255], offset);
  }
  return {data, width: size, height: size};
};

test('on both brighter and darker cells, a round dark piece is distinguished from a covered cell', () => {
  const scan = createCellSampler(calibration);
  for (let index = 0; index < 9; index++) {
    const observations = scan(frame([index]));
    assert.deepEqual(observations.flatMap((o, i) => o.kind === 'stone' ? [i] : []), [index]);
    assert.ok(observations[index].darkFraction > 0.06 && observations[index].centerOffset < 1);
  }
  assert.equal(scan(frame([], [7]))[7].kind, 'occluded');
});

test('prepare on clean fresh frames, then confirm a single new cell on three different frames', () => {
  const scan = createCellSampler(calibration), gate = createPlacementConfirmation();
  const board = new Array(9).fill(0);
  board[2] = 1; board[5] = 2;
  const empty = scan(frame([5])), central = scan(frame([4,5])), multiple = scan(frame([3,4,5]));
  let sequence = 0, timestamp = 0;
  const tick = cells => gate.update({ cells, sequence: ++sequence, now: timestamp += 320, board, seat: 2, physicalCells: [5] });
  assert.equal(tick(central).phase, 'clear-early');
  assert.equal(tick(empty).phase, 'baseline');
  assert.equal(tick(empty).phase, 'ready');
  assert.equal(tick(multiple).phase, 'multiple');
  assert.equal(tick(scan(frame([4]))).phase, 'old-stone');
  assert.equal(tick(central).frames, 1);
  assert.equal(gate.update({cells: central, sequence, now: timestamp + 200, board, seat: 2, physicalCells: [5]}), null);
  assert.equal(tick(central).frames, 2);
  assert.equal(tick(central).accepted, 4);
  assert.equal(tick(central).accepted, undefined);
  gate.reset();
  assert.equal(tick(central).phase, 'clear-early');
});

test('a frame outage resets the empty-board check instead of counting stale detections', () => {
  const scan = createCellSampler(calibration), gate = createPlacementConfirmation();
  const board = Array(9).fill(0);
  const args = { board, seat: 1, physicalCells: [] };
  const empty = scan(frame()), central = scan(frame([4]));
  for (let seq = 1; seq <= 2; seq++) gate.update({ ...args, cells: empty, sequence: seq, now: seq * 320 });
  assert.equal(gate.update({ ...args, cells: central, sequence: 3, now: 960 }).frames, 1);
  assert.equal(gate.update({ ...args, cells: central, sequence: 4, now: 2050 }).phase, 'clear-early');
});

test('a blue-lit black stone is detected against a bright projected cell', () => {
  const image = frame([4]);
  for (let n = 0; n < image.data.length; n += 4) {
    image.data.set(image.data[n] === 31 ? [70, 150, 200] : [251, 254, 255], n);
  }
  const cells = createCellSampler(calibration)(image);
  assert.deepEqual(cells.flatMap((cell, index) => cell.kind === 'stone' ? [index] : []), [4]);
});
