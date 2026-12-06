import { loadCv } from './camera-overlay.mjs';
import { mountMarkerFollow } from './marker-follow.mjs';
import { createDeskFrameFeed, deskDeviceRequest, subscribeDeskDevice } from './desk-device.mjs';

// The projector follows its own camera and reports normalized coordinates to the console preview.
export function mountDeskProjector({ root, motion, geometry, rects, board, setCalibration, physical }) {
  let settings, frame, calibrationRequestedAt = 0, handledCalibration = 0;
  let status = '', point = null, dot = null, calibrationActive = false;
  let renderTimer, reporting = false, dirty = false, closed = false, heartbeat;

  function queueReport() {
    if (closed || !settings) return;
    dirty = true;
    if (!renderTimer && !reporting) renderTimer = setTimeout(report, 110);
  }
  async function report() {
    renderTimer = undefined;
    if (closed || !settings || !dirty) return;
    dirty = false;
    reporting = true;
    try {
      await deskDeviceRequest('renderer', { method: 'POST', body: {
        revision: settings.revision, status, point, dot, calibrationActive, handledCalibration,
        calibrated: follower.isCalibrated(),
      } });
    } catch { /* The next heartbeat retries after a service reconnect. */ }
    finally { reporting = false; if (dirty) queueReport(); }
  }
  const notice = value => { if (status !== value) { status = value; queueReport(); } };
  const follower = mountMarkerFollow({
    root, controls: document.createElement('div'), loadCv, getFrame: () => frame,
    device: () => frame ? 'rdk-camera' : undefined, motion, onStatus: notice, hideWhenMissing: false, physical,
    output: {
      connected: () => true, geometry, rects, board,
      send(message) {
        if (message.type === 'follow') {
          const next = message.point ?? null;
          if (point?.x !== next?.x || point?.y !== next?.y) { point = next; queueReport(); }
        } else if (message.type === 'calibration') {
          calibrationActive = message.calibrating;
          dot = message.target ?? null;
          setCalibration(calibrationActive, dot);
          queueReport();
        }
      },
    },
  });

  function releaseFrame() { frame?.source.close(); frame = undefined; }
  function maybeCalibrate() {
    if (!settings?.enabled || !settings.calibration || settings.calibration === handledCalibration || !frame || calibrationActive) return;
    handledCalibration = settings.calibration;
    void follower.calibrate().finally(queueReport);
    queueReport();
  }
  const feed = createDeskFrameFeed({
    interval: 95,
    async onFrame(blob, sequence, signal) {
      const image = await createImageBitmap(blob);
      if (signal.aborted) { image.close(); return; }
      const recovering = !frame;
      releaseFrame();
      frame = { source: image, width: image.width, height: image.height, sequence };
      if (recovering) { void follower.resume(); queueReport(); }
      maybeCalibrate();
    },
    onUnavailable() {
      if (frame) { releaseFrame(); follower.stop(); }
      notice('摄像头正在连接，或暂时离线');
      if (settings?.calibration && settings.calibration !== handledCalibration && performance.now() - calibrationRequestedAt > 5000) {
        handledCalibration = settings.calibration;
        notice('校准未开始，请检查 T25 后重试');
        queueReport();
      }
    },
  });

  const disconnect = subscribeDeskDevice(state => {
    if (!state.camera.configured) return;
    const next = state.settings;
    if (next.calibration && next.calibration !== settings?.calibration) calibrationRequestedAt = performance.now();
    const changed = next.revision !== settings?.revision;
    settings = next;
    if (changed) {
      follower.stop();
      follower.setMode(settings.target);
      if (settings.enabled) {
        feed.start();
        if (frame) void follower.resume();
        else notice('等待板端摄像头');
      } else {
        feed.stop();
        releaseFrame();
        notice('');
      }
      queueReport();
    }
    if (!heartbeat) heartbeat = setInterval(queueReport, 2000);
    maybeCalibrate();
  }, () => {
    settings = undefined;
    handledCalibration = 0;
    feed.stop();
    releaseFrame();
    follower.stop();
  });

  return () => {
    closed = true;
    clearTimeout(renderTimer);
    clearInterval(heartbeat);
    disconnect();
    feed.stop();
    releaseFrame();
    follower.stop();
  };
}
