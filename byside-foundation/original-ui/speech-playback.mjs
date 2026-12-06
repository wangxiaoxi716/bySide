let speakingSession = null;

function call(callback, value) {
  if (typeof callback !== 'function') return;
  try { callback(value); } catch (error) { console.warn('媒体回调未完成：', error); }
}

function beginSpeech(text, { signal, onStart } = {}) {
  const synth = globalThis.speechSynthesis;
  const Utterance = globalThis.SpeechSynthesisUtterance;
  if (signal?.aborted) return { started: false, promise: Promise.resolve({ status: 'cancelled' }) };
  if (!synth || !Utterance || typeof text !== 'string' || !text.trim()) {
    return { started: false, promise: Promise.resolve({ status: 'unavailable' }) };
  }
  stopSpeaking();
  let resolveSpeech;
  const promise = new Promise((resolve) => { resolveSpeech = resolve; });
  const session = { utterance: null, timer: null, ended: false, finish: null };
  const abort = () => {
    if (speakingSession === session) stopSpeaking();
    else session.finish('cancelled');
  };
  session.finish = (status) => {
    if (session.ended) return;
    session.ended = true;
    clearTimeout(session.timer);
    signal?.removeEventListener('abort', abort);
    if (session.utterance) {
      session.utterance.onstart = null;
      session.utterance.onend = null;
      session.utterance.onerror = null;
    }
    if (speakingSession === session) speakingSession = null;
    resolveSpeech({ status });
  };
  speakingSession = session;
  try {
    const utterance = new Utterance(text.trim().slice(0, 1600));
    session.utterance = utterance;
    utterance.lang = 'zh-CN';
    utterance.rate = 0.96;
    utterance.pitch = 1.04;
    const voices = synth.getVoices?.() || [];
    const voice = voices.find((item) => /^zh[-_]CN$/i.test(item.lang)) || voices.find((item) => /^zh/i.test(item.lang));
    if (voice) utterance.voice = voice;
    utterance.onstart = () => { if (!session.ended) call(onStart); };
    utterance.onend = () => session.finish('ended');
    utterance.onerror = () => session.finish('error');
    signal?.addEventListener('abort', abort, { once: true });
    // Some platforms never emit end/error when speech is interrupted. Always settle the caller.
    session.timer = setTimeout(() => {
      if (session.ended) return;
      const current = speakingSession === session;
      session.finish('timeout');
      if (current) { try { synth.cancel(); } catch { /* Already stopped. */ } }
    }, Math.min(120_000, Math.max(10_000, utterance.text.length * 300 + 5000)));
    synth.speak(utterance);
    return { started: true, promise };
  } catch {
    session.finish('error');
    return { started: false, promise };
  }
}

let ttsAudio = null;
let ttsAbort = null;

async function beginTTS(text, { signal, onStart, onFallback } = {}) {
  if (typeof text !== 'string' || !text.trim()) return { status: 'unavailable' };
  if (signal?.aborted) return { status: 'cancelled' };
  stopSpeaking();
  const abort = new AbortController();
  ttsAbort = abort;
  const onSignalAbort = () => abort.abort();
  signal?.addEventListener('abort', onSignalAbort, { once: true });
  try {
    const response = await fetch('/api/v1/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.trim().slice(0, 1600) }),
      signal: abort.signal,
    });
    if (!response.ok) {
      if (ttsAbort === abort) ttsAbort = null;
      signal?.removeEventListener('abort', onSignalAbort);
      call(onFallback);
      return beginSpeech(text, { signal, onStart }).promise;
    }
    const result = await response.json();
    const bytes = Uint8Array.from(atob(result.audio), c => c.charCodeAt(0));
    const blob = new Blob([bytes], { type: result.mime });
    if (abort.signal.aborted) {
      if (ttsAbort === abort) ttsAbort = null;
      signal?.removeEventListener('abort', onSignalAbort);
      return { status: 'cancelled' };
    }
    const objectUrl = URL.createObjectURL(blob);
    const audio = new Audio(objectUrl);
    ttsAudio = audio;
    return new Promise((resolve) => {
      const done = (status) => {
        URL.revokeObjectURL(objectUrl);
        if (ttsAudio === audio) ttsAudio = null;
        if (ttsAbort === abort) ttsAbort = null;
        signal?.removeEventListener('abort', onSignalAbort);
        resolve({ status });
      };
      audio.onended = () => done('ended');
      audio.onerror = () => done('error');
      abort.signal.addEventListener('abort', () => { audio.pause(); done('cancelled'); }, { once: true });
      audio.play().then(() => { if (!abort.signal.aborted) call(onStart); }).catch(() => done('error'));
    });
  } catch (error) {
    if (ttsAbort === abort) ttsAbort = null;
    signal?.removeEventListener('abort', onSignalAbort);
    if (error.name === 'AbortError' || abort.signal.aborted) return { status: 'cancelled' };
    call(onFallback);
    return beginSpeech(text, { signal, onStart }).promise;
  }
}

export function playSpeech(text, options = {}) {
  if (options.serverSynthesis === false) return beginSpeech(text, options).promise;
  return beginTTS(text, options);
}

export function stopSpeaking() {
  ttsAbort?.abort();
  ttsAbort = null;
  if (ttsAudio) {
    ttsAudio.pause();
    ttsAudio = null;
  }
  speakingSession?.finish('cancelled');
  try { globalThis.speechSynthesis?.cancel(); } catch { /* Speech service already closed. */ }
}
