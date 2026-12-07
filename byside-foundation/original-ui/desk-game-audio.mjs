import { randomId } from './random-id.mjs';

// The operator selects one console tab per browser. A page refresh needs a new
// user gesture to resume Web Audio, even if this computer played the last game.
export function createDeskGameAudio() {
  const owner = randomId();
  const storageKey = 'byside:game-audio-tab';
  let audio;

  function selected() {
    if (!audio) return false;
    try { return localStorage.getItem(storageKey) === owner; }
    catch { return true; }
  }

  async function activate() {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) throw new Error('此浏览器不支持棋局语音播放');
    if (!audio || audio.state === 'closed') audio = new Context();
    try { localStorage.setItem(storageKey, owner); } catch { /* Storage can be unavailable in private mode. */ }
    await audio.resume();
  }

  async function play(request, { signal, onStart }) {
    if (!selected() || signal.aborted) return { status: 'cancelled' };
    if (audio.state !== 'running') throw new Error('请点击「试播棋局语音」启用此电脑的声音');
    const context = audio;
    const response = await fetch('/api/v1/game-audio', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    });
    if (response.status === 409) return { status: 'cancelled' };
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(body?.message || '百炼棋局语音暂时不可用');
    }
    const buffer = await context.decodeAudioData(await response.arrayBuffer());
    if (!selected() || signal.aborted) return { status: 'cancelled' };
    return new Promise(resolve => {
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      const end = status => {
        source.onended = null;
        signal.removeEventListener('abort', cancel);
        clearTimeout(timer);
        source.stop();
        source.disconnect();
        resolve({ status });
      };
      const cancel = () => end('cancelled');
      const timer = setTimeout(() => end('timeout'), buffer.duration * 1000 + 4500);
      signal.addEventListener('abort', cancel, { once: true });
      source.onended = () => end('ended');
      source.start();
      onStart();
    });
  }

  function close() {
    if (audio) void audio.close().catch(() => {});
    audio = undefined;
    try {
      if (localStorage.getItem(storageKey) === owner) localStorage.removeItem(storageKey);
    } catch { /* A private session has no durable selection. */ }
  }
  return { activate, selected, play, close, storageKey };
}
