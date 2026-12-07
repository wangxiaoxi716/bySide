import { characterArt, miniStats } from './stage.js';
import { getMotionAsset } from './animations.js';
import { GAME_AR_MESSAGE, GAME_AR_WINDOW, createGameProjectionController, validGameSelection } from './game-ar-control.js';
import { renderGameProjection } from './game-ar-view.js';
import { createFollowerMotion } from './marker-follow.mjs';
import { readProjectedBoard } from './physical-chess.mjs';
import { createPresentationChannel } from './presentation.mjs';
import { commandFromVoice, connectProjectionSession, gameCommand, projectionGame } from './projection-session.mjs';
import { subscribeDeskDevice } from './desk-device.mjs';

const root = document.querySelector('#projection-root');
const SCENE_WIDTH = 510;
const SCENE_HEIGHT = 300;
let previous = '';
let overlay = null;
const params = new URL(location.href).searchParams;
const outputOnly = params.get('display') === '1';
const sessionId = params.get('session') || 'default';
document.documentElement.toggleAttribute('data-projection-output',outputOnly);

function render(s) {
  const key = JSON.stringify([s.character, s.customImage, s.mood, s.motion, s.growthStage, s.flowerCount, s.flowerStyle, s.demoStep, getMotionAsset(s)]);
  const p = s.projection;
  const viewport = window.visualViewport;
  const width = Math.max(1, Math.min(innerWidth || 1, viewport?.width || innerWidth || 1));
  const height = Math.max(1, Math.min(innerHeight || 1, viewport?.height || innerHeight || 1));
  const requestedScale = Number.isFinite(p.scale) && p.scale > 0 ? p.scale : 1;
  const scale = Math.min(width * 0.82 / SCENE_WIDTH, height * 0.78 / SCENE_HEIGHT) * Math.min(requestedScale, 1);
  const offsetX = (width - SCENE_WIDTH * scale) / 2;
  const offsetY = (height - SCENE_HEIGHT * scale) / 2;
  // Bounds must use the complete transformed scene, including its speech bubble.
  // On narrow/short screens, shrink first and then clamp the requested offsets.
  if (!overlay?.isActive()) {
  root.style.left = `${Math.max(0, Math.min(offsetX, width - SCENE_WIDTH * scale))}px`;
  root.style.top = `${Math.max(0, Math.min(offsetY, height - SCENE_HEIGHT * scale))}px`;
  root.style.transform = `scale(${scale})`;
  }

  if (!root.firstElementChild) {
    root.innerHTML = '<div class="projection-scene"><canvas class="ar-original-effects" width="510" height="300" aria-hidden="true"></canvas><div class="projection-rug"></div><div class="projection-character"></div><div class="projection-bubble" aria-live="polite"></div><div class="projection-stats"></div><div id="projection-live-status" aria-live="polite"></div></div>';
  }
  if (key !== previous) {
    root.querySelector('.projection-character').innerHTML = characterArt(s, { decorateAnimation: false });
    previous = key;
  }
  const bubble = root.querySelector('.projection-bubble');
  if (bubble.textContent !== s.speech) {
    bubble.textContent = s.speech;
    bubble.scrollTop = bubble.scrollHeight;
  }
  const stats = root.querySelector('.projection-stats');
  stats.innerHTML = miniStats(s);
  stats.hidden = !p.showStats;
  const gameCaption = root.querySelector('.gar-voice-caption');
  const captionText = s.motion === 'speaking' ? s.speech : gameCaption?.dataset.gameReply || s.speech;
  if (gameCaption && gameCaption.textContent !== captionText) gameCaption.textContent = captionText;
  const mascot=root.querySelector('.gar-mascot');
  if(mascot&&mascot.dataset.motionKey!==key){
    mascot.innerHTML=characterArt({...s,character:'yatuan'},{decorateAnimation:false});
    mascot.dataset.motionKey=key;
  }
  overlay?.render();
}

function mountOutput() {
  const controller=window.opener;
  const preview = params.get('preview') === '1';
  const bridged = preview && window.parent !== window;
  const interactive = bridged && params.get('control') === '1';
  const send=message=>controller?.postMessage({projectionOutput:true,...message},location.origin);
  const localVoice = createPresentationChannel({ channel: typeof BroadcastChannel === 'function'
    ? new BroadcastChannel('yatuan-companion:presentation:v1') : null });
  let snapshot, legacyGame, demoPreview;
  const idle = {
    character: 'yatuan', mood: 'happy', motion: 'idle', speech: '', growthStage: 0,
    flowerCount: 1, flowerStyle: 'cream', energy: 0, intimacy: 0, growth: 0,
    projection: { x: 32, y: 32, scale: 1, showStats: false },
  };
  function visibleCompanion() {
    const companion = snapshot?.companion;
    if (!companion) return idle;
    return { ...companion, ...observationSpeech(snapshot), ...snapshot.voice, ...localVoice.getState(), ...demoPreview,
      projection: { x: companion.projectionX, y: companion.projectionY,
        scale: companion.projectionScale, showStats: companion.showStats } };
  }
  render(visibleCompanion());
  root.toggleAttribute('data-game-input', interactive);
  const host=document.createElement('div'), dot=document.createElement('div'), intro=document.createElement('video');
  host.className='gar-root';host.hidden=true;root.append(host);
  dot.className='marker-calibration';dot.hidden=true;document.body.append(dot);
  intro.className='projection-output-intro';intro.hidden=true;intro.muted=true;intro.playsInline=true;
  document.body.prepend(intro);
  document.querySelector('.projection-bg-video').remove();
  const stopIntro=()=>{intro.pause();intro.hidden=true;};
  intro.addEventListener('ended',stopIntro);
  let calibrationTimer,reportFrame=0,lastReport=0,lastGameKey='';
  function projectionRects() {
    return [...root.querySelectorAll('.projection-character,.projection-bubble,.projection-stats,.gar-root')]
      .filter(element => !element.closest('[hidden]') && getComputedStyle(element).visibility === 'visible')
      .map(element => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        return { left, right, top, bottom };
      })
      .filter(rect => rect.left < rect.right && rect.top < rect.bottom);
  }
  function screenGeometry() {
    const fullscreen = Boolean(document.fullscreenElement) ||
      (Math.abs(innerWidth - screen.width) <= 2 && Math.abs(innerHeight - screen.height) <= 2);
    return [innerWidth, innerHeight, devicePixelRatio, screenX, screenY, fullscreen];
  }
  function reportBounds(){
    if (!controller) return;
    send({type:'bounds',geometry:screenGeometry(),rects:projectionRects(),board:readProjectedBoard(root)});
    lastReport=performance.now();
  }
  function report(){
    if(!controller||reportFrame||performance.now()-lastReport<60)return;
    reportFrame=requestAnimationFrame(()=>{reportFrame=0;reportBounds();});
  }
  function setCalibration(active,target){
    clearTimeout(calibrationTimer);
    document.body.classList.toggle('marker-calibrating',active);
    dot.hidden=!active||!target;
    if(!dot.hidden){dot.style.left=`${target.x*100}%`;dot.style.top=`${target.y*100}%`;}
    if(active)calibrationTimer=setTimeout(()=>setCalibration(false),2500);
  }
  const motion=createFollowerMotion(root,report);
  let lanBoard;
  const redraw=()=>{ render(visibleCompanion()); motion.redraw(); lanBoard?.draw(); };
  function renderView() {
    const view = legacyGame || projectionGame(snapshot?.game);
    const key = JSON.stringify(view);
    if (key !== lastGameKey) {
      lastGameKey = key;
      host.hidden = !view;
      root.querySelector('.projection-scene').hidden = Boolean(view);
      if (view) host.innerHTML = renderGameProjection(view, { interactive: interactive && !legacyGame });
      else host.replaceChildren();
      reportBounds();
    }
    redraw();
  }
  function showSnapshot(value) {
    snapshot = value;
    renderView();
  }
  let lastCalibration = '';
  function mirrorDevice(device) {
    const { settings, output } = device || {};
    motion.update(settings?.enabled && output?.online ? output.point ?? undefined : undefined, settings?.target !== 'marker');
    const active = Boolean(output?.online && output.calibrationActive);
    const target = active ? output.dot : null;
    const key = JSON.stringify([active, target]);
    if (key !== lastCalibration) {
      lastCalibration = key;
      setCalibration(active, target);
    }
  }
  const presentation = bridged ? null : connectProjectionSession(sessionId, showSnapshot);
  void presentation?.refresh();
  let closeDevice, closed = false;
  if (preview && !bridged && sessionId === 'default') {
    closeDevice = subscribeDeskDevice(mirrorDevice, () => mirrorDevice(null));
  } else if (!controller && sessionId === 'default' && window.top === window && ['127.0.0.1', 'localhost'].includes(location.hostname)) {
    void import('./desk-projector.mjs').then(({ mountDeskProjector }) => {
      if (closed) return;
      closeDevice = mountDeskProjector({
        root, motion, geometry: screenGeometry, rects: projectionRects, board: () => readProjectedBoard(root),
        setCalibration, physical: { game: () => snapshot?.game, play: (row, column, image) =>
          playPhysicalMove(() => snapshot?.game, command => presentation.action(command.name, command.input), row, column, image) },
      });
    });
  }
  if (sessionId === 'default' && !controller) {
    const physical = !preview && window.top === window && ['127.0.0.1', 'localhost'].includes(location.hostname);
    if (physical || preview) void import('./lan-ttt-projection.mjs').then(({ mountLanTicTacToeProjection }) => {
      if (!closed) lanBoard = mountLanTicTacToeProjection({ geometry: screenGeometry, companion: visibleCompanion, physical });
    });
  }
  if (interactive) host.addEventListener('click', event => {
    const cell = event.target.closest('[data-projection-cell]');
    if (!cell || !snapshot?.game || legacyGame) return;
    const size = snapshot.game.kind === 'chess' ? 15 : 3;
    const index = Number(cell.dataset.projectionCell);
    window.parent.postMessage({
      deskConsole: 'place', gameId: snapshot.game.gameId, revision: snapshot.game.revision,
      row: Math.floor(index / size) + 1, column: index % size + 1,
    }, location.origin);
  });
  window.addEventListener('message',event=>{
    if (event.origin !== location.origin) return;
    if (bridged && event.source === window.parent && event.data?.deskConsole === 'sync') {
      if (event.data.snapshot?.sessionId === sessionId) showSnapshot(event.data.snapshot);
      if ('device' in event.data) mirrorDevice(event.data.device);
      return;
    }
    if(event.source!==controller||!event.data?.projectionControl)return;
    const message=event.data;
    if(message.type==='report-bounds')reportBounds();
    else if(message.type==='follow')motion.update(message.point,message.stoneMode);
    else if(message.type==='calibration')setCalibration(message.calibrating,message.target);
    else if(message.type==='game'){
      legacyGame=message.view;
      renderView();
    }else if(message.type==='demo-preview'){
      demoPreview=message.preview;
      redraw();
    }else if(message.type==='intro'){
      if(!intro.src)intro.src='./开场视频.mp4';
      intro.currentTime=0;intro.hidden=false;void intro.play().catch(stopIntro);
    }else if(message.type==='stop-intro')stopIntro();
  });
  const full=()=>{if(!document.fullscreenElement)void document.documentElement.requestFullscreen().catch(()=>{});};
  if (!preview) {
    document.addEventListener('dblclick',full);
    document.addEventListener('keydown',event=>{if(event.key.toLowerCase()==='f')full();});
  }
  document.addEventListener('fullscreenchange',()=>{redraw();reportBounds();});
  window.addEventListener('resize',redraw);
  window.visualViewport?.addEventListener('resize', redraw);
  const heartbeat=controller ? setInterval(reportBounds,1000) : undefined;
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    closed = true;
    closeDevice?.(); lanBoard?.close();
    clearInterval(heartbeat); presentation?.close(); localVoice.close(); send({type:'closed'});
  });
  localVoice.subscribe(redraw);
  if (bridged) window.parent.postMessage({ deskConsole: 'ready' }, location.origin);
  send({type:'ready'});reportBounds();
}

async function playPhysicalMove(currentGame, runGame, row, column, image) {
  const board = currentGame();
  const size = board?.kind === 'chess' ? 15 : 3;
  const index = (row - 1) * size + column - 1;
  if (board?.game.board?.[index] !== 0) return { ok: false, message: '这个位置不能落子' };
  let suggestion;
  try {
    const response = await fetch('/api/v1/vision/game-move', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ game: board.kind, board: board.game.board, index, image }),
      signal: AbortSignal.timeout(4300),
    });
    if (response.ok) suggestion = (await response.json()).suggestion;
  } catch { /* The game engine still plays its turn if vision is unavailable. */ }
  const latest = currentGame();
  if (board.gameId !== latest?.gameId || board.revision !== latest?.revision) {
    return { ok: false, message: '棋局已变化，请在当前棋盘重新落子' };
  }
  return runGame(gameCommand('place', board, { row, column, suggestion }));
}

function observationSpeech(snapshot) {
  const { message, advice, observation } = snapshot?.observation || {};
  if (typeof message !== 'string' || !message.trim()) return {};
  // A later saved reply takes over the bubble after this one-shot observation.
  if (Date.parse(snapshot.companion?.updatedAt) > Date.parse(observation?.observedAt)) return {};
  const speech = typeof advice === 'string' && advice.trim() && !message.includes(advice)
    ? `${message}\n${advice}` : message;
  return { speech };
}

async function mountControls(){
const [
  { getState, subscribe, subscribePresentation },
  { getDemoCharacterState, subscribeDemo },
  { mountLiveUI }, { discoverLocalAI }, { mountCameraOverlay }, { voiceGameTools },
] = await Promise.all([
  import('./state.js'), import('./demo.js'), import('./live-ui.js'), import('./live.js'),
  import('./camera-overlay.mjs'), import('./voice-games.js'),
]);
let displayWindow,displayGeometry,displayRects,displayBoard,legacyGame=null,managedGame=null;
let presentedGame = null;
let snapshot;
const visibleCompanion = () => {
  const state = getState();
  // Live microphone captions and demo scenes have priority over the last explicit observation.
  const speaking = ['speaking', 'listening', 'thinking'].includes(state.motion);
  return getDemoCharacterState(speaking ? state : { ...state, ...observationSpeech(snapshot) });
};
const repaint = () => render(visibleCompanion());
repaint();
subscribe(repaint);
subscribePresentation(repaint);
subscribeDemo(() => { repaint(); sendDemoPreview(); });
window.addEventListener('resize', repaint);
window.visualViewport?.addEventListener('resize', repaint);
const output={
  connected:()=>Boolean(displayWindow&&!displayWindow.closed),
  geometry:()=>displayWindow&&!displayWindow.closed?displayGeometry:undefined,
  rects:()=>output.geometry()?displayRects:undefined,
  board:()=>output.geometry()?displayBoard:null,
  send:message=>{if(displayWindow&&!displayWindow.closed)displayWindow.postMessage({projectionControl:true,...message},location.origin);},
};
function sendDemoPreview() {
  const state = visibleCompanion();
  const preview = state.demoStep !== undefined ? Object.fromEntries(
    ['character', 'mood', 'motion', 'speech', 'energy', 'intimacy', 'growth', 'growthStage',
      'flowerCount', 'flowerStyle', 'demoStep', 'demoGrowthFrame'].map(key => [key, state[key]]),
  ) : null;
  output.send({ type: 'demo-preview', preview });
}
window.addEventListener('message',event=>{
  if(event.origin!==location.origin||!event.source||!event.data?.projectionOutput)return;
  if(event.source!==displayWindow){
    if(output.connected()||event.data.type==='closed')return;
    try{
      const sender=new URL(event.source.location.href);
      if(event.source.opener!==window||sender.origin!==location.origin||sender.pathname!==location.pathname||sender.searchParams.get('display')!=='1')return;
    }catch{return;}
    displayWindow=event.source;displayGeometry=undefined;displayRects=undefined;
    output.send({type:'game',view:legacyGame});
  }
  const message=event.data;
  if(message.type==='ready'){
    output.send({type:'game',view:legacyGame});sendDemoPreview();output.send({type:'report-bounds'});
  }
  if(message.type==='bounds'){
    const changed=JSON.stringify(displayGeometry)!==JSON.stringify(message.geometry);
    displayGeometry=message.geometry;displayRects=message.rects;displayBoard=message.board;
    if(changed)overlay?.refreshOutput();
  }
  if(message.type==='closed'){displayGeometry=undefined;displayRects=undefined;overlay?.refreshOutput();}
});
const openDisplay=document.createElement('button');
openDisplay.type='button';openDisplay.textContent='打开纯投影输出';
document.querySelector('#projection-black').after(openDisplay);
openDisplay.onclick=()=>{
  if(output.connected()){output.send({type:'report-bounds'});displayWindow.focus();return;}
  const url=new URL('projection.html',location.href);url.searchParams.set('display','1');
  if (sessionId !== 'default') url.searchParams.set('session', sessionId);
  displayGeometry=undefined;displayRects=undefined;
  displayWindow=window.open(url,'yatuan-clean-output','popup,width=1000,height=650');
  if(displayWindow)document.querySelector('#projection-black').click();
  else document.querySelector('.projection-tools span').textContent='请允许弹出投影窗口';
};
document.querySelector('#projection-fullscreen').onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    document.querySelector('.projection-tools span').textContent = '请使用浏览器的全屏功能';
  }
};

const presentation = connectProjectionSession(sessionId, value => {
  const firstSnapshot = !snapshot;
  snapshot = value;
  managedGame = projectionGame(value.game);
  if (firstSnapshot && managedGame && root.hidden && params.get('ar') !== '1' && !legacyGame) {
    document.querySelector('#projection-black').click();
  }
  updateGameView();
}, {
  onConnection: connected => {
    document.querySelector('#projection-sync').textContent = connected ? '会话已同步' : '正在重连会话';
  },
});
async function runGame(command) {
  if (!command.name) return command;
  const result = await presentation.action(command.name, command.input);
  if (result.ok && command.name === 'start' && gameProjection.isActive()) gameProjection.clear();
  return result;
}
const liveUI=mountLiveUI({
  realtimeTools: voiceGameTools,
  onRealtimeToolCall: async item => {
    if (gameProjection.isActive() && item.name === 'operate_tabletop_game') {
      return { ok: false, message: '当前棋盘由其他窗口控制。请先说开始一局语音对局。' };
    }
    const command = commandFromVoice(item, snapshot?.game);
    const { view: _view, changed: _changed, ...result } = await runGame(command);
    if (item.name === 'open_tabletop_game' && result.ok && root.hidden) {
      return { ...result, message: `${result.message} 若要看到 AR 棋盘，请连接摄像头并识别白纸或手动圈定桌面。` };
    }
    return result;
  },
});
const currentGame = () => legacyGame ? null : snapshot?.game;
overlay=mountCameraOverlay({root,liveUI,output,restoreProjection:repaint,physical:{
  game:currentGame,
  play:(row,column,image)=>playPhysicalMove(currentGame,runGame,row,column,image),
}});
const voiceButton = document.querySelector('#projection-voice');
const voiceStatus = document.querySelector('#projection-voice-status');
let voiceStarting = false, voiceStopping = false, voiceOperation = 0, voiceNotice = '';
function renderVoiceControl(status = liveUI.controller.getStatus()) {
  const active = voiceStarting || status.active;
  voiceButton.disabled = voiceStopping;
  voiceButton.textContent = voiceStopping ? '正在结束…' : active ? '结束实时语音' : '开始实时语音';
  voiceButton.setAttribute('aria-pressed', String(active));
  const messages = { starting: '正在连接…', listening: status.observing ? '正在听你说话 · 桌面观察已开启' : '正在听你说话', thinking: '正在思考…', speaking: '芽团正在回应…', stopping: '正在结束…' };
  if (voiceStopping) voiceStatus.textContent = '正在结束…';
  else if (voiceStarting && !status.active) voiceStatus.textContent = '正在连接…';
  else if (status.active) {
    const connected = ['listening', 'thinking', 'speaking'].includes(status.voiceState);
    if (status.error) voiceStatus.textContent = status.error;
    else if (status.micWarning) voiceStatus.textContent = status.micWarning;
    else if (status.voiceWarning) voiceStatus.textContent = connected ? `语音已连接。${status.voiceWarning}` : status.voiceWarning;
    else voiceStatus.textContent = messages[status.voiceState] || '正在连接…';
  }
  else voiceStatus.textContent = voiceNotice || status.error || (overlay.isActive() ? '可结合桌面画面' : '');
}
liveUI.controller.subscribe(renderVoiceControl);
voiceButton.addEventListener('click', async () => {
  if (voiceStopping) return;
  if (voiceStarting || liveUI.controller.getStatus().active) {
    overlay.stopIntro();
    output.send({type:'stop-intro'});
    voiceOperation++; voiceStarting = false; voiceStopping = true; voiceNotice = '';
    renderVoiceControl();
    try { await liveUI.stopDirect(); }
    finally { voiceStopping = false; renderVoiceControl(); }
    return;
  }
  const operation = ++voiceOperation;
  overlay.playIntro();
  output.send({type:'intro'});
  voiceStarting = true; voiceNotice = '';
  renderVoiceControl();
  try { await liveUI.startDirect({audioOnly:true}); }
  catch (error) { if (operation === voiceOperation && error.name !== 'AbortError') voiceNotice = error.message || '实时语音暂时不可用。'; }
  finally {
    if (operation === voiceOperation) { voiceStarting = false; renderVoiceControl(); }
  }
});
window.name = GAME_AR_WINDOW;
const gameHost = document.createElement('div');
gameHost.className = 'gar-root';
gameHost.hidden = true;
root.append(gameHost);
const companionButton = document.querySelector('#projection-companion');
const gamePicker = document.querySelector('#projection-game-kind');
const gameActions = document.querySelector('#projection-game-actions');
const gameNotice = document.querySelector('#projection-game-notice');
let gameRenderKey = '';
function updateGameView() {
  const view = legacyGame || managedGame;
  const interactive = Boolean(managedGame && !legacyGame);
  if (presentedGame?.game !== view?.game) displayBoard = null;
  presentedGame = view;
  root.toggleAttribute('data-game-input', interactive);
  root.querySelector('.projection-scene').hidden = Boolean(view);
  gameHost.hidden = !view;
  companionButton.hidden = !view;
  const key = JSON.stringify([view, interactive]);
  if (key !== gameRenderKey) {
    gameRenderKey = key;
    if (view) gameHost.innerHTML = renderGameProjection(view, { interactive });
    else gameHost.replaceChildren();
    gameActions.replaceChildren();
    if (interactive) {
      gamePicker.value = managedGame.game;
      const game = managedGame.snapshot.game;
      const actions = managedGame.game === 'monopoly'
        ? (game.phase === 'roll' ? [['roll','掷骰子']] : game.phase === 'decision'
          ? [['buy','购买'],['skip','跳过']] : ['event','turn-end'].includes(game.phase) ? [['continue','继续']] : [])
        : game.moves.length ? [['undo','悔棋']] : [];
      for (const [action, label] of [...actions, ['restart','重新开始']]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.gameAction = action;
        button.textContent = label;
        gameActions.append(button);
      }
    }
  }
  repaint();
}
const gameProjection = createGameProjectionController({ onUpdate(view) {
  legacyGame = view;
  output.send({ type:'game', view: legacyGame });
  updateGameView();
} });

let manualPending = false;
async function manualGame(action, input) {
  if (manualPending) return;
  manualPending = true;
  gameNotice.textContent = '正在更新棋局…';
  try {
    const result = await runGame(gameCommand(action, snapshot?.game, input));
    gameNotice.textContent = result.message || '';
  } finally { manualPending = false; }
}
document.querySelector('#projection-game-start').addEventListener('click', () => {
  if (root.hidden) document.querySelector('#projection-black').click();
  void manualGame('start', { game: gamePicker.value });
});
gameActions.addEventListener('click', event => {
  const action = event.target.closest('[data-game-action]')?.dataset.gameAction;
  if (action && !legacyGame) void manualGame(action);
});
gameHost.addEventListener('click', event => {
  if (!managedGame || legacyGame) return;
  const cell = event.target.closest('[data-projection-cell]');
  if (!cell) return;
  const index = Number(cell.dataset.projectionCell);
  const size = managedGame.game === 'chess' ? 15 : 3;
  void manualGame('place', { row: Math.floor(index / size) + 1, column: index % size + 1 });
});
companionButton.addEventListener('click', () => {
  if (gameProjection.isActive()) gameProjection.clear();
  if (managedGame) void manualGame('end');
});
window.addEventListener('message', event => {
  if (event.origin !== location.origin || event.data?.type !== GAME_AR_MESSAGE || !validGameSelection(event.data)) return;
  gameProjection.select(event.data);
});
document.documentElement.dataset.gameArReady = '1';
window.addEventListener('pagehide', event => {
  if (!event.persisted) { presentation.close(); gameProjection.clear(); }
});
const launchUrl=new URL(location.href);
const autoConnect=launchUrl.searchParams.get('ar')==='1';
const initialGame = { game: launchUrl.searchParams.get('game'), room: launchUrl.searchParams.get('room') };
if (validGameSelection(initialGame)) gameProjection.select(initialGame);
if(autoConnect){launchUrl.searchParams.delete('ar');history.replaceState(history.state,'',launchUrl.href);}
overlay.open(autoConnect);
document.querySelector('#projection-live').onclick=()=>liveUI.open();
discoverLocalAI();
void presentation.refresh();
}

if (outputOnly) mountOutput();
else void mountControls();

