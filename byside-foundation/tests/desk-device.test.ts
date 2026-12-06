import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeskTracking, readMjpeg } from '../server/src/desk-device';

test('the board camera parser preserves whole JPEG frames across arbitrary process chunks', () => {
  const frames: Buffer[] = [];
  const push = readMjpeg(frame => frames.push(frame));
  const first = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 1, 2, 0xff, 0xd9]);
  const second = Buffer.from([0xff, 0xd8, 3, 4, 0xff, 0xd9]);
  const stream = Buffer.concat([first, second].flatMap(frame => [
    Buffer.from(`--ffmpeg\r\nContent-type: image/jpeg\r\nContent-length: ${frame.length}\r\n\r\n`),
    frame,
    Buffer.from('\r\n'),
  ]));
  for (let offset = 0; offset < stream.length; offset += 7) push(stream.subarray(offset, offset + 7));
  assert.deepEqual(frames, [first, second]);
});

test('turning off board tracking invalidates old positions and calibration reports', () => {
  const tracking = new DeskTracking();
  const initial = tracking.snapshot();
  assert.equal(initial.settings.enabled, false);
  tracking.report({ revision: initial.settings.revision, status: '', point: null, calibrated: false });
  assert.ok(tracking.snapshot().output.online);

  const requested = tracking.configure({ enabled: true, target: 'blue-tag' });
  const active = tracking.calibrate();
  assert.ok(active.settings.calibration > requested.settings.calibration);
  const report = { revision: active.settings.revision, status: '角色跟随中', point: { x: 0.3, y: 0.6 }, calibrated: true };
  assert.equal(tracking.report(report), true);
  assert.deepEqual(tracking.snapshot().output.point, report.point);

  tracking.configure({ enabled: false });
  assert.equal(tracking.report(report), false);
  assert.equal(tracking.snapshot().output.point, null);
  assert.equal(tracking.snapshot().settings.enabled, false);
});
