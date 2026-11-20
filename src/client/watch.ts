/** 观众端：接收画面 + 双向语音 + 双向摄像头 */

import { AudioLevel } from './audio-level.js';
import { Camera } from './camera.js';
import { Chat, Danmaku } from './chat.js';
import { makeDraggable } from './draggable.js';
import { Mic } from './mic.js';
import { PeerLink } from './rtc.js';
import type { PeerStats } from './rtc.js';
import { Signaling } from './signaling.js';
import { must, setPill, toast, formatBitrate, canCaptureMic } from './ui.js';
import type { AnyMessage, Channel, IceServerConfig, SignalMessage } from '../shared/protocol.js';
import { parseRoomId } from '../shared/protocol.js';

const els = {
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
  landscape: must<HTMLButtonElement>('#landscape'),
  fullscreen: must<HTMLButtonElement>('#fullscreen'),
};

const roomId = parseRoomId(location.pathname, location.search);

const state = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] as IceServerConfig[],
  signaling: null as Signaling | null,
  mediaLink: null as PeerLink | null,
  voiceLink: null as PeerLink | null,
  cameraLink: null as PeerLink | null,
  mic: new Mic(),
  camera: new Camera(),
  remoteVoiceLevel: null as AudioLevel | null,
  started: false,
  hostOnline: false,
  levelLoop: 0,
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
    danmakuCheckbox: els.danmakuToggle,
    emptyEl: els.chatEmpty,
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

async function attachMedia(stream: MediaStream): Promise<void> {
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
    els.micBtn.textContent = '🎤';
    els.micBtn.classList.remove('on');
  } else if (muted) {
    els.micBtn.textContent = '🔇';
    els.micBtn.classList.add('on');
  } else {
    els.micBtn.textContent = '🎙';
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
    els.cameraBtn.textContent = '📷';
    els.cameraBtn.classList.remove('on');
    slotOf(els.pipLocal)?.classList.add('hidden');
    syncPipLayer();
    return;
  }
  slotOf(els.pipLocal)?.classList.toggle('is-off', !state.camera.enabled);
  els.cameraBtn.textContent = state.camera.enabled ? '📷' : '🚫';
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

async function popOutRemote(): Promise<void> {
  if (!document.pictureInPictureEnabled) {
    toast('这个浏览器不支持原生浮窗');
    return;
  }
  try {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
      return;
    }
    await els.pipRemote.requestPictureInPicture();
  } catch (err) {
    toast(`浮窗失败：${(err as Error).message}`);
  }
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
}

function renderStats(stats: PeerStats): void {
  const parts = ['已连接'];
  let kind: '' | 'ok' | 'warn' = 'ok';
  if (stats.inBitrateBps !== undefined) parts.push(formatBitrate(stats.inBitrateBps));
  if (stats.lossPct !== undefined && stats.lossPct > 1) {
    parts.push(`丢包 ${stats.lossPct.toFixed(1)}%`);
    kind = 'warn';
  }
  setStat(parts.join(' · '), kind);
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
    onStatus: (text, kind) => setStat(text, kind),
    onMessage: handleMessage,
    onClose: (code) => {
      if (code === 4004) {
        showOverlay('房间不存在或已过期', '请向房主要一个新链接', { showCode: false });
      } else if (code === 4002) {
        showOverlay('这个房间已在另一个页面打开', '同一个房间只能有一个观众。你在别处打开了它，这里已断开。', {
          showCode: false,
          hint: '关掉那个页面后刷新本页即可重新接上。',
        });
      }
    },
  });
  state.signaling.connect();
}

function handleMessage(msg: AnyMessage): void {
  switch (msg.type) {
    case 'hello':
      state.hostOnline = msg.peerOnline;
      if (state.hostOnline) {
        setStat('等待画面', 'warn');
        hideOverlay();
        resyncOutbound();
      } else {
        showOverlay('房主还没开播', '房间存在，等房主开始共享后画面会自动出现', {
          showCode: false,
          hint: '这个页面会保持连接，不用刷新。',
        });
      }
      break;

    case 'host-online':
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
      showOverlay('房主已离开', '房间还在，等房主重新开播就会自动恢复', {
        showCode: false,
        hint: '页面会保持连接，不需要刷新。',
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

async function toggleFullscreen(): Promise<void> {
  const video = els.video as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
  const doc = document as Document & { webkitExitFullscreen?: () => Promise<void> };

  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
      return;
    }
    if (document.documentElement.requestFullscreen) {
      await document.documentElement.requestFullscreen();
      return;
    }
    // iOS Safari 不支持元素全屏，只能对 video 本身全屏
    video.webkitEnterFullscreen?.();
  } catch (err) {
    console.warn('全屏失败', err);
  }
}

/**
 * 横屏播放。两步：先全屏（横屏锁定只在全屏下被允许），再锁方向。
 * iOS Safari 没有 screen.orientation.lock，只能提示用户手动转。
 */
async function enterLandscape(): Promise<void> {
  try {
    if (!document.fullscreenElement) {
      const request = document.documentElement.requestFullscreen?.bind(document.documentElement);
      if (request) await request();
      else (els.video as HTMLVideoElement & { webkitEnterFullscreen?: () => void }).webkitEnterFullscreen?.();
    }
  } catch {
    /* iOS 上元素全屏可能被拒，继续尝试锁方向 */
  }

  try {
    const orientation = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
    if (typeof orientation?.lock === 'function') {
      await orientation.lock('landscape');
      toast('已切到横屏，摇一下手机或按返回可解除', 4000);
      return;
    }
    throw new Error('no orientation lock');
  } catch {
    toast('这个浏览器不能自动转横屏，请把手机横过来', 5000);
  }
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

async function init(): Promise<void> {
  els.roomCode.textContent = roomId ?? '—';
  renderMicButton();
  setupChat();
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
    state.started = true;
    els.enter.disabled = true;
    showOverlay('正在连接', '等待房主的画面', { showCode: false });
    connect();
  });

  els.chatToggle.addEventListener('click', () => {
    const nowHidden = els.chatPanel.classList.toggle('hidden');
    if (!nowHidden) chat?.focusInput();
  });
  els.chatClose.addEventListener('click', () => els.chatPanel.classList.add('hidden'));

  els.micBtn.addEventListener('click', () => void toggleMic());
  els.cameraBtn.addEventListener('click', () => void toggleCamera());

  // 对方摄像头的悬浮窗：可拖动、可隐藏、可弹到系统浮窗
  const remoteSlot = slotOf(els.pipRemote);
  if (remoteSlot) makeDraggable(remoteSlot);
  els.pipRemoteClose.addEventListener('click', hideRemotePip);
  els.pipToggle.addEventListener('click', showRemotePip);
  els.pipFloat.addEventListener('click', () => void popOutRemote());
  if (!document.pictureInPictureEnabled) els.pipFloat.classList.add('hidden');

  document.addEventListener('fullscreenchange', () => {
    // 全屏时只保留对方的摄像头，自己的小窗收掉（CSS 里控制）
    document.body.classList.toggle('is-fullscreen', !!document.fullscreenElement);
  });
  els.landscape.addEventListener('click', () => void enterLandscape());
  els.fullscreen.addEventListener('click', () => void toggleFullscreen());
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
}

void init();
