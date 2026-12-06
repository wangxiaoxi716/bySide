import { randomId } from './random-id.mjs';

const gameKinds = new Set(['chess', 'tic-tac-toe', 'monopoly']);
const operations = new Set(['roll', 'buy', 'skip', 'continue', 'undo', 'restart', 'end']);

export function connectProjectionSession(sessionId, onSnapshot, {
  fetcher = globalThis.fetch,
  EventStream = globalThis.EventSource,
  onConnection = () => {},
} = {}) {
  const path = `/api/v1/sessions/${encodeURIComponent(sessionId)}/presentation`;
  const abort = new AbortController();
  let latest;
  let streamUpdates = 0;
  const stream = new EventStream(`${path}/events`);

  function receive(snapshot) {
    if (abort.signal.aborted || snapshot?.sessionId !== sessionId ||
        !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 ||
        (latest && snapshot.revision < latest.revision) ||
        !snapshot.companion || typeof snapshot.companion !== 'object') return false;
    latest = snapshot;
    onSnapshot(snapshot);
    return true;
  }

  stream.addEventListener('presentation.updated', event => {
    let snapshot;
    try { snapshot = JSON.parse(event.data); } catch { return; }
    if (receive(snapshot)) {
      streamUpdates++;
      onConnection(true);
    }
  });
  stream.addEventListener('error', () => onConnection(false));

  async function refresh() {
    const startedAt = streamUpdates;
    try {
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]);
      const response = await fetcher(path, { cache: 'no-store', signal });
      if (!response.ok || abort.signal.aborted) return latest;
      const snapshot = await response.json();
      if (startedAt === streamUpdates || snapshot?.revision > latest?.revision) receive(snapshot);
    } catch { /* The last complete snapshot remains available during reconnect. */ }
    return latest;
  }

  async function action(name, input, requestId = randomId()) {
    let result;
    try {
      const response = await fetcher(`/api/v1/extensions/games/actions/${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, sessionId, input }),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(6500)]),
      });
      result = await response.json();
      if (typeof result?.ok !== 'boolean') {
        return { ok: false, message: typeof result?.message === 'string' ? result.message : '游戏操作没有完成。' };
      }
    } catch {
      return { ok: false, message: '暂时无法连接游戏服务，请查看棋局后再操作。' };
    }
    // The GET response and SSE share a revision. Replay results never replace a newer view.
    if (result.ok || result.code === 'STALE_GAME') await refresh();
    return result;
  }

  return {
    refresh,
    action,
    snapshot: () => latest,
    close() { abort.abort(); stream.close(); },
  };
}

export function projectionGame(view) {
  return view && gameKinds.has(view.kind) ? { game: view.kind, snapshot: view, connected: true } : null;
}

export function gameCommand(action, view, input = {}) {
  if (action === 'start' && gameKinds.has(input.game)) return { name: 'start', input: { game: input.game } };
  if (action === 'status') return { name: 'status', input: {} };
  if (typeof view?.gameId !== 'string' || !Number.isSafeInteger(view.revision)) {
    return { ok: false, message: '还没有开始游戏，请先选择五子棋、井字棋或大富翁。' };
  }
  const position = { gameId: view.gameId, expectedRevision: view.revision };
  if (action === 'place') {
    const { row, column, suggestion } = input;
    if (!Number.isInteger(row) || !Number.isInteger(column)) return { ok: false, message: '请说清楚落子的行和列。' };
    return { name: 'place', input: { ...position, row, column, ...(suggestion ? { suggestion } : {}) } };
  }
  if (operations.has(action)) return { name: 'operate', input: { ...position, action } };
  return { ok: false, message: '这个游戏操作暂不可用。' };
}

export function commandFromVoice(item, view) {
  let input;
  try { input = JSON.parse(item.arguments); } catch { /* Ask the user to clarify below. */ }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, message: '操作参数不完整，请再说一次。' };
  }
  if (item.name === 'open_tabletop_game') return gameCommand('start', view, input);
  if (item.name === 'operate_tabletop_game') return gameCommand(input.action, view, input);
  return { ok: false, message: '这个游戏操作暂不可用。' };
}
