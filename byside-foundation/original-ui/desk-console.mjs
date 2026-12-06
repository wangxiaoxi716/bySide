import { createDeskFrameFeed, deskDeviceRequest, subscribeDeskDevice } from './desk-device.mjs';
import { connectProjectionSession, gameCommand } from './projection-session.mjs';
import { randomId } from './random-id.mjs';
import { createReplyPlayback } from './desk-reply-playback.mjs';
import { playSpeech } from './speech-playback.mjs';
import { playRealtimeReply } from './realtime-reply.mjs';

const byId = id => document.getElementById(id);
const camera = byId('camera-preview');
const cameraStatus = byId('camera-status');
const cameraPause = byId('camera-pause');
const preview = byId('output-preview');
const trackingToggle = byId('tracking-toggle');
const trackingTarget = byId('tracking-target');
const trackingCalibrate = byId('tracking-calibrate');
const gameActions = byId('game-actions');
const gameChoices = byId('game-choices');
const chatHistory = byId('chat-history');
const chatInput = byId('chat-input');
const chatSend = byId('chat-send');
const audioMode = byId('chat-audio-mode');
const audioTest = byId('chat-audio-test');
const audioStop = byId('chat-audio-stop');
let cameraUrl, paused = false, device, devicePending = false;
let session, connected = false, gamePending = false, gameControlsKey = '';
let chatPending = false, draftRequest, chatRequest = 0, lastMessageKey = '';
let serverSynthesis = false, audioModeChosen = false, realtimePlayback;

function syncPreview(update) {
  preview.contentWindow?.postMessage({ deskConsole: 'sync', ...update }, location.origin);
}

function status(id, message, error = false) {
  const element = byId(id);
  element.textContent = message;
  element.dataset.error = String(error);
}

const playback = createReplyPlayback({
  async play(text, options) {
    const result = await playSpeech(text, { ...options, serverSynthesis });
    if (serverSynthesis && result.status === 'error' && !options.signal.aborted) {
      return playSpeech(text, { ...options, serverSynthesis: false });
    }
    return result;
  },
  onStatus(phase) {
    const labels = {
      idle: '',
      starting: '正在准备声音…',
      playing: '此电脑正在播放',
      ended: '播放完成',
      error: '播放失败，请检查系统语音或浏览器声音',
      timeout: '播放超时，请点击试播重试',
      unavailable: '此浏览器暂时没有可用的语音',
    };
    status('chat-audio-notice', labels[phase] || '', ['error', 'timeout', 'unavailable'].includes(phase));
  },
});

function updateAudioMode() {
  playback.enable(audioMode.value === 'system');
  audioTest.hidden = audioMode.value !== 'system';
  if (audioMode.value === 'realtime') status('chat-audio-notice', '');
}
audioMode.addEventListener('change', () => {
  audioModeChosen = true;
  updateAudioMode();
});
audioTest.addEventListener('click', () => playback.test());
audioStop.addEventListener('click', () => realtimePlayback?.abort());

function releasePreview() {
  camera.hidden = true;
  camera.removeAttribute('src');
  if (cameraUrl) URL.revokeObjectURL(cameraUrl);
  cameraUrl = undefined;
}

const cameraFeed = createDeskFrameFeed({
  onFrame(blob) {
    const prior = cameraUrl;
    cameraUrl = URL.createObjectURL(blob);
    camera.src = cameraUrl;
    camera.hidden = false;
    cameraStatus.hidden = true;
    if (prior) URL.revokeObjectURL(prior);
  },
  onUnavailable() {
    releasePreview();
    cameraStatus.hidden = false;
    cameraStatus.textContent = '等待板端摄像头，正在重试';
  },
});

function updateCamera() {
  const configured = device?.camera.configured;
  cameraPause.disabled = !configured;
  cameraPause.textContent = paused ? '恢复预览' : '暂停预览';
  if (configured && !paused && !document.hidden) { cameraFeed.start(); return; }
  cameraFeed.stop();
  releasePreview();
  cameraStatus.hidden = false;
  cameraStatus.textContent = !device ? '正在连接 RDK 摄像头' : !configured ? '板端摄像头尚未配置' : '预览已暂停';
}

function renderDevice() {
  const settings = device?.settings;
  const output = device?.output;
  const available = Boolean(device?.camera.configured);
  byId('camera-label').textContent = available ? device.camera.label : '';
  byId('output-status').textContent = output?.online ? '板端投影已同步' : '等待投影同步';
  byId('output-status').dataset.online = String(Boolean(output?.online));
  const calibrating = Boolean(settings?.calibration || output?.calibrationActive);
  trackingToggle.checked = Boolean(settings?.enabled);
  byId('tracking-label').textContent = trackingToggle.checked ? '开启' : '关闭';
  trackingToggle.disabled = !available || devicePending;
  trackingTarget.disabled = !available || devicePending || calibrating;
  if (settings) trackingTarget.value = settings.target;
  trackingCalibrate.disabled = !available || !output?.online || devicePending || calibrating;
  if (!devicePending && byId('tracking-notice').dataset.error !== 'true') {
    const description = !available ? '等待板端摄像头' : !output?.online ? '等待板端投影连接'
      : calibrating ? output.status || '准备四点校准'
      : settings.enabled ? output.status || '等待跟踪结果'
      : '跟踪已关闭';
    status('tracking-notice', description);
  }
  updateCamera();
  syncPreview({ device });
}

const stopDevice = subscribeDeskDevice(value => { device = value; renderDevice(); }, () => {
  if (device) device = { ...device, output: { ...device.output, online: false } };
  renderDevice();
});

async function changeTracking(path, method, body) {
  if (devicePending) return;
  devicePending = true;
  status('tracking-notice', '正在更新…');
  renderDevice();
  try { device = await deskDeviceRequest(path, { method, body }); }
  catch (error) { status('tracking-notice', error.message, true); }
  finally { devicePending = false; renderDevice(); }
}

trackingToggle.addEventListener('change', () => void changeTracking('tracking', 'PATCH', { enabled: trackingToggle.checked }));
trackingTarget.addEventListener('change', () => void changeTracking('tracking', 'PATCH', { target: trackingTarget.value }));
trackingCalibrate.addEventListener('click', () => void changeTracking('calibration', 'POST', {}));
cameraPause.addEventListener('click', () => { paused = !paused; updateCamera(); });
document.addEventListener('visibilitychange', updateCamera);

function renderGames() {
  const view = session?.game;
  const game = view?.game;
  byId('game-exit').disabled = !connected || !view || gamePending;
  for (const button of gameChoices.querySelectorAll('button')) {
    const active = button.dataset.game === view?.kind;
    button.setAttribute('aria-pressed', String(active));
    button.disabled = !connected || gamePending || active;
  }
  let actions = [];
  if (view?.kind === 'monopoly') {
    const phases = {
      roll: [['roll', '掷骰子']],
      decision: [['buy', '购买'], ['skip', '跳过']],
      event: [['continue', '继续']],
      'turn-end': [['continue', '继续']],
    };
    actions = phases[game.phase] || [];
  } else if (game?.moves?.length) actions = [['undo', '悔棋']];
  if (view) actions = [...actions, ['restart', '重新开始']];
  const key = JSON.stringify(actions);
  if (key !== gameControlsKey) {
    gameControlsKey = key;
    gameActions.replaceChildren(...actions.map(([action, label]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.gameAction = action;
      button.textContent = label;
      return button;
    }));
    gameActions.hidden = !actions.length;
  }
  for (const button of gameActions.querySelectorAll('button')) button.disabled = !connected || gamePending;
}

function renderHistory(messages) {
  const visible = messages.filter(message => ['assistant', 'user'].includes(message.role)).slice(-18);
  const key = visible.map(message => message.id).join(',');
  if (lastMessageKey === key) return;
  lastMessageKey = key;
  chatHistory.replaceChildren(...visible.map(message => {
    const item = document.createElement('li');
    item.className = message.role;
    const author = document.createElement('strong');
    author.textContent = message.role === 'user' ? '你' : '芽团';
    item.append(author, document.createTextNode(message.text));
    return item;
  }));
  chatHistory.scrollTop = chatHistory.scrollHeight;
}

async function refreshChat() {
  const request = ++chatRequest;
  try {
    const response = await fetch('/api/v1/snapshot', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!response.ok) return;
    const result = await response.json();
    if (request === chatRequest && Array.isArray(result.messages)) {
      renderHistory(result.messages);
      playback.receive(result.messages);
    }
  } catch { /* Retain messages while the connection recovers. */ }
}

let lastCompanionUpdate;
const presentation = connectProjectionSession('default', snapshot => {
  session = snapshot;
  syncPreview({ snapshot });
  renderGames();
  if (snapshot.companion.updatedAt !== lastCompanionUpdate) {
    lastCompanionUpdate = snapshot.companion.updatedAt;
    void refreshChat();
  }
}, {
  onConnection(online) {
    if (connected !== online && online) {
      void refreshChat();
      refreshChatMode();
    }
    connected = online;
    byId('connection').textContent = online ? 'RDK 已连接' : '正在重连 RDK';
    byId('connection').dataset.online = String(online);
    chatSend.disabled = !connected || chatPending;
    renderGames();
  },
});

async function operateGame(action, input) {
  if (gamePending) return;
  const command = gameCommand(action, session?.game, input);
  if (!command.name) { status('game-notice', command.message, true); return; }
  gamePending = true;
  renderGames();
  status('game-notice', '正在更新棋局…');
  try {
    const result = await presentation.action(command.name, command.input);
    status('game-notice', result.message, !result.ok);
  } finally { gamePending = false; renderGames(); }
}

gameChoices.addEventListener('click', event => {
  const game = event.target.closest('[data-game]')?.dataset.game;
  if (game) void operateGame('start', { game });
});
gameActions.addEventListener('click', event => {
  const action = event.target.closest('[data-game-action]')?.dataset.gameAction;
  if (action) void operateGame(action);
});
byId('game-exit').addEventListener('click', () => void operateGame('end'));
window.addEventListener('message', event => {
  if (event.origin !== location.origin || event.source !== preview.contentWindow) return;
  const message = event.data;
  if (message?.deskConsole === 'ready') syncPreview({ snapshot: session, device });
  if (message?.deskConsole !== 'place' || !connected) return;
  const game = session?.game;
  if (!game || game.gameId !== message.gameId || game.revision !== message.revision) {
    status('game-notice', '棋局已同步，请重新选择落子位置。');
    return;
  }
  void operateGame('place', { row: message.row, column: message.column });
});

function refreshChatMode() {
  void fetch('/api/v1/health', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
    .then(response => response.json())
    .then(health => {
      serverSynthesis = Boolean(health.speech?.ttsConfigured);
      const supportsNative = Boolean(window.WebSocket && (window.AudioContext || window.webkitAudioContext));
      const realtime = supportsNative && health.speech?.provider === 'bailian' && health.speech?.realtimeConfigured;
      audioMode.querySelector('[value="realtime"]').disabled = !realtime;
      audioMode.querySelector('[value="system"]').disabled = !(serverSynthesis || (window.speechSynthesis && window.SpeechSynthesisUtterance));
      if (!chatPending) {
        if ((!audioModeChosen && realtime) || (audioMode.value === 'realtime' && !realtime)) {
          audioMode.value = realtime ? 'realtime' : 'off';
        }
        updateAudioMode();
      }
      const mode = byId('chat-mode');
      mode.hidden = !['model', 'demo'].includes(health.mode);
      mode.textContent = health.mode === 'model' ? '模型模式' : '演示模式';
      mode.dataset.online = String(health.mode === 'model');
    })
    .catch(() => {});
}

byId('chat-form').addEventListener('submit', async event => {
  event.preventDefault();
  const text = chatInput.value.trim();
  if (!text || chatPending || !connected) return;
  if (draftRequest?.text !== text) draftRequest = { text, requestId: randomId() };
  chatPending = true;
  chatSend.disabled = true;
  chatInput.readOnly = true;
  audioMode.disabled = true;
  status('chat-notice', '等待芽团回应…');
  const modelAudio = audioMode.value === 'realtime';
  try {
    if (modelAudio) {
      realtimePlayback = new AbortController();
      audioStop.hidden = false;
      status('chat-audio-notice', '正在连接百炼原声…');
      await playRealtimeReply(text, {
        signal: realtimePlayback.signal,
        onAccepted: () => { chatInput.value = ''; draftRequest = undefined; },
        onPlay: () => {
          status('chat-notice', '');
          status('chat-audio-notice', '正在播放百炼原声');
        },
      });
      status('chat-audio-notice', '百炼原声播放完成');
    } else {
      const response = await fetch('/api/v1/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draftRequest), signal: AbortSignal.timeout(35000),
      });
      const result = await response.json();
      if (!response.ok || !result.message?.text) throw new Error(result.message || '文字对话未完成');
    }
    chatInput.value = '';
    draftRequest = undefined;
    status('chat-notice', '');
    await Promise.all([refreshChat(), presentation.refresh()]);
  } catch (error) {
    if (modelAudio) {
      status('chat-notice', '');
      status('chat-audio-notice', error.name === 'AbortError' ? '本轮播报已停止' : error.message, error.name !== 'AbortError');
      void refreshChat();
    } else status('chat-notice', error.name === 'TimeoutError' ? '等待回应超时，可以重试这条消息。' : error.message, true);
  } finally {
    realtimePlayback = undefined;
    audioStop.hidden = true;
    audioMode.disabled = false;
    chatPending = false;
    chatInput.readOnly = false;
    chatSend.disabled = !connected;
  }
});

window.addEventListener('pagehide', event => {
  realtimePlayback?.abort();
  playback.stop();
  if (event.persisted) return;
  presentation.close();
  stopDevice();
  cameraFeed.stop();
  releasePreview();
});
void presentation.refresh();
