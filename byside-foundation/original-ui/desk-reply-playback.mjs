const MAX_QUEUED = 4;

export function createReplyPlayback({ play, onStatus = () => {} }) {
  let seen = null;
  let enabled = false;
  let current;
  const queue = [];

  function stop() {
    const running = current;
    current = undefined;
    queue.length = 0;
    running?.abort();
  }

  async function next() {
    if (current || !queue.length) return;
    const text = queue.shift();
    const controller = new AbortController();
    current = controller;
    onStatus('starting');
    let status = 'error';
    try {
      const result = await play(text, {
        signal: controller.signal,
        onStart: () => { if (current === controller) onStatus('playing'); },
      });
      status = result.status;
    } catch { /* Report the playback error without interrupting chat. */ }
    if (current !== controller) return;
    current = undefined;
    onStatus(status);
    void next();
  }

  return {
    receive(messages) {
      const replies = messages.filter(message => message.role === 'assistant' &&
        typeof message.id === 'string' && typeof message.text === 'string' && message.text.trim());
      if (enabled && seen) {
        for (const reply of replies) if (!seen.has(reply.id)) queue.push(reply.text);
        if (queue.length > MAX_QUEUED) queue.splice(0, queue.length - MAX_QUEUED);
      }
      seen = new Set(replies.map(reply => reply.id));
      void next();
    },
    enable(value) {
      enabled = value;
      if (!enabled) stop();
      onStatus('idle');
    },
    test() {
      stop();
      queue.push('你好，我是芽团。现在用这台电脑播放我的声音。');
      void next();
    },
    stop,
  };
}
