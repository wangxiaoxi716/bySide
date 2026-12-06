import { queuePcmAudio } from './pcm-playback.mjs';

export async function playRealtimeReply(text, { signal, onAccepted = () => {}, onPlay = () => {} } = {}) {
  signal?.throwIfAborted();
  const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!Context || !globalThis.WebSocket) throw new Error('此浏览器暂不能播放模型原声');
  const audio = new Context();
  const sources = new Set();
  let socket, timer, finished = false, responseDone = false, sent = false;
  let playNext = 0, receivedAudio = false, transcript = '';

  return new Promise((resolve, reject) => {
    function finish(error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
      for (const source of sources) {
        source.onended = null;
        try { source.stop(); } catch { /* The buffer may have already ended. */ }
      }
      sources.clear();
      void audio.close().catch(() => {});
      if (error) reject(error);
      else resolve(transcript);
    }
    function cancel() { finish(new DOMException('本轮语音已停止', 'AbortError')); }
    function deadline(ms, message) {
      clearTimeout(timer);
      timer = setTimeout(() => finish(new Error(message)), ms);
    }
    signal?.addEventListener('abort', cancel, { once: true });
    deadline(15000, '连接百炼原声超时');
    void audio.resume().then(() => {
      if (finished) return;
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(`${protocol}//${location.host}/api/v1/speech/realtime`);
      socket.binaryType = 'arraybuffer';
      const send = message => socket.send(JSON.stringify(message));
      socket.onopen = () => send({ type: 'session.start', textOnly: true });
      socket.onerror = () => { if (!responseDone) finish(new Error('无法连接模型原声')); };
      socket.onclose = () => { if (!responseDone) finish(new Error('模型原声连接已断开')); };
      socket.onmessage = ({ data }) => {
        if (finished || responseDone) return;
        try {
          if (typeof data !== 'string') {
            const { source, endsAt } = queuePcmAudio(audio, data, playNext);
            playNext = endsAt;
            sources.add(source);
            source.onended = () => {
              sources.delete(source);
              if (responseDone && !sources.size) finish();
            };
            if (!receivedAudio) { receivedAudio = true; onPlay(); }
            deadline(30000, '模型音频传输超时');
            return;
          }
          const message = JSON.parse(data);
          if (message.type === 'session.ready' && !sent) {
            if (message.provider !== 'bailian-realtime') throw new Error('RDK 尚未启用百炼实时模型');
            sent = true;
            send({ type: 'input.text', text });
            deadline(30000, '等待百炼模型回复超时');
          } else if (message.type === 'transcript.final') onAccepted();
          else if (message.type === 'assistant.text.delta') transcript += message.text || '';
          else if (message.type === 'assistant.text.done') transcript = message.text || transcript;
          else if (message.type === 'response.done') {
            responseDone = true;
            send({ type: 'session.close' });
            if (!receivedAudio) finish(new Error('模型已回复，但本轮没有返回音频'));
            else if (!sources.size) finish();
            else deadline((playNext - audio.currentTime) * 1000 + 5000, '电脑播放模型原声超时');
          } else if (['error', 'input.error', 'transcript.error', 'response.canceled'].includes(message.type)) {
            finish(new Error(message.message || '模型原声已中断'));
          }
        } catch (error) { finish(error); }
      };
    }).catch(finish);
  });
}
