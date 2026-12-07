const BASE = '/api/v1/desk-device';

export async function deskDeviceRequest(path, { method = 'GET', body, signal } = {}) {
  const response = await fetch(`${BASE}/${path}`, {
    method, cache: 'no-store', signal: signal ?? AbortSignal.timeout(5000),
    ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const state = await response.json();
  if (!response.ok) throw new Error(state.message || '桌面设备请求失败');
  return state;
}

export function subscribeDeskDevice(onState, onDisconnect = () => {}) {
  const source = new EventSource(`${BASE}/events`);
  source.addEventListener('desk-device.updated', event => {
    let state;
    try { state = JSON.parse(event.data); } catch { return; }
    onState(state);
  });
  source.addEventListener('error', onDisconnect);
  return () => source.close();
}

export function createDeskFrameFeed({ onFrame, onUnavailable, interval = 135 }) {
  let operation, timer, lastFrame;
  async function read(signal) {
    try {
      const response = await fetch(`${BASE}/camera.jpg`, {
        cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(3200)]),
      });
      if (!response.ok) throw new Error('正在等待板端摄像头');
      const sequence = response.headers.get('X-Frame-Sequence');
      const frame = await response.blob();
      if (signal.aborted || !sequence || sequence === lastFrame) return;
      await onFrame(frame, sequence, signal, response.headers.get('X-Camera-Id'));
      if (!signal.aborted) lastFrame = sequence;
    } catch {
      if (!signal.aborted) onUnavailable();
    } finally {
      if (!signal.aborted) timer = setTimeout(() => void read(signal), interval);
    }
  }
  return {
    start() {
      if (operation) return;
      operation = new AbortController();
      void read(operation.signal);
    },
    stop() {
      operation?.abort();
      operation = undefined;
      lastFrame = undefined;
      clearTimeout(timer);
    },
  };
}
