import { lanTicTacToeFeedback, newlyConfirmedMove } from './lan-ttt-feedback.mjs';

const MAX_QUEUED = 4;

export function createGameAnnouncements(announce) {
  let soloGame, room, openingRound;
  let roomKnown = false, inRoom = false;
  return {
    solo(game) {
      const before = soloGame;
      soloGame = game;
      if (!roomKnown || inRoom || !before || !game || game.gameId !== before.gameId || game.revision <= before.revision ||
          (game.kind !== 'tic-tac-toe' && game.kind !== 'chess')) return;
      const moves = game.game.moves.length - before.game.moves.length;
      if (moves >= 1 && moves <= 2 && typeof game.speech === 'string' && game.speech.trim()) {
        announce(game.speech, 'solo', { kind: 'solo', gameId: game.gameId, revision: game.revision });
      }
    },
    room(state) {
      // Keep the last round identity across an SSE interruption. A reconnect
      // to the same round must stay quiet, but the host may have restarted it.
      if (!state) { roomKnown = false; return; }
      const before = room;
      const live = roomKnown;
      room = state.room;
      const snapshot = room?.snapshot;
      const previous = before?.snapshot;
      const emptyRound = snapshot?.status === 'active' && snapshot.game.moves.length === 0;
      if (!emptyRound) openingRound = undefined;
      else {
        const changed = previous?.status !== 'active' || previous.roundId !== snapshot.roundId;
        const caughtUp = previous?.roomId === snapshot.roomId && snapshot.revision > previous.revision;
        if (changed) openingRound = live || caughtUp ? snapshot.roundId : undefined;
      }
      roomKnown = true;
      inRoom = Boolean(room);
      if (!room?.connected || !snapshot || state.board.job || state.board.trial) return;
      if ((emptyRound && openingRound === snapshot.roundId) || (live && newlyConfirmedMove(before, room))) {
        openingRound = undefined;
        announce(lanTicTacToeFeedback(room).text, 'lan', {
          kind: 'lan', roomId: snapshot.roomId, roundId: snapshot.roundId, revision: snapshot.revision,
        });
      }
    },
  };
}

export function createReplyPlayback({ play, onStatus = () => {} }) {
  let seen = null;
  let enabled = false;
  let current, announcing = false, pendingAnnouncement;
  const queue = [];

  function stop() {
    const running = current;
    current = undefined;
    announcing = false;
    pendingAnnouncement = undefined;
    queue.length = 0;
    running?.abort();
  }

  async function next(announcement) {
    if (current || (!announcement && !queue.length)) return;
    const text = announcement?.text || queue.shift();
    const controller = new AbortController();
    current = controller;
    announcing = Boolean(announcement);
    onStatus('starting', announcing);
    let status = 'error', message = '';
    try {
      const result = await play(text, {
        signal: controller.signal,
        localOnly: announcing,
        gameAudioRequest: announcement?.request,
        onStart: () => { if (current === controller) onStatus('playing', announcing); },
      });
      status = result.status;
    } catch (error) {
      if (controller.signal.aborted) status = 'cancelled';
      else message = error?.message || '';
    }
    if (current !== controller) return;
    current = undefined;
    announcing = false;
    onStatus(status, Boolean(announcement), message);
    const followUp = queue.length ? undefined : pendingAnnouncement;
    pendingAnnouncement = undefined;
    void next(followUp);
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
      if (queue.length) {
        pendingAnnouncement = undefined;
        if (announcing) current.abort();
      }
      void next();
    },
    announce(text, allowed = enabled, request) {
      if (!allowed || queue.length || !text) return;
      const announcement = { text, request };
      if (announcing) pendingAnnouncement = announcement;
      else void next(announcement);
    },
    stopAnnouncement() {
      pendingAnnouncement = undefined;
      if (announcing) current.abort();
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
