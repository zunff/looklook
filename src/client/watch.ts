import { positionComposer } from './message-composer.js';
import { movableChat } from './movable-chat.js';
import type { VideoQuality } from './video-quality.js';
/** 观众端：接收画面 + 双向语音 + 双向摄像头 */

import { AudioLevel } from './audio-level.js';
import { Camera } from './camera.js';
import { Chat, Danmaku } from './chat.js';
import { isDocPipSupported, openDocPip } from './docpip.js';
import { makeDraggable, makeResizable } from './draggable.js';
import { Mic } from './mic.js';
import { PeerLink } from './rtc.js';
import { setReceiverBuffer } from './playback-buffer.js';
import { setIcon } from './player-icons.js';
import type { PeerStats } from './rtc.js';
import { Signaling } from './signaling.js';
import { must, setPill, toast, formatBitrate, canCaptureMic } from './ui.js';
import type { AnyMessage, Channel, IceServerConfig, PlaybackStateFields, SignalMessage } from '../shared/protocol.js';
import {
  MAX_VIEWERS_PER_ROOM,
  PLAYBACK_UNAVAILABLE_MESSAGE,
  isPlaybackState,
  parseRoomId,
} from '../shared/protocol.js';

const els = {
  composer: must("#message-composer"),
  composerClose: must<HTMLButtonElement>("#composer-close"),
  historyWrite: must<HTMLButtonElement>("#history-write"),
  qualityInfo: must('#quality-info'),
  statsToggle: must<HTMLButtonElement>('#stats-toggle'),
  statsClose: must<HTMLButtonElement>('#stats-close'),
  statsPanel: must('#stats-panel'),
  shell: must('#watch-shell'),
  stage: must("#watch-stage"),
  quickSend: must<HTMLButtonElement>("#quick-send"),
  sendDanmaku: must<HTMLInputElement>("#send-danmaku"),
  video: must<HTMLVideoElement>('#remote-video'),
  voice: must<HTMLAudioElement>('#remote-voice'),
  overlay: must('#overlay'),
  overlayTitle: must('#overlay-title'),
  overlayText: must('#overlay-text'),
  overlayHint: must('#overlay-hint'),
  enter: must<HTMLButtonElement>('#enter'),
  roomCode: must('#room-code'),
  floatBar: must('#float-bar'),
  statPill: must('#stat-pill'),
  voicePill: must('#voice-pill'),
  micBtn: must<HTMLButtonElement>('#mic-btn'),
  micLevel: must('#mic-level'),
  cameraBtn: must<HTMLButtonElement>('#camera-btn'),
  pipLocal: must<HTMLVideoElement>('#pip-local'),
  pipRemote: must<HTMLVideoElement>('#pip-remote'),
  pipLayer: must('#pip-layer'),
  chatPanel: must('#chat-panel'),
  chatToggle: must<HTMLButtonElement>('#chat-toggle'),
  chatClose: must<HTMLButtonElement>('#chat-close'),
  chatList: must('#chat-list'),
  chatForm: must<HTMLFormElement>('#chat-form'),
  chatInput: must<HTMLInputElement>('#chat-input'),
  chatEmpty: must('#chat-empty'),
  emojiToggle: must<HTMLButtonElement>('#emoji-toggle'),
  emojiPanel: must('#emoji-panel'),
  danmakuToggle: must<HTMLInputElement>('#danmaku-toggle'),
  danmakuLayer: must('#danmaku-layer'),
  pipFloat: must<HTMLButtonElement>('#pip-float'),
  pipRemoteClose: must<HTMLButtonElement>('#pip-remote-close'),
  pipToggle: must<HTMLButtonElement>('#pip-toggle'),
  pbPlay: must<HTMLButtonElement>('#pb-play'),
  pbBuffer: must<HTMLButtonElement>('#pb-buffer'),
  pbLive: must<HTMLButtonElement>('#pb-live'),
  pbDanmaku: must<HTMLInputElement>('#pb-danmaku'),
  pbStatus: must('#pb-status'),
  pbSourceStatus: must('#pb-source-status'),
  sourceBadge: must('#source-badge'),
  pbLandscape: must<HTMLButtonElement>('#pb-landscape'),
  pbFullscreen: must<HTMLButtonElement>('#pb-fullscreen'),
  pwForm: must<HTMLFormElement>('#pw-form'),
  pwInput: must<HTMLInputElement>('#pw-input'),
  pwRemember: must<HTMLInputElement>('#pw-remember'),
  pwError: must('#pw-error'),
  volumeBtn: must<HTMLButtonElement>('#volume-btn'),
  volumePanel: must('#volume-panel'),
  volumeSlider: must<HTMLInputElement>('#volume-slider'),
  volumeValue: must('#volume-value'),
};

const PASS_KEY = 'looklook.pass.';
const VOLUME_KEY = 'looklook.volume';
/** 服务端分配的观众 id，按房间分开存；重连时带回去可以复用自己上一次的座位 */
const VIEWER_ID_KEY = 'looklook.viewerId.';

const roomId = parseRoomId(location.pathname, location.search);
let requestedQuality: VideoQuality = 'auto';
let sourceWidth = 0, sourceHeight = 0, sentWidth = 0, sentHeight = 0, qualityLimitation = '';
function sendQualityPreference(): void { sendSignal({ type: 'quality-request', quality: 'auto' }); }
function renderQualityInfo(): void {
  const width = els.video.videoWidth, height = els.video.videoHeight;
  const target = requestedQuality === 'auto' ? '自动（源分辨率上限）' : requestedQuality;
  const parts = [`房主目标：${target}`, `房主采集：${sourceWidth && sourceHeight ? `${sourceWidth}×${sourceHeight}` : '等待数据'}`, `编码发送：${sentWidth && sentHeight ? `${sentWidth}×${sentHeight}` : '等待数据'}`, `实际接收：${width && height ? `${width}×${height}` : '等待画面'}`];
  const wanted = requestedQuality === '720p' ? 720 : requestedQuality === '1080p' ? 1080 : 0;
  if (wanted && sourceHeight && sourceHeight < wanted) parts.push('共享源低于目标：请房主放大源站视频，并确认源站清晰度；本选项不能补出源画面细节。');
  if (qualityLimitation === 'bandwidth') parts.push('发送端正在受网络带宽限制。');
  if (qualityLimitation === 'cpu') parts.push('发送端正在受编码性能限制。');
  if (wanted && height && height < wanted && sourceHeight >= wanted) parts.push('实际未达到目标；可能受网络、编码或浏览器自适应限制。');
  els.qualityInfo.textContent = parts.join('\n');
}

const state = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] as IceServerConfig[],
  signaling: null as Signaling | null,
  mediaLink: null as PeerLink | null,
  voiceLink: null as PeerLink | null,
  cameraLink: null as PeerLink | null,
  mic: new Mic(),
  camera: new Camera(),
  remoteVoiceLevel: null as AudioLevel | null,
  token: null as string | null,
  started: false,
  hostOnline: false,
  levelLoop: 0,
  /** 房主广播的源视频权威状态 —— 不在收到确认前改按钮 */
  playback: {
    available: false,
    paused: null,
    reason: 'pending',
    message: '等待房主的源控制状态',
    at: Date.now(),
  } as PlaybackStateFields,
  playbackPending: false,
  playbackPendingTimer: 0,
};

// ---------------------------------------------------------------- 遮罩

interface OverlayOptions {
  hint?: string;
  button?: { label: string; action: string } | null;
  showCode?: boolean;
}

function showOverlay(title: string, text: string, options: OverlayOptions = {}): void {
  const { hint = '', button = null, showCode = true } = options;

  els.overlayTitle.textContent = title;
  if (showCode) {
    els.overlayText.textContent = text + ' ';
    const code = document.createElement('span');
    code.className = 'mono';
    code.textContent = roomId ?? '—';
    els.overlayText.appendChild(code);
  } else {
    els.overlayText.textContent = text;
  }

  els.overlayHint.textContent = hint;
  els.overlayHint.style.display = hint ? '' : 'none';

  if (button) {
    els.enter.textContent = button.label;
    els.enter.dataset.action = button.action;
    els.enter.disabled = false;
    els.enter.classList.remove('hidden');
  } else {
    els.enter.classList.add('hidden');
  }

  els.overlay.classList.remove('hidden');
}

function hideOverlay(): void {
  els.overlay.classList.add('hidden');
}

// ---------------------------------------------------------------- 聊天

let chat: Chat | null = null;
let danmaku: Danmaku | null = null;

function setupChat(): void {
  if (chat || !roomId) return;

  danmaku = new Danmaku(els.danmakuLayer);
  danmaku.setEnabled(els.danmakuToggle.checked);
  els.danmakuToggle.addEventListener('change', () => danmaku?.setEnabled(els.danmakuToggle.checked));

  chat = new Chat({
    roomId,
    listEl: els.chatList,
    formEl: els.chatForm,
    inputEl: els.chatInput,
    emojiBtn: els.emojiToggle,
    emojiPanel: els.emojiPanel,
    danmakuCheckbox: els.sendDanmaku,
    emptyEl: els.chatEmpty,
    canSend: () => {
      if (state.signaling?.isOpen && state.hostOnline) return true;
      toast('对方不在线，消息未发送，已保留输入');
      return false;
    },
    onSubmitted: () => {
      els.composer.classList.add('hidden');
      els.emojiPanel.classList.add('hidden');
      document.body.classList.remove('composing');
      els.chatInput.blur();
      updateViewport();
    },
    onSend: (text, useDanmaku) => {
      sendSignal({ type: 'chat', text, at: Date.now(), danmaku: useDanmaku });
      if (useDanmaku) danmaku?.spawn(text);
    },
  });
}

// ---------------------------------------------------------------- 通道

function sendSignal(msg: SignalMessage): void {
  state.signaling?.send(msg);
}

function newLink(channel: Channel): PeerLink {
  const isCamera = channel === 'camera';
  return new PeerLink({
    channel,
    iceServers: state.iceServers,
    // 观众是 polite 的一侧：发生协商冲突时让房主
    polite: true,
    // 摄像头是画中画小窗，别让它抢走屏幕共享的码率
    videoBitrate: isCamera ? 1_200_000 : 8_000_000,
    videoFramerate: isCamera ? 24 : 30,
    send: sendSignal,
    onTrack: (stream) => {
      if (channel === 'media') {
        void attachMedia(stream);
      } else if (channel === 'camera') {
        attachRemoteCamera(stream);
      } else {
        els.voice.srcObject = stream;
        void els.voice.play().catch(() => {
          /* 未获得手势授权时会被拦，等用户点一下 */
        });
        state.remoteVoiceLevel?.dispose();
        state.remoteVoiceLevel = new AudioLevel(stream);
      }
    },
    onState: (s) => {
      if (channel === 'media') {
        if (s === 'connecting') setStat('连接中', 'warn');
        else if (s === 'connected') setStat('已连接', 'ok');
        else if (s === 'disconnected') setStat('连接不稳定', 'warn');
        else if (s === 'failed') {
          setStat('连接失败', 'bad');
          sendSignal({ type: 'renegotiate', channel: 'media' });
        }
      } else if (channel === 'voice') {
        if (s === 'connected') setPill(els.voicePill, '语音已连接', 'ok');
        else if (s === 'failed') setPill(els.voicePill, '语音连接失败', 'bad');
      }
    },
    onStats: (stats) => {
      if (channel === 'media') renderStats(stats);
    },
  });
}

function ensureLink(channel: Channel): PeerLink {
  if (channel === 'voice') {
    if (!state.voiceLink) state.voiceLink = newLink('voice');
    return state.voiceLink;
  }
  if (channel === 'camera') {
    if (!state.cameraLink) state.cameraLink = newLink('camera');
    return state.cameraLink;
  }
  if (!state.mediaLink) {
    state.mediaLink = newLink('media');
    state.mediaLink.startStats();
  }
  return state.mediaLink;
}

/** 房主离线时不要建链路 —— 早于对方在线发的 offer 会被服务端丢掉，之后不会补发 */
function resyncOutbound(): void {
  if (!state.hostOnline) return;

  const micTrack = state.mic.audioTrack;
  if (micTrack) ensureLink('voice').sendTrack(micTrack, new MediaStream([micTrack]));

  const cameraTrack = state.camera.videoTrack;
  if (cameraTrack) ensureLink('camera').sendTrack(cameraTrack, new MediaStream([cameraTrack]));
}

const slotOf = (el: Element): HTMLElement | null => el.closest('.pip-slot');

function syncPipLayer(): void {
  const anyVisible = [els.pipRemote, els.pipLocal].some(
    (v) => !slotOf(v)?.classList.contains('hidden'),
  );
  els.pipLayer.classList.toggle('hidden', !anyVisible);
}

function closeLink(channel: Channel): void {
  if (channel === 'voice') {
    state.voiceLink?.close();
    state.voiceLink = null;
  } else if (channel === 'camera') {
    state.cameraLink?.close();
    state.cameraLink = null;
    els.pipRemote.srcObject = null;
    slotOf(els.pipRemote)?.classList.add('hidden');
    syncPipLayer();
  } else {
    state.mediaLink?.close();
    state.mediaLink = null;
  }
}

let playbackBufferMs = 0;
let receiverBufferTouched = false;

/** 同时设置共享视频和原声，不改实时通话/摄像头。返回是否全部支持。 */
function applyPlaybackBuffer(): boolean {
  const receivers = state.mediaLink?.pc.getReceivers().filter(
    (receiver) => receiver.track.readyState === 'live',
  ) ?? [];
  if (!playbackBufferMs && !receiverBufferTouched) {
    els.pbBuffer.textContent = '实时';
    els.pbBuffer.setAttribute('aria-pressed', 'false');
    els.pbBuffer.title = '浏览器默认实时播放；点击尝试1秒稳定缓冲';
    return true;
  }
  const supported = receivers.map((receiver) => setReceiverBuffer(receiver, playbackBufferMs));
  if (supported.some(Boolean)) receiverBufferTouched = true;
  const allSupported = supported.length > 0 && supported.every(Boolean);
  if (!allSupported && playbackBufferMs) {
    for (const receiver of receivers) setReceiverBuffer(receiver, 0);
    playbackBufferMs = 0;
  }
  els.pbBuffer.textContent = playbackBufferMs ? '稳定' : '实时';
  els.pbBuffer.setAttribute('aria-pressed', String(allSupported && playbackBufferMs > 0));
  els.pbBuffer.title = allSupported
    ? (playbackBufferMs ? '平稳模式：缓冲目标约 1 秒，点击切换实时' : '实时模式：点击启用约 1 秒缓冲目标')
    : '当前浏览器尚未支持全部媒体的缓冲设置，使用浏览器自动缓冲';
  return allSupported;
}

async function catchUpToLive(): Promise<void> {
  if (!state.mediaLink || !(els.video.srcObject instanceof MediaStream)) {
    toast('收到房主画面后才能同步');
    return;
  }
  playbackBufferMs = 0;
  const supported = applyPlaybackBuffer();
  // MediaStream 不可 seek；重新挂载播放源以尝试释放播放器积累的延迟。
  const stream = els.video.srcObject;
  els.video.srcObject = null;
  els.video.srcObject = stream;
  try {
    await els.video.play();
    toast(supported ? '已切换实时模式，正在追赶最新画面' : '已重新播放；浏览器不支持主动降低接收缓冲');
  } catch {
    showOverlay('点击开始播放', '同步后需要点击恢复播放', {
      showCode: false,
      button: { label: '播放', action: 'play' },
    });
  }
}

async function attachMedia(stream: MediaStream): Promise<void> {
  applyPlaybackBuffer();
  els.video.srcObject = stream;
  els.floatBar.classList.remove('hidden');
  try {
    await els.video.play();
    hideOverlay();
  } catch {
    showOverlay('点击开始播放', '浏览器阻止了自动播放', {
      showCode: false,
      button: { label: '播放', action: 'play' },
    });
  }
}

// ---------------------------------------------------------------- 源视频暂停/继续

let sourceBadgeTimer = 0;

function showSourceBadge(text: string, kind: '' | 'paused' | 'unavailable'): void {
  window.clearTimeout(sourceBadgeTimer);
  if (!text) {
    els.sourceBadge.classList.add('hidden');
    return;
  }
  els.sourceBadge.textContent = text;
  els.sourceBadge.className = `source-badge${kind ? ' ' + kind : ''}`;
  els.sourceBadge.classList.remove('hidden');
  // 暂停是持续状态，一直显示；「不可用」只是提醒，过一会收掉
  if (kind === 'unavailable') {
    sourceBadgeTimer = window.setTimeout(() => els.sourceBadge.classList.add('hidden'), 6000);
  }
}

/**
 * 按钮跟着房主广播的**权威状态**走。
 * 请求发出后先显示「处理中」，收到确认（或超时）才改图标 —— 不提前显示已暂停。
 */
function renderPlaybackControl(): void {
  const playback = state.playback;

  if (state.playbackPending) {
    els.pbPlay.classList.remove('is-unavailable');
    els.pbPlay.classList.add('is-pending');
    els.pbPlay.setAttribute('aria-pressed', 'false');
    setIcon(els.pbPlay, 'pause', '正在请求房主暂停 / 继续源视频');
    els.pbSourceStatus.textContent = '源控制：正在等待房主确认…';
    return;
  }

  els.pbPlay.classList.remove('is-pending');
  els.pbPlay.classList.toggle('is-unavailable', !playback.available);

  if (!playback.available) {
    els.pbPlay.setAttribute('aria-pressed', 'false');
    setIcon(els.pbPlay, 'pause', PLAYBACK_UNAVAILABLE_MESSAGE);
    const waiting = playback.reason === 'pending';
    els.pbSourceStatus.textContent = waiting
      ? '源控制：等待房主'
      : `源控制：${playback.message ?? PLAYBACK_UNAVAILABLE_MESSAGE}`;
    if (waiting) showSourceBadge('', '');
    else {
      showSourceBadge(
        playback.reason === 'unsupported' ? '源控制不支持这个播放器' : '源控制不可用',
        'unavailable',
      );
    }
    return;
  }

  const paused = playback.paused === true;
  els.pbPlay.setAttribute('aria-pressed', String(paused));
  setIcon(els.pbPlay, paused ? 'play' : 'pause', paused ? '继续源视频（房主源站）' : '暂停源视频（房主源站）');
  els.pbSourceStatus.textContent = paused ? '源控制：源视频已暂停' : '源控制：源视频播放中';
  showSourceBadge(paused ? '源视频已暂停' : '', paused ? 'paused' : '');
}

function markPlaybackUnavailable(message: string): void {
  state.playbackPending = false;
  window.clearTimeout(state.playbackPendingTimer);
  state.playback = {
    available: false,
    paused: null,
    reason: 'unavailable',
    message,
    at: Date.now(),
  };
  renderPlaybackControl();
}

/**
 * 观众点暂停：只发一条请求给房主，由房主扩展去暂停源站视频。
 * 不可用时明确提示，**绝不**暂停本地 MediaStream 来假装成功 ——
 * 那样画面只是卡住，源站还在播，两边就不同步了。
 */
function requestSourcePlayback(): void {
  if (state.playbackPending) return;

  if (!state.playback.available) {
    // 本地视频保持播放；只给状态提示
    toast(state.playback.message ?? PLAYBACK_UNAVAILABLE_MESSAGE, 6000);
    els.pbSourceStatus.textContent = `源控制：${state.playback.message ?? PLAYBACK_UNAVAILABLE_MESSAGE}`;
    showSourceBadge('源控制不可用', 'unavailable');
    return;
  }

  const paused = state.playback.paused;
  const action = paused === true ? 'play' : paused === false ? 'pause' : 'toggle';
  sendSignal({ type: 'playback-command', action });

  state.playbackPending = true;
  window.clearTimeout(state.playbackPendingTimer);
  state.playbackPendingTimer = window.setTimeout(() => {
    state.playbackPending = false;
    renderPlaybackControl();
    toast('房主端没有确认源视频状态，请稍后再试', 5000);
  }, 6000);
  renderPlaybackControl();
}

// ---------------------------------------------------------------- 麦克风

async function toggleMic(): Promise<void> {
  if (!canCaptureMic()) {
    toast('当前浏览器不支持麦克风采集（需要 https）');
    return;
  }

  if (state.mic.isOpen) {
    state.mic.setMuted(!state.mic.muted);
    sendSignal({ type: 'voice-state', on: !state.mic.muted });
    renderMicButton();
    return;
  }

  els.micBtn.disabled = true;
  try {
    await state.mic.open();
    resyncOutbound();

    sendSignal({ type: 'voice-state', on: true });
    renderMicButton();
    startLevelLoop();
    toast('已开麦 —— 建议戴耳机，否则对方会听到回声');
  } catch (err) {
    toast(`麦克风打开失败：${(err as Error).message}`);
  } finally {
    els.micBtn.disabled = false;
  }
}

function renderMicButton(): void {
  const open = state.mic.isOpen;
  const muted = state.mic.muted;
  if (!open) {
    setIcon(els.micBtn, 'micOff', '开启麦克风');
    els.micBtn.classList.remove('on');
  } else if (muted) {
    setIcon(els.micBtn, 'micOff', '麦克风已静音，点击取消静音');
    els.micBtn.classList.add('on');
  } else {
    setIcon(els.micBtn, 'mic', '麦克风已开启，点击静音');
    els.micBtn.classList.add('on');
  }
}

// ---------------------------------------------------------------- 摄像头

async function toggleCamera(): Promise<void> {
  if (typeof navigator.mediaDevices?.getUserMedia !== 'function') {
    toast('当前浏览器不支持摄像头采集（需要 https）');
    return;
  }

  if (state.camera.isOpen) {
    const next = !state.camera.enabled;
    state.camera.setEnabled(next);
    sendSignal({ type: 'camera-state', on: next });
    renderCameraButton();
    return;
  }

  els.cameraBtn.disabled = true;
  try {
    const track = await state.camera.open();
    els.pipLocal.srcObject = new MediaStream([track]);
    slotOf(els.pipLocal)?.classList.remove('hidden');
    syncPipLayer();
    void els.pipLocal.play().catch(() => {});

    resyncOutbound();

    sendSignal({ type: 'camera-state', on: true });
    renderCameraButton();
  } catch (err) {
    toast(`摄像头打开失败：${(err as Error).message}`);
  } finally {
    els.cameraBtn.disabled = false;
  }
}

function renderCameraButton(): void {
  if (!state.camera.isOpen) {
    setIcon(els.cameraBtn, 'cameraOff', '开启摄像头');
    els.cameraBtn.classList.remove('on');
    slotOf(els.pipLocal)?.classList.add('hidden');
    syncPipLayer();
    return;
  }
  slotOf(els.pipLocal)?.classList.toggle('is-off', !state.camera.enabled);
  setIcon(els.cameraBtn, state.camera.enabled ? 'camera' : 'cameraOff', state.camera.enabled ? '关闭摄像头' : '开启摄像头');
  els.cameraBtn.classList.toggle('on', state.camera.enabled);
}

function attachRemoteCamera(stream: MediaStream): void {
  els.pipRemote.srcObject = stream;
  slotOf(els.pipRemote)?.classList.remove('hidden');
  els.pipToggle.classList.add('hidden');
  syncPipLayer();
  void els.pipRemote.play().catch(() => {});
}

// ---------------------------------------------------------------- 画中画控制

function hideRemotePip(): void {
  slotOf(els.pipRemote)?.classList.add('hidden');
  syncPipLayer();
  // 藏起来之后要在浮动栏留个入口，否则就再也叫不回来了
  els.pipToggle.classList.toggle('hidden', !els.pipRemote.srcObject);
}

function showRemotePip(): void {
  if (!els.pipRemote.srcObject) return;
  slotOf(els.pipRemote)?.classList.remove('hidden');
  syncPipLayer();
  els.pipToggle.classList.add('hidden');
}

let docPipClose: (() => void) | null = null;

async function popOutRemote(): Promise<void> {
  if (docPipClose) {
    docPipClose();
    return;
  }
  const opened = await openDocPip(els.pipRemote, { title: '对方摄像头' });
  if (!opened) {
    toast('这个浏览器不支持独立窗口，请用桌面版 Chrome');
    return;
  }
  docPipClose = () => {
    opened.close();
    docPipClose = null;
  };
}

function startLevelLoop(): void {
  if (state.levelLoop) return;
  const tick = (): void => {
    state.levelLoop = requestAnimationFrame(tick);
    const level = state.mic.isOpen && !state.mic.muted ? state.mic.sampleLevel() : 0;
    els.micLevel.style.setProperty('--level', level.toFixed(3));
  };
  state.levelLoop = requestAnimationFrame(tick);
}

// ---------------------------------------------------------------- 统计

function setStat(text: string, kind: '' | 'ok' | 'warn' | 'bad' = ''): void {
  setPill(els.statPill, text, kind);
  els.pbStatus.textContent = text;
}

function renderStats(stats: PeerStats): void {
  const parts = [playbackBufferMs ? '稳定' : '实时'];
  if (stats.width && stats.height) parts.push(`${stats.width}×${stats.height}`);
  if (stats.fps !== undefined) parts.push(`${Math.round(stats.fps)}fps`);
  let kind: '' | 'ok' | 'warn' = 'ok';
  if (stats.inBitrateBps !== undefined) parts.push(formatBitrate(stats.inBitrateBps));
  if (stats.lossPct !== undefined && stats.lossPct > 1) {
    parts.push(`丢包 ${stats.lossPct.toFixed(1)}%`);
    kind = 'warn';
  }
  setStat(parts.join(' · '), kind);
  renderQualityInfo();
  if (stats.width && stats.height) {
    document.title = `${stats.width}×${stats.height} · looklook`;
  }
}

// ---------------------------------------------------------------- 信令

function connect(): void {
  if (!roomId) return;

  state.signaling = new Signaling({
    roomId,
    role: 'viewer',
    token: state.token ?? undefined,
    // 断线重连时带上原来那个 viewerId，服务端会把它当成同一个人而不是新观众
    viewerId: sessionStorage.getItem(VIEWER_ID_KEY + roomId) ?? undefined,
    onStatus: (text, kind) => setStat(text, kind),
    onMessage: handleMessage,
    onClose: (code) => {
      if (code === 4004) {
        showOverlay('房间不存在或已过期', '请向房主要一个新链接', { showCode: false });
      } else if (code === 4002) {
        showOverlay('这个观众位已在另一个页面打开', '你在另一个标签页里打开了同一个房间，这里已断开。', {
          showCode: false,
          hint: '关掉那个页面后刷新本页即可重新接上。',
        });
      } else if (code === 4006) {
        // 被房主踢了：信令层已经不会再自动重连，这里只负责把画面收干净
        state.hostOnline = false;
        closeLink('media');
        closeLink('voice');
        closeLink('camera');
        showOverlay('你已被移出房间', '房主把你移出了这个房间，页面不会自动重连。', {
          showCode: false,
          hint: '如果需要继续观看，请让房主重新邀请你。',
        });
      } else if (code === 4007) {
        state.hostOnline = false;
        showOverlay('房间人数已满', `这个房间最多同时有 ${MAX_VIEWERS_PER_ROOM} 位观众。`, {
          showCode: false,
          hint: '等有人离开后刷新页面再试。',
        });
      }
    },
  });
  state.signaling.connect();
}

function handleMessage(msg: AnyMessage): void {
  switch (msg.type) {
    case 'hello':
      // 记下服务端分配的座位号，断线重连时带回去
      if (msg.role === 'viewer' && roomId) {
        sessionStorage.setItem(VIEWER_ID_KEY + roomId, msg.viewerId);
        // 同步给 Signaling，页面内的自动重连不会退回「新观众」身份
        state.signaling?.setViewerId(msg.viewerId);
      }
      sendQualityPreference();
      state.hostOnline = msg.peerOnline;
      if (state.hostOnline) {
        setStat('等待画面', 'warn');
        hideOverlay();
        resyncOutbound();
      } else {
        markPlaybackUnavailable('房主还没开播，源控制暂不可用');
        showOverlay('房主还没开播', '房间存在，等房主开始共享后画面会自动出现', {
          showCode: false,
          hint: '这个页面会保持连接，不用刷新。',
        });
      }
      break;

    case 'quality-state':
      requestedQuality = msg.quality;
      sourceWidth = msg.sourceWidth; sourceHeight = msg.sourceHeight;
      sentWidth = msg.sentWidth ?? sentWidth; sentHeight = msg.sentHeight ?? sentHeight; qualityLimitation = msg.limitation ?? '';
      renderQualityInfo();
      break;

    case 'playback-state':
      // 只认房主广播的权威状态；字段不合法就当作没收到
      if (!isPlaybackState(msg)) break;
      state.playback = {
        available: msg.available,
        paused: msg.paused,
        reason: msg.reason,
        ...(msg.message ? { message: msg.message } : {}),
        at: msg.at,
      };
      if (state.playbackPending) {
        state.playbackPending = false;
        window.clearTimeout(state.playbackPendingTimer);
      }
      renderPlaybackControl();
      break;

    case 'host-online':
      sendQualityPreference();
      state.hostOnline = true;
      hideOverlay();
      resyncOutbound();
      break;

    case 'host-offline':
      state.hostOnline = false;
      closeLink('media');
      closeLink('voice');
      closeLink('camera');
      setStat('房主离线', 'bad');
      markPlaybackUnavailable('房主离线，源控制暂不可用');
      showOverlay('房主已离开', '房间还在，等房主重新开播就会自动恢复', {
        showCode: false,
        hint: '页面会保持连接，不需要刷新。',
      });
      break;

    case 'viewer-kicked':
      state.hostOnline = false;
      closeLink('media');
      closeLink('voice');
      closeLink('camera');
      setStat('已被移出房间', 'bad');
      markPlaybackUnavailable('已离开房间，源控制不可用');
      // 主动关掉，确保没有任何自动重连；服务端随后也会用 4006 关闭连接
      state.signaling?.close();
      showOverlay('你已被移出房间', '房主把你移出了这个房间，页面不会自动重连。', {
        showCode: false,
        hint: '如果需要继续观看，请让房主重新邀请你。',
      });
      break;

    case 'offer':
      void ensureLink(msg.channel).handleMessage(msg);
      break;

    case 'answer':
    case 'ice':
    case 'renegotiate': {
      const link = msg.channel === 'voice'
        ? state.voiceLink
        : msg.channel === 'camera'
          ? state.cameraLink
          : state.mediaLink;
      void link?.handleMessage(msg);
      break;
    }

    case 'voice-state':
      setPill(els.voicePill, msg.on ? '对方正在说话' : '对方已静音', msg.on ? 'ok' : '');
      break;

    case 'camera-state':
      slotOf(els.pipRemote)?.classList.toggle('is-off', !msg.on);
      break;

    case 'chat':
      chat?.receive(msg.text, msg.at);
      if (msg.danmaku) danmaku?.spawn(String(msg.text ?? ''));
      break;

    case 'bye':
      if (!msg.channel || msg.channel === 'media') {
        closeLink('media');
        setStat('房主已停止共享', '');
        markPlaybackUnavailable('房主已停止共享，源控制暂不可用');
        showOverlay('房主已停止共享', '房间还在，等房主重新开始共享，画面会自动恢复', {
          showCode: false,
          hint: '页面会保持连接，不需要刷新。',
        });
      }
      break;

    default:
      break;
  }
}

// ---------------------------------------------------------------- 全屏

let landscapeRequested = false;
function updateViewport(): void {
  const v = window.visualViewport;
  const composing = document.body.classList.contains('composing');
  // 编辑时保留舞台几何；键盘只影响舞台之外的固定聊天层。
  if (!composing) {
    document.body.classList.toggle('forced-landscape', landscapeRequested && window.innerHeight > window.innerWidth);
    els.stage.style.setProperty('--view-width', `${v?.width ?? window.innerWidth}px`);
    els.stage.style.setProperty('--view-height', `${v?.height ?? window.innerHeight}px`);
    els.stage.style.setProperty('--view-top', `${v?.offsetTop ?? 0}px`);
    window.dispatchEvent(new Event('stagechange'));
  }
  positionComposer(els.composer);
  els.pbLandscape.setAttribute('aria-pressed', String(landscapeRequested));
}
async function toggleFullscreen(): Promise<void> {
  if (document.fullscreenElement) { await document.exitFullscreen(); return; }
  if (document.body.classList.contains('immersive')) { document.body.classList.remove('immersive'); return; }
  document.body.classList.add('immersive');
  try { if (els.shell.requestFullscreen) await els.shell.requestFullscreen(); else toast('网页沉浸模式：Safari 地址栏由系统控制'); }
  catch { toast('使用网页沉浸模式，保留弹幕和互动'); }
}
async function enterLandscape(): Promise<void> {
  landscapeRequested = !landscapeRequested; updateViewport();
  if (!landscapeRequested) { screen.orientation?.unlock?.(); return; }
  try {
    if (els.shell.requestFullscreen && !document.fullscreenElement) await els.shell.requestFullscreen();
    const orientation = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
    await orientation?.lock?.('landscape');
  } catch { /* iOS 使用网页横向舞台 */ }
  updateViewport();
}

// ---------------------------------------------------------------- 启动

async function loadIceServers(): Promise<void> {
  try {
    const res = await fetch('/api/ice');
    const data = (await res.json()) as { iceServers?: IceServerConfig[] };
    if (Array.isArray(data.iceServers) && data.iceServers.length > 0) state.iceServers = data.iceServers;
  } catch {
    /* 用默认 STUN */
  }
}

function startConnection(): void {
  state.started = true;
  showOverlay('正在连接', '等待房主的画面', { showCode: false });
  connect();
}

// ---------------------------------------------------------------- 房间密码

async function unlockWith(password: string): Promise<string | null> {
  try {
    const res = await fetch(`/api/room/${roomId}/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { token?: string };
    return data.token ?? null;
  } catch {
    return null;
  }
}

/** 返回 true 表示密码流程已经接管了页面，不要继续走默认的「点击进入」 */
async function checkRoomPassword(): Promise<boolean> {
  if (!roomId) return false;

  let info: { needsPassword?: boolean; name?: string } | null = null;
  try {
    const res = await fetch(`/api/room/${roomId}`);
    if (res.status === 404) {
      showOverlay('房间不存在或已过期', '请向房主要一个新链接', { showCode: false });
      return true;
    }
    info = (await res.json()) as { needsPassword?: boolean; name?: string };
  } catch {
    return false; // 网络抖动就按无密码走，连上了再说
  }

  if (!info?.needsPassword) return false;

  // 记住过密码就直接进，不再打扰
  const saved = localStorage.getItem(PASS_KEY + roomId);
  if (saved) {
    const token = await unlockWith(saved);
    if (token) {
      state.token = token;
      startConnection();
      return true;
    }
    localStorage.removeItem(PASS_KEY + roomId);
  }

  els.enter.classList.add('hidden');
  els.pwForm.classList.remove('hidden');
  els.overlayTitle.textContent = info?.name ? `进入「${info.name}」` : '这是一个加密房间';
  els.overlayText.textContent = '输入密码才能进入';
  els.overlayHint.style.display = 'none';
  els.overlay.classList.remove('hidden');
  els.pwInput.focus();
  return true;
}

async function submitPassword(): Promise<void> {
  const password = els.pwInput.value;
  if (!password) return;

  els.pwError.classList.add('hidden');
  const token = await unlockWith(password);

  if (!token) {
    els.pwError.textContent = '密码不对，再试一次';
    els.pwError.classList.remove('hidden');
    els.pwInput.select();
    return;
  }

  if (els.pwRemember.checked) localStorage.setItem(PASS_KEY + roomId, password);
  state.token = token;
  els.pwForm.classList.add('hidden');
  startConnection();
}

// ---------------------------------------------------------------- 音量

function applyVolume(value: number): void {
  const clamped = Math.min(1, Math.max(0, value));
  els.voice.volume = clamped;
  els.video.volume = clamped;
  els.volumeSlider.value = String(clamped);
  els.volumeValue.textContent = `${Math.round(clamped * 100)}%`;
  localStorage.setItem(VOLUME_KEY, String(clamped));
}

async function init(): Promise<void> {
  els.statsToggle.addEventListener('click', () => els.statsPanel.classList.toggle('hidden'));
  els.statsClose.addEventListener('click', () => els.statsPanel.classList.add('hidden'));
  setIcon(els.statsToggle, 'info', '清晰度与连接详情');
  setIcon(els.statsClose, 'close', '关闭连接详情');
  renderQualityInfo();
  els.roomCode.textContent = roomId ?? '—';
  setIcon(els.pbPlay, 'pause', '暂停源视频（房主源站）');
  renderPlaybackControl();
  setIcon(els.pbLive, 'live', '追上最新画面');
  setIcon(els.pbLandscape, 'landscape', '切换横屏');
  setIcon(els.pbFullscreen, 'fullscreen', '切换全屏');
  setIcon(els.volumeBtn, 'volume', '调节音量');
  setIcon(els.chatToggle, 'chat', '打开聊天');
  setIcon(els.chatClose, 'close', '收起聊天');
  setIcon(els.emojiToggle, 'smile', '选择表情');
  setIcon(els.pipToggle, 'eye', '显示对方摄像头');
  setIcon(els.pipFloat, 'pip', '弹出摄像头浮窗');
  setIcon(els.pipRemoteClose, 'close', '隐藏摄像头');
  setIcon(must('#resume-voice'), 'volume', '恢复对方语音');
  renderCameraButton();
  renderMicButton();
  setupChat();
  movableChat(els.chatPanel, must<HTMLButtonElement>("#chat-compact"));
  await loadIceServers();

  if (!roomId) {
    showOverlay('房间码无效', '链接看起来不完整，请向房主要完整链接', { showCode: false });
    return;
  }

  els.enter.addEventListener('click', () => {
    if (els.enter.dataset.action === 'play') {
      void els.video.play().then(hideOverlay).catch(() => {});
      return;
    }
    if (state.started) return;
    els.enter.disabled = true;
    startConnection();
  });

  // 加密房间：密码表单走的是另一条进入路径。
  // 这个监听必须在 checkRoomPassword() 之前绑好 ——
  // 密码房间会让 checkRoomPassword 返回 true 直接结束 init，
  // 绑在它后面的话表单就是死的（点了没反应）。
  els.pwForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitPassword();
  });


  els.volumeBtn.addEventListener('click', () => {
    els.volumePanel.classList.toggle('hidden');
  });
  els.volumeSlider.addEventListener('input', () => {
    applyVolume(Number(els.volumeSlider.value));
  });
  applyVolume(Number(localStorage.getItem(VOLUME_KEY) ?? '1'));

  const closeComposer = (): void => {
    els.composer.classList.add('hidden');
    els.emojiPanel.classList.add('hidden');
    document.body.classList.remove('composing');
    els.chatInput.blur();
    updateViewport();
  };
  const closePanels = (): void => {
    closeComposer();
    for (const panel of [els.chatPanel, els.statsPanel, els.volumePanel]) panel.classList.add('hidden');
  };
  const openComposer = (): void => {
    document.body.classList.remove('bars-hidden');
    for (const panel of [els.chatPanel, els.statsPanel, els.volumePanel]) panel.classList.add('hidden');
    document.body.classList.add('composing');
    els.composer.classList.remove('hidden');
    positionComposer(els.composer);
    chat?.focusInput();
    requestAnimationFrame(() => positionComposer(els.composer));
  };
  els.composerClose.addEventListener('click', closeComposer);
  els.historyWrite.addEventListener('click', openComposer);
  els.chatToggle.addEventListener('click', () => {
    const open = els.chatPanel.classList.contains('hidden');
    closePanels();
    if (open) els.chatPanel.classList.remove('hidden');
  });
  els.chatClose.addEventListener('click', () => els.chatPanel.classList.add('hidden'));
  els.quickSend.addEventListener('click', openComposer);
  const hideControls = (): void => {
    closePanels();
    document.body.classList.add('bars-hidden');
  };
  document.addEventListener('keydown', event => { if (event.key === 'Escape') closePanels(); });
  new ResizeObserver(() => positionComposer(els.composer)).observe(els.composer);

  els.micBtn.addEventListener('click', () => void toggleMic());
  els.cameraBtn.addEventListener('click', () => void toggleCamera());

  // 对方摄像头的悬浮窗：可拖动、可缩放、可隐藏、可弹到系统浮窗
  const remoteSlot = slotOf(els.pipRemote);
  if (remoteSlot) {
    makeDraggable(remoteSlot);
    makeResizable(remoteSlot, { storageKey: 'looklook.pipSize.remote' });
  }
  const localSlot = slotOf(els.pipLocal);
  if (localSlot) makeResizable(localSlot, { storageKey: 'looklook.pipSize.local' });
  els.pipRemoteClose.addEventListener('click', hideRemotePip);
  els.pipToggle.addEventListener('click', showRemotePip);
  els.pipFloat.addEventListener('click', () => void popOutRemote());
  if (!isDocPipSupported()) els.pipFloat.classList.add('hidden');

  document.addEventListener('fullscreenchange', () => {
    // 全屏时只保留对方的摄像头，自己的小窗收掉（CSS 里控制）
    document.body.classList.toggle('is-fullscreen', !!document.fullscreenElement);
  });
  // ---- 自制控制条 ----
  els.pbLive.addEventListener('click', () => void catchUpToLive());
  els.pbBuffer.addEventListener('click', () => {
    playbackBufferMs = playbackBufferMs > 0 ? 0 : 1000;
    const supported = applyPlaybackBuffer();
    toast(supported
      ? (playbackBufferMs ? '平稳模式：缓冲目标约 1 秒，实际延迟由浏览器决定' : '已切换实时模式，可点 ⟳ 追赶最新画面')
      : '当前浏览器不支持全部媒体的缓冲设置，保持自动缓冲');
  });
  els.pbPlay.addEventListener('click', () => requestSourcePlayback());
  // 不再用原生 video 的 play/pause 事件改按钮：按钮控制的是房主源站，
  // 不是本地这路 MediaStream。本地自动播放失败时另有遮罩处理。

  // 两个弹幕开关互相同步
  const syncDanmaku = (on: boolean): void => {
    els.danmakuToggle.checked = on;
    els.pbDanmaku.checked = on;
    danmaku?.setEnabled(on);
  };
  els.pbDanmaku.addEventListener('change', () => syncDanmaku(els.pbDanmaku.checked));
  els.danmakuToggle.addEventListener('change', () => syncDanmaku(els.danmakuToggle.checked));

  els.pbLandscape.addEventListener('click', () => void enterLandscape());
  els.pbFullscreen.addEventListener('click', () => void toggleFullscreen());

  // 点画面隐藏/显示所有浮层 —— 手机上地方小，得能一键让路
  els.video.addEventListener('click', () => {
    if (document.body.classList.contains('bars-hidden')) document.body.classList.remove('bars-hidden');
    else hideControls();
  });
  els.video.addEventListener('dblclick', () => void toggleFullscreen());
  els.video.addEventListener('playing', hideOverlay);

  window.addEventListener('beforeunload', () => {
    sendSignal({ type: 'bye', channel: 'media' });
    state.mic.close();
    state.signaling?.close();
  });

  // 排查用的只读快照
  window.looklookDebug = () => ({
    roomId,
    hostOnline: state.hostOnline,
    media: state.mediaLink?.pc.connectionState ?? null,
    mediaAudio: els.video.srcObject instanceof MediaStream ? els.video.srcObject.getAudioTracks().length : 0,
    voice: state.voiceLink?.pc.connectionState ?? null,
    voiceRecvAudio:
      state.voiceLink?.pc.getReceivers().filter((r) => r.track?.kind === 'audio' && r.track.readyState === 'live')
        .length ?? 0,
    video: {
      width: els.video.videoWidth,
      height: els.video.videoHeight,
      paused: els.video.paused,
      currentTime: els.video.currentTime,
    },
    micOpen: state.mic.isOpen,
    micMuted: state.mic.muted,
    remoteVoicePaused: els.voice.paused,
    remoteVoiceLevel: state.remoteVoiceLevel?.sample() ?? 0,
    camera: state.cameraLink?.pc.connectionState ?? null,
    cameraOpen: state.camera.isOpen,
    cameraEnabled: state.camera.enabled,
    cameraLocalVideo: els.pipLocal.videoWidth,
    cameraRemoteVideo: els.pipRemote.videoWidth,
  });
  updateViewport();
  window.visualViewport?.addEventListener('resize', updateViewport);
  window.visualViewport?.addEventListener('scroll', updateViewport);
  window.addEventListener('resize', updateViewport);
  // 只有明确收起才退出编辑状态；Send / 表情和系统收键盘都不改变舞台。
  els.chatInput.addEventListener('focus', () => { document.body.classList.add('composing'); positionComposer(els.composer); });

  let token: string | null = null;
  try { token = sessionStorage.getItem('looklook.token.' + roomId); } catch { /* storage unavailable */ }
  if (token) { state.token = token; startConnection(); } else await checkRoomPassword();

}

void init();
