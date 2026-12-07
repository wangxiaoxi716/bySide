export function createIdleIntroLoop(play, onPhase, intervalMs = 30_000) {
  let enabled = false;
  let available = false;
  let started = false;
  let phase = 'off';
  let timer, playback;

  function setPhase(next) {
    if (phase === next) return;
    phase = next;
    onPhase(phase);
  }

  function interrupt() {
    clearTimeout(timer);
    timer = undefined;
    const current = playback;
    playback = undefined;
    current?.abort();
  }

  function schedule() {
    setPhase('waiting');
    timer = setTimeout(() => {
      timer = undefined;
      void narrate();
    }, intervalMs);
  }

  async function narrate() {
    if (!enabled || !available || playback) return;
    const current = new AbortController();
    playback = current;
    started = true;
    setPhase('loading');
    try {
      await play(current.signal, () => {
        if (playback === current) setPhase('playing');
      });
    } catch {
      if (playback === current) {
        playback = undefined;
        setPhase('error');
      }
      return;
    }
    if (playback !== current) return;
    playback = undefined;
    schedule();
  }

  return {
    start() {
      if (enabled && phase !== 'error') return;
      enabled = true;
      started = false;
      if (available) void narrate();
      else setPhase('paused');
    },
    setAvailable(next) {
      if (next === available) return;
      available = next;
      if (!enabled || phase === 'error') return;
      interrupt();
      if (!available) setPhase('paused');
      else if (started) schedule();
      else void narrate();
    },
    stop() {
      enabled = false;
      interrupt();
      setPhase('off');
    },
  };
}

export function createIdleIntroAudio(url) {
  let context, clip;

  return {
    unlock() {
      // The click belongs to the controller tab. Unlock audio before the exit request.
      const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!Audio) return;
      try {
        context ??= new Audio();
        void context.resume().catch(() => {});
      } catch { /* The loop reports an audio error after a successful exit. */ }
    },
    async play(signal, onStart) {
      if (!context) throw new Error('浏览器无法播放介绍');
      const audio = context;
      clip ??= fetch(url, { signal: AbortSignal.timeout(10_000) }).then(async response => {
        if (!response.ok) throw new Error('未取得介绍音频');
        return audio.decodeAudioData(await response.arrayBuffer());
      }).catch(error => {
        if (context === audio) clip = undefined;
        throw error;
      });
      const buffer = await clip;
      signal.throwIfAborted();
      if (audio.state !== 'running') throw new Error('浏览器声音未启用');

      await new Promise((resolve, reject) => {
        const source = audio.createBufferSource();
        source.buffer = buffer;
        function cleanup() {
          signal.removeEventListener('abort', stop);
          source.onended = null;
          source.disconnect();
        }
        function finish() { cleanup(); resolve(); }
        function stop() { source.stop(); finish(); }
        signal.addEventListener('abort', stop, { once: true });
        source.onended = finish;
        try {
          source.connect(audio.destination);
          source.start();
        } catch (error) {
          cleanup();
          reject(error);
          return;
        }
        onStart();
      });
    },
    close() {
      void context?.close().catch(() => {});
      context = undefined;
      clip = undefined;
    },
  };
}
