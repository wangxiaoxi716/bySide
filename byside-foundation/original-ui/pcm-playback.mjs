export function queuePcmAudio(context, frame, playNext) {
  if (!(frame instanceof ArrayBuffer) || !frame.byteLength || frame.byteLength % 2) {
    throw new Error('实时语音音频格式无效');
  }
  const view = new DataView(frame);
  const audio = context.createBuffer(1, view.byteLength / 2, 24000);
  const samples = audio.getChannelData(0);
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
  const source = context.createBufferSource();
  source.buffer = audio;
  source.connect(context.destination);
  const startsAt = Math.max(context.currentTime + 0.06, playNext);
  source.start(startsAt);
  return { source, endsAt: startsAt + audio.duration };
}
