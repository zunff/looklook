import { isVideoQuality } from './video-quality.js';
import type { VideoQuality } from './video-quality.js';
/** 房主端：标签页画面 / 麦克风 / 摄像头，每个通道一条独立 PeerConnection */

import { AudioLevel } from './audio-level.js';
import { Camera } from './camera.js';
import { Chat, Danmaku } from './chat.js';
import { isDocPipSupported, openDocPip } from './docpip.js';
import { makeDraggable, makeResizable } from './draggable.js';
import { describeSilence, detectCaptureCapability, diagnoseCapture } from './capture-audio.js';
import type { CaptureProblem } from './capture-audio.js';
import { Mic } from './mic.js';
import { PeerLink, mediaBitrateForViewers } from './rtc.js';
import type { PeerStats } from './rtc.js';
import { Signaling } from './signaling.js';
import { SourceControlClient } from './source-control.js';
import type { SourceControlState } from './source-control.js';
import { must, setPill, toast, formatBitrate, canCaptureMic } from './ui.js';
import type { AnyMessage, Channel, IceServerConfig, PlaybackAction, SignalMessage, ViewerInfo } from '../shared/protocol.js';
import { MAX_VIEWERS_PER_ROOM, PLAYBACK_UNAVAILABLE_MESSAGE, isPlaybackCommand } from '../shared/protocol.js';

let hostQuality: VideoQuality = 'auto';
let hostBitrate = 0;
let qualityUpdate: Promise<void> = Promise.resolve();

const STORAGE_KEY = 'looklook.host';

const els = {
  quality: must<HTMLSelectElement>('#host-quality'),
  bitrate: must<HTMLSelectElement>('#host-bitrate'),
  qualityStatus: must('#host-quality-status'),
  stage: must('#host-stage'),
  fullscreen: must<HTMLButtonElement>('#host-fullscreen'),
  chatClose: must<HTMLButtonElement>('#host-chat-close'),
  createRoom: must<HTMLButtonElement>('#create-room'),
  roomCode: must('#room-code'),
  shareBox: must('#share-box'),
  shareUrl: must<HTMLAnchorElement>('#share-url'),
  copyLink: must<HTMLButtonElement>('#copy-link'),
  startCapture: must<HTMLButtonElement>('#start-capture'),
  stopCapture: must<HTMLButtonElement>('#stop-capture'),
  previewPlaceholder: must('#preview-placeholder'),
  localVideo: must<HTMLVideoElement>('#local-video'),
  remoteVoice: must<HTMLAudioElement>('#remote-voice'),
  wsPill: must('#ws-pill'),
  peerPill: must('#peer-pill'),
  voicePill: must('#voice-pill'),
  sourcePill: must('#source-pill'),
  hostPlayback: must<HTMLButtonElement>('#host-playback'),
  micBtn: must<HTMLButtonElement>('#mic-btn'),
  micLevel: must('#mic-level'),
  cameraBtn: must<HTMLButtonElement>('#camera-btn'),
  pipLocal: must<HTMLVideoElement>('#pip-local'),
  pipRemote: must<HTMLVideoElement>('#pip-remote'),
  pipLayer: must('#pip-layer'),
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
  volumeSlider: must<HTMLInputElement>('#volume-slider'),
  volumeValue: must('#volume-value'),
  prId: must<HTMLInputElement>('#pr-id'),
  prName: must<HTMLInputElement>('#pr-name'),
  prPassword: must<HTMLInputElement>('#pr-password'),
  prCreate: must<HTMLButtonElement>('#pr-create'),
  statState: must('#stat-state'),
  statBitrate: must('#stat-bitrate'),
  statRes: must('#stat-res'),
  statFps: must('#stat-fps'),
  statRtt: must('#stat-rtt'),
  statLoss: must('#stat-loss'),
  viewerPreview: must('#viewer-preview'),
  viewerList: must('#viewer-list'),
  viewerCount: must('#viewer-count'),
  viewerEmpty: must('#viewer-empty'),
  unsupported: must('#capture-unsupported'),
  unsupportedTitle: must('#capture-unsupported-title'),
  unsupportedBody: must('#capture-unsupported-body'),
  sharedLevel: must('#shared-level'),
  sharedState: must('#shared-state'),
  audioWarning: must('#audio-warning'),
  audioWarningTitle: must('#audio-warning-title'),
  audioWarningBody: must('#audio-warning-body'),
  audioWarningFix: must<HTMLButtonElement>('#audio-warning-fix'),
};

/** 一个观众拥有的三条独立连接。观众离开时整组关掉 */
interface ViewerLinks {
  media: PeerLink | null;
  voice: PeerLink | null;
  camera: PeerLink | null;
}

const state = {
  roomId: null as string | null,
  hostKey: null as string | null,
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] as IceServerConfig[],
  signaling: null as Signaling | null,
  stream: null as MediaStream | null,
  /** viewerId → 这个观众的三条连接。多观众时每条 SDP 都必须点对点 */
  viewerLinks: new Map<string, ViewerLinks>(),
  /** 当前房间里的观众名单（服务端的 viewer-list / hello.viewers） */
  viewers: [] as ViewerInfo[],
  maxViewers: MAX_VIEWERS_PER_ROOM,
  mic: new Mic(),
  camera: new Camera(),
  peerOnline: false,
  levelLoop: 0,
  sharedAudio: null as AudioLevel | null,
  remoteVoiceLevel: null as AudioLevel | null,
  warning: null as CaptureProblem | null,
  silentSince: 0,
  lastVideoTime: -1,
  lastVideoAt: 0,
  captureBlocked: false,
  capability: detectCaptureCapability(),
  /** 源视频控制扩展的页面侧客户端；由 setupSourceControl() 创建 */
  sourceControl: null as SourceControlClient | null,
  sourceState: {
    available: false,
    paused: null,
    reason: 'pending',
    message: '正在检测源控制扩展…',
    at: Date.now(),
    connected: false,
  } as SourceControlState,
  /** 已经发出请求、还没收到扩展确认 —— 这期间按钮显示「处理中」，不预判暂停 */
  sourcePending: false,
  sourcePendingTimer: 0,
  /** 观众请求源控制的节流时间戳 */
  lastViewerSourceAt: 0,
};

/** 上一次广播给观众的源状态，没变就不重复发 */
let lastPlaybackBroadcastKey = '';

/** 房主的语音/摄像头画面同一时间只能显示一个观众，记住来源方便清理 */
let remoteVoiceViewerId: string | null = null;
let remoteCameraViewerId: string | null = null;

// ---------------------------------------------------------------- 聊天

let chat: Chat | null = null;
let danmaku: Danmaku | null = null;

function setupChat(): void {
  if (chat || !state.roomId) return;

  danmaku = new Danmaku(els.danmakuLayer);
  danmaku.setEnabled(els.danmakuToggle.checked);
  els.danmakuToggle.addEventListener('change', () => danmaku?.setEnabled(els.danmakuToggle.checked));

  chat = new Chat({
    roomId: state.roomId,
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

// ---------------------------------------------------------------- 源视频控制

/**
 * 源站视频的暂停/继续由房主浏览器的扩展执行。
 *
 * 房主端只做两件事：把权威状态广播给观众、把请求转给扩展。
 * 没有扩展时**绝不会**去暂停本地 MediaStream —— 那只会让观众看到卡死的画面，
 * 而不是真正的「源视频暂停」。
 */
function setupSourceControl(): void {
  if (state.sourceControl) return;

  state.sourceControl = new SourceControlClient({
    onState: (next) => {
      state.sourceState = next;
      // 轮询心跳也会推状态，不能拿它清 pending —— 只有指令的 result 或超时能清，
      // 否则请求刚发出时的心跳会把「处理中」提前收掉。
      renderSourceControl();
      broadcastPlaybackState();
    },
    onResult: (result) => {
      if (state.sourcePending) {
        state.sourcePending = false;
        window.clearTimeout(state.sourcePendingTimer);
        renderSourceControl();
      }
      if (!result.ok && result.error && result.error !== 'rate-limited') {
        toast(`源视频控制失败：${result.error}`, 7000);
      }
    },
  });
  renderSourceControl();
}

function renderSourceControl(): void {
  const source = state.sourceState;

  if (state.sourcePending) {
    els.hostPlayback.textContent = '⏳ 处理中…';
    els.hostPlayback.disabled = true;
    els.hostPlayback.setAttribute('aria-pressed', 'false');
    setPill(els.sourcePill, '源控制处理中', 'warn');
    return;
  }

  if (!source.available) {
    els.hostPlayback.textContent = '⏸ 暂停源视频';
    els.hostPlayback.disabled = true;
    els.hostPlayback.setAttribute('aria-pressed', 'false');
    els.hostPlayback.title = source.message ?? PLAYBACK_UNAVAILABLE_MESSAGE;
    if (source.reason === 'pending') {
      setPill(els.sourcePill, '源控制检测中', 'warn');
      return;
    }
    const unsupported = source.reason === 'unsupported';
    setPill(els.sourcePill, unsupported ? '源控制不支持' : '源控制未连接', unsupported ? 'warn' : 'bad');
    return;
  }

  const paused = source.paused === true;
  els.hostPlayback.disabled = false;
  els.hostPlayback.textContent = paused ? '▶ 继续源视频' : '⏸ 暂停源视频';
  els.hostPlayback.setAttribute('aria-pressed', String(paused));
  els.hostPlayback.title = source.message
    ?? (paused ? '继续源站里的视频' : '暂停源站里的视频');
  setPill(els.sourcePill, paused ? '源视频已暂停' : '源视频播放中', paused ? 'warn' : 'ok');
}

/** 房主端是状态的唯一出口：只有它广播播放状态，观众不能直接改 */
function broadcastPlaybackState(force = false): void {
  const source = state.sourceState;
  const paused = source.available ? source.paused : null;
  const key = `${source.available}|${paused}|${source.reason}|${source.message ?? ''}`;
  if (!force && key === lastPlaybackBroadcastKey) return;
  lastPlaybackBroadcastKey = key;

  sendSignal({
    type: 'playback-state',
    available: source.available,
    paused,
    reason: source.reason,
    ...(source.message ? { message: source.message.slice(0, 200) } : {}),
    at: Date.now(),
  });
}

function requestPlayback(action: PlaybackAction, trigger: 'host' | 'viewer'): void {
  // 观众的请求要有边界：房主自己的点击不额外限流（扩展后台还有 500ms 闸门）。
  // 限流放在最前面，扩展不可用时也不会被连点刷出一串广播。
  if (trigger === 'viewer') {
    const now = Date.now();
    if (now - state.lastViewerSourceAt < 1000) {
      broadcastPlaybackState(true);
      return;
    }
    state.lastViewerSourceAt = now;
  }

  const source = state.sourceState;

  if (!source.available || !state.sourceControl) {
    toast(PLAYBACK_UNAVAILABLE_MESSAGE, 6000);
    // 顺带把「不可用」再广播一次，新观众 / 点了按钮的观众能立刻看到原因
    broadcastPlaybackState(true);
    return;
  }

  if (state.sourcePending) {
    if (trigger === 'viewer') broadcastPlaybackState(true);
    return;
  }

  const result = state.sourceControl.request(action);
  if (!result.sent) {
    state.sourceState = {
      ...source,
      available: false,
      paused: null,
      reason: 'unavailable',
      message: '源控制扩展没有响应，请确认扩展已安装并配对',
      at: Date.now(),
      connected: false,
    };
    renderSourceControl();
    broadcastPlaybackState(true);
    toast(PLAYBACK_UNAVAILABLE_MESSAGE, 6000);
    return;
  }

  state.sourcePending = true;
  window.clearTimeout(state.sourcePendingTimer);
  state.sourcePendingTimer = window.setTimeout(() => {
    state.sourcePending = false;
    renderSourceControl();
    toast('源控制扩展没有确认状态，请检查源标签页是否还在播放', 7000);
  }, 6000);
  renderSourceControl();
}

// ---------------------------------------------------------------- 房间

async function createPersistentRoom(): Promise<void> {
  const id = els.prId.value.trim().toLowerCase();
  const name = els.prName.value.trim();
  const password = els.prPassword.value;

  if (!id) {
    toast('先给房间起个名字（会出现在链接里）', 5000);
    els.prId.focus();
    return;
  }
  if (password.length < 4) {
    toast('密码至少 4 位', 5000);
    els.prPassword.focus();
    return;
  }

  els.prCreate.disabled = true;
  try {
    const res = await fetch('/api/room/persistent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, name, password }),
    });
    const data = (await res.json()) as { roomId?: string; hostKey?: string; name?: string; error?: string };
    if (!res.ok || !data.roomId || !data.hostKey) {
      throw new Error(data.error ?? `HTTP ${res.status}`);
    }

    localStorage.setItem(STORAGE_KEY, JSON.stringify({ roomId: data.roomId, hostKey: data.hostKey }));
    applyRoom({ roomId: data.roomId, hostKey: data.hostKey });
    connectSignaling();
    els.prPassword.value = '';
    toast(`固定房间「${data.name ?? data.roomId}」已创建，链接固定不变`, 7000);
  } catch (err) {
    toast(`创建失败：${(err as Error).message}`, 7000);
  } finally {
    els.prCreate.disabled = false;
  }
}

async function createRoom(): Promise<void> {
  els.createRoom.disabled = true;
  try {
    const res = await fetch('/api/room', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { roomId: string; hostKey: string };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    applyRoom(data);
    connectSignaling();
    toast('房间已创建，把链接发给对方');
  } catch (err) {
    toast(`创建房间失败：${(err as Error).message}`);
  } finally {
    els.createRoom.disabled = false;
  }
}

function applyRoom(room: { roomId: string; hostKey: string }): void {
  state.roomId = room.roomId;
  hostQuality = 'auto'; hostBitrate = 0;
  try {
    const saved = JSON.parse(localStorage.getItem('looklook.hostQuality.' + room.roomId) ?? '{}');
    if (isVideoQuality(saved.quality)) hostQuality = saved.quality;
    if ([0,4,6,8,12].includes(saved.bitrate)) hostBitrate = saved.bitrate;
  } catch { /* 未保存 */ }
  els.quality.value = hostQuality; els.bitrate.value = String(hostBitrate);
  state.hostKey = room.hostKey;

  const watchUrl = new URL(`/w/${room.roomId}`, location.origin).toString();
  els.roomCode.textContent = `房间码 ${room.roomId}`;
  els.shareBox.classList.remove('hidden');
  els.shareUrl.textContent = watchUrl;
  els.shareUrl.href = watchUrl;
  els.viewerPreview.textContent = watchUrl;
  els.startCapture.disabled = false;
  setupChat();
}

async function copyLink(): Promise<void> {
  const text = els.shareUrl.textContent ?? '';
  try {
    await navigator.clipboard.writeText(text);
    toast('链接已复制');
  } catch {
    const range = document.createRange();
    range.selectNodeContents(els.shareUrl);
    const sel = getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    toast('请按 ⌘C 复制已选中的链接');
  }
}

function hostBitrateTarget(): number { return hostBitrate ? hostBitrate * 1_000_000 : mediaBitrateForViewers(state.viewers.length); }
function sendHostQuality(viewerId: string): void {
  const settings = state.stream?.getVideoTracks()[0]?.getSettings();
  sendTo(viewerId, { type: 'quality-state', quality: hostQuality, sourceWidth: settings?.width ?? 0, sourceHeight: settings?.height ?? 0 });
}
async function applyHostQuality(): Promise<void> {
  const track = state.stream?.getVideoTracks()[0];
  if (!track) { els.qualityStatus.textContent = '已保存，下次共享自动应用。'; return; }
  const height = hostQuality === '720p' ? 720 : 1080;
  try {
    // min 限制在取得权限后应用，要求真实采集尺寸，不用 ideal 假装生效。
    await track.applyConstraints(hostQuality === 'auto'
      ? { width: {ideal:1920,max:1920}, height:{ideal:1080,max:1080}, frameRate:{ideal:30,max:30} }
      : { width:{min:height*16/9,ideal:height*16/9,max:height*16/9}, height:{min:height,ideal:height,max:height}, frameRate:{ideal:30,max:30} });
  } catch {
    toast('共享源不支持所选采集尺寸，将保留实际画面；请放大源站视频或重新选择共享标签页');
  }
  const actual = track.getSettings();
  for (const [id, links] of state.viewerLinks) {
    links.media?.setVideoQuality(hostQuality, actual.height ?? 0);
    links.media?.setVideoBitrate(hostBitrateTarget());
    sendHostQuality(id);
  }
  els.qualityStatus.textContent = `目标 ${hostQuality} · 实际采集 ${actual.width ?? '?'}×${actual.height ?? '?'} · 每路码率上限 ${(hostBitrateTarget()/1e6).toFixed(1)} Mbps（非保证值）`;
}
function queueHostQuality(): void {
  if (!isVideoQuality(els.quality.value)) return;
  hostQuality = els.quality.value;
  const bitrate = Number(els.bitrate.value);
  hostBitrate = [0,4,6,8,12].includes(bitrate) ? bitrate : 0;
  try { if(state.roomId) localStorage.setItem('looklook.hostQuality.'+state.roomId,JSON.stringify({quality:hostQuality,bitrate:hostBitrate})); } catch { toast('浏览器存储不可用，无法记住设置'); }
  qualityUpdate = qualityUpdate.then(applyHostQuality).catch(() => toast('应用画质设置失败，请重试'));
}

// ---------------------------------------------------------------- 采集

const allowAnySurface = new URLSearchParams(location.search).get('capture') === 'any';

const VIDEO_CONSTRAINTS: MediaTrackConstraints & { displaySurface?: string } = {
  frameRate: { ideal: 30, max: 30 },
  width: { ideal: 1920, max: 1920 },
  height: { ideal: 1080, max: 1080 },
  // 让选择器默认停在「Chrome 标签页」这一栏（只是预选，不限制可选范围）
  displaySurface: 'browser',
};

const AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  sampleRate: 48000,
  channelCount: 2,
};

async function startCapture(): Promise<void> {
  if (state.captureBlocked) {
    toast(state.capability.blockTitle ?? '这个浏览器不能共享屏幕', 6000);
    return;
  }

  els.startCapture.disabled = true;
  let stream: MediaStream;
  try {
    const constraints: DisplayMediaStreamOptions = {
      video: VIDEO_CONSTRAINTS,
      audio: AUDIO_CONSTRAINTS,
      ...(allowAnySurface
        ? {}
        : {
            // ⚠️ 绝对不要用 preferCurrentTab: true。
            // 它的语义是「强制锁定当前标签页」，Chrome 会跳过完整选择器、
            // 只弹一个「允许查看此标签页」的一键框 —— 用户就永远选不到视频网站那个标签页了。
            // 想引导用户选标签页，用 video.displaySurface = 'browser'。
            selfBrowserSurface: 'exclude', // 顺便把房主端自己从列表里藏掉，免得误选
            surfaceSwitching: 'exclude',
            systemAudio: 'exclude',
            monitorTypeSurfaces: 'exclude', // 整个屏幕在 macOS 上本来也没声音
          }),
    } as DisplayMediaStreamOptions;
    stream = await navigator.mediaDevices.getDisplayMedia(constraints);
  } catch (err) {
    els.startCapture.disabled = false;
    const name = (err as Error).name;
    toast(name === 'NotAllowedError' ? '已取消选择，或浏览器拒绝了共享权限' : `采集失败：${(err as Error).message}`);
    return;
  }

  state.stream = stream;
  els.localVideo.srcObject = stream;
  els.previewPlaceholder.classList.add('hidden');
  els.stopCapture.disabled = false;
  els.startCapture.textContent = '重新选择标签页';

  const [videoTrack] = stream.getVideoTracks();
  if (videoTrack) {
    // 影视内容优先流畅度，掉帧比掉清晰度更难受
    videoTrack.contentHint = 'detail';
    await applyHostQuality();
    videoTrack.addEventListener('ended', () => stopCapture('你停止了共享'));
  } else {
    toast('没有拿到视频轨道');
  }

  // 这一步是整个应用最容易翻车的地方：看不到声音的原因可能完全不是代码问题
  state.sharedAudio?.dispose();
  state.sharedAudio = new AudioLevel(stream);
  state.silentSince = 0;
  applyCaptureDiagnosis(stream);

  for (const viewerId of state.viewerLinks.keys()) openMediaLink(viewerId);
}

function stopCapture(reason = '已停止共享'): void {
  // bye 必须点对点：广播出去会让所有观众都关掉画面，但正常情况下他们本来就都要关
  for (const [viewerId, links] of state.viewerLinks) {
    if (links.media) state.signaling?.send({ type: 'bye', channel: 'media', to: viewerId });
  }

  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = null;
  els.localVideo.srcObject = null;
  els.previewPlaceholder.classList.remove('hidden');
  els.stopCapture.disabled = true;
  els.startCapture.disabled = false;
  els.startCapture.textContent = '选择标签页并开始';

  state.sharedAudio?.dispose();
  state.sharedAudio = null;
  state.silentSince = 0;
  state.lastVideoTime = -1;
  clearAudioWarning();
  els.sharedState.textContent = '—';
  els.sharedLevel.style.setProperty('--level', '0');

  closeAllLinks('media');
  resetMediaStats();
  if (reason) toast(reason);
}

// ---------------------------------------------------------------- 通道

/** 广播（聊天 / 语音状态 / 摄像头状态）：服务端会发给所有观众 */
function sendSignal(msg: SignalMessage): void {
  state.signaling?.send(msg);
}

/** 点对点信令（offer / answer / ICE / renegotiate / bye）：只发给一个观众 */
function sendTo(viewerId: string, msg: SignalMessage): void {
  state.signaling?.send({ ...msg, to: viewerId });
}

function newLink(channel: Channel, viewerId: string): PeerLink {
  const isCamera = channel === 'camera';
  return new PeerLink({
    channel,
    iceServers: state.iceServers,
    // 观众侧是 polite，房主侧不是 —— 冲突时总让步给观众，避免两边互相回滚
    polite: false,
    // 摄像头是画中画小窗，别让它抢走屏幕共享的码率
    videoBitrate: isCamera ? 1_200_000 : hostBitrateTarget(),
    videoFramerate: isCamera ? 24 : 30,
    degradationPreference: isCamera ? 'balanced' : 'maintain-resolution',
    // 每条连接只对应一个观众，SDP/ICE 必须带 to，绝不能广播
    send: (msg) => sendTo(viewerId, msg),
    onState: (s) => {
      if (channel === 'media') {
        els.statState.textContent = s;
        if (s === 'connected') setPeerOnline(true);
        else if (s === 'failed') setPill(els.peerPill, '连接失败', 'bad');
        else if (s === 'disconnected') setPill(els.peerPill, '连接不稳定', 'warn');
        return;
      }
      if (channel === 'voice') {
        if (s === 'connected') {
          setPill(els.voicePill, '语音已连接', 'ok');
          startUiLoop();
        } else if (s === 'failed') {
          setPill(els.voicePill, '语音连接失败', 'bad');
        }
      }
    },
    onStats: (stats) => {
      if (channel === 'media') {
        renderMediaStats(stats);
        const source = state.stream?.getVideoTracks()[0]?.getSettings();
        sendTo(viewerId, { type: 'quality-state', quality: hostQuality, sourceWidth: source?.width ?? 0, sourceHeight: source?.height ?? 0, sentWidth: stats.width, sentHeight: stats.height, limitation: stats.limitation });
      }
    },
    onTrack: (stream) => {
      if (channel === 'camera') attachRemoteCamera(stream, viewerId);
      else if (channel === 'voice') attachRemoteVoice(stream, viewerId);
    },
  });
}

const VOLUME_KEY = 'looklook.volume';
let hostVolume = Number(localStorage.getItem(VOLUME_KEY) ?? '1');

function applyVolume(value: number): void {
  hostVolume = Math.min(1, Math.max(0, value));
  els.remoteVoice.volume = hostVolume;
  els.volumeSlider.value = String(hostVolume);
  els.volumeValue.textContent = `${Math.round(hostVolume * 100)}%`;
  localStorage.setItem(VOLUME_KEY, String(hostVolume));
}

function attachRemoteVoice(stream: MediaStream, viewerId: string): void {
  remoteVoiceViewerId = viewerId;
  els.remoteVoice.srcObject = stream;
  els.remoteVoice.volume = hostVolume;
  void els.remoteVoice.play().catch(() => {
    /* 没有手势授权时会被拦；页面已经点过按钮，正常不会发生 */
  });
  state.remoteVoiceLevel?.dispose();
  state.remoteVoiceLevel = new AudioLevel(stream);
}

function ensureViewer(viewerId: string): ViewerLinks {
  let links = state.viewerLinks.get(viewerId);
  if (!links) {
    links = { media: null, voice: null, camera: null };
    state.viewerLinks.set(viewerId, links);
  }
  return links;
}

/**
 * 把本地已经打开的麦克风/摄像头同步到一个（或所有）观众。
 *
 * 必须在观众上线之后才能建链路 —— 早于对方上线就发起 offer，
 * 消息会被服务端直接丢掉（对端 socket 还不存在），之后不会自动补发。
 */
function resyncOutbound(viewerId?: string): void {
  const ids = viewerId ? [viewerId] : [...state.viewerLinks.keys()];
  if (ids.length === 0) return;

  const micTrack = state.mic.audioTrack;
  const cameraTrack = state.camera.videoTrack;

  for (const id of ids) {
    if (micTrack) ensureLink('voice', id).sendTrack(micTrack, new MediaStream([micTrack]));
    if (cameraTrack) ensureLink('camera', id).sendTrack(cameraTrack, new MediaStream([cameraTrack]));
  }
}

/** 给一个观众开（或重开）画面连接。多个观众各自一条，互不影响 */
function openMediaLink(viewerId: string): void {
  const stream = state.stream;
  if (!stream) return;

  const links = ensureViewer(viewerId);
  links.media?.close();

  const link = newLink('media', viewerId);
  links.media = link;

  for (const track of stream.getTracks()) {
    link.addTrack(track, stream);
  }
  link.setVideoQuality(hostQuality, stream.getVideoTracks()[0]?.getSettings().height ?? 0);
  link.startStats();
  // addTrack 会触发 onnegotiationneeded，带 to 的 offer 自动发出去
}

/** 对端先发起的通道（比如对方先开麦/先开摄像头），按需建链路再应答 */
function ensureLink(channel: Channel, viewerId: string): PeerLink {
  const links = ensureViewer(viewerId);
  if (channel === 'voice') {
    if (!links.voice) links.voice = newLink('voice', viewerId);
    return links.voice;
  }
  if (channel === 'camera') {
    if (!links.camera) links.camera = newLink('camera', viewerId);
    return links.camera;
  }
  if (!links.media) links.media = newLink('media', viewerId);
  return links.media;
}

function closeLink(channel: Channel, viewerId: string): void {
  const links = state.viewerLinks.get(viewerId);
  if (!links) return;

  if (channel === 'media') {
    links.media?.close();
    links.media = null;
  } else if (channel === 'voice') {
    links.voice?.close();
    links.voice = null;
  } else {
    links.camera?.close();
    links.camera = null;
    if (remoteCameraViewerId === viewerId) clearRemoteCamera();
  }
}

/** 关掉某个通道的全部观众连接（房主停播 / 断线清理用） */
function closeAllLinks(channel: Channel): void {
  for (const viewerId of state.viewerLinks.keys()) closeLink(channel, viewerId);
}

/** 观众离开：他的三条连接一起收掉，并清掉只在显示他的语音/摄像头 */
function closeViewer(viewerId: string): void {
  closeLink('media', viewerId);
  closeLink('voice', viewerId);
  closeLink('camera', viewerId);
  state.viewerLinks.delete(viewerId);

  if (remoteVoiceViewerId === viewerId) clearRemoteVoice();
}

function clearRemoteVoice(): void {
  remoteVoiceViewerId = null;
  els.remoteVoice.srcObject = null;
  state.remoteVoiceLevel?.dispose();
  state.remoteVoiceLevel = null;
}

function clearRemoteCamera(): void {
  remoteCameraViewerId = null;
  els.pipRemote.srcObject = null;
  slotOf(els.pipRemote)?.classList.add('hidden');
  syncPipLayer();
}

const slotOf = (el: Element): HTMLElement | null => el.closest('.pip-slot');

function syncPipLayer(): void {
  const anyVisible = [els.pipRemote, els.pipLocal].some(
    (v) => !slotOf(v)?.classList.contains('hidden'),
  );
  els.pipLayer.classList.toggle('hidden', !anyVisible);
}

// ---------------------------------------------------------------- 麦克风

async function toggleMic(): Promise<void> {
  if (!canCaptureMic()) {
    toast('当前浏览器不支持麦克风采集（需要 https 或 localhost）');
    return;
  }

  if (state.mic.isOpen) {
    const next = !state.mic.muted;
    state.mic.setMuted(next);
    sendSignal({ type: 'voice-state', on: !next });
    renderMicButton();
    return;
  }

  els.micBtn.disabled = true;
  try {
    await state.mic.open();
    resyncOutbound();
    sendSignal({ type: 'voice-state', on: true });
    renderMicButton();
    startUiLoop();
    toast('已开麦 —— 建议戴耳机，否则会听到回声');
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
    els.micBtn.textContent = '🎤 开麦';
    els.micBtn.classList.remove('on');
  } else if (muted) {
    els.micBtn.textContent = '🔇 已静音';
    els.micBtn.classList.add('on');
  } else {
    els.micBtn.textContent = '🎙 正在说话';
    els.micBtn.classList.add('on');
  }
  if (!open) setPill(els.voicePill, '语音未开启', '');
}

// ---------------------------------------------------------------- 摄像头

async function toggleCamera(): Promise<void> {
  if (typeof navigator.mediaDevices?.getUserMedia !== 'function') {
    toast('当前浏览器不支持摄像头采集（需要 https）');
    return;
  }

  // 已经开过就只切开关，不断流也不重协商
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
    els.cameraBtn.textContent = '📷 开摄像头';
    els.cameraBtn.classList.remove('on');
    slotOf(els.pipLocal)?.classList.add('hidden');
    syncPipLayer();
    return;
  }
  slotOf(els.pipLocal)?.classList.toggle('is-off', !state.camera.enabled);
  if (state.camera.enabled) {
    els.cameraBtn.textContent = '📷 摄像头已开';
    els.cameraBtn.classList.add('on');
  } else {
    els.cameraBtn.textContent = '📷 摄像头已关';
    els.cameraBtn.classList.remove('on');
  }
}

function attachRemoteCamera(stream: MediaStream, viewerId: string): void {
  remoteCameraViewerId = viewerId;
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
  els.pipToggle.classList.toggle('hidden', !els.pipRemote.srcObject);
}

function showRemotePip(): void {
  if (!els.pipRemote.srcObject) return;
  slotOf(els.pipRemote)?.classList.remove('hidden');
  syncPipLayer();
  els.pipToggle.classList.add('hidden');
}

/**
 * 弹到操作系统的画中画窗口。
 *
 * 这是房主端「跨标签页」的正解：DOM 里的浮层会跟着标签页一起被切走，
 * 而原生 PiP 是一个独立的置顶窗口，切到芒果TV 那个标签页也照样看得见对方。
 */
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
  toast('已弹到独立窗口，切到别的标签页也不会消失', 4000);
  docPipClose = () => {
    opened.close();
    docPipClose = null;
  };
}

/** 采集刚建立时就能判断的硬问题（选错了共享对象 / 没勾音频框） */
function applyCaptureDiagnosis(stream: MediaStream): void {
  const diagnosis = diagnoseCapture(stream);

  if (diagnosis.problem === 'wrong-surface' || diagnosis.problem === 'no-audio-track') {
    showAudioWarning(diagnosis.problem, diagnosis.title, diagnosis.body);
    els.sharedState.textContent = diagnosis.surface === 'window' || diagnosis.surface === 'monitor'
      ? '共享对象不对，没有声音'
      : '没有音频轨道';
    toast(diagnosis.title, 8000);
    return;
  }

  clearAudioWarning();
  els.sharedState.textContent = diagnosis.hasAudioTrack ? '有音频轨道' : '无音频';
}

/** 画面在走、但音频一直是数字静音 —— 这时候才怀疑到静音标签页之类的问题 */
const SILENCE_THRESHOLD = 0.01;
const SILENCE_MS = 15_000;

function startUiLoop(): void {
  if (state.levelLoop) return;

  const tick = (): void => {
    state.levelLoop = requestAnimationFrame(tick);

    const micLevel = state.mic.isOpen && !state.mic.muted ? state.mic.sampleLevel() : 0;
    els.micLevel.style.setProperty('--level', micLevel.toFixed(3));

    const shared = state.sharedAudio?.sample() ?? 0;
    els.sharedLevel.style.setProperty('--level', shared.toFixed(3));

    if (!state.stream || !state.sharedAudio) return;

    // 采集流本身在走（currentTime 在推进）才算“画面在播”
    const current = els.localVideo.currentTime;
    const live = current > 0 && current !== state.lastVideoTime;
    state.lastVideoTime = current;

    const hardProblem = state.warning === 'wrong-surface' || state.warning === 'no-audio-track';
    if (hardProblem || !live) return;

    if (shared < SILENCE_THRESHOLD) {
      if (!state.silentSince) state.silentSince = performance.now();
      else if (performance.now() - state.silentSince > SILENCE_MS) {
        if (state.warning !== 'silent') {
          const { title, body } = describeSilence();
          showAudioWarning('silent', title, body);
          els.sharedState.textContent = '画面在播，但一直没有声音';
        }
      }
    } else {
      state.silentSince = 0;
      if (state.warning === 'silent') {
        clearAudioWarning();
        els.sharedState.textContent = '有声音 ✓';
      } else if (!state.warning) {
        els.sharedState.textContent = '有声音 ✓';
      }
    }
  };

  state.levelLoop = requestAnimationFrame(tick);
}

function showAudioWarning(problem: CaptureProblem, title: string, body: string): void {
  state.warning = problem;
  els.audioWarningTitle.textContent = title;
  els.audioWarningBody.textContent = body;
  els.audioWarning.classList.remove('hidden');
}

function clearAudioWarning(): void {
  state.warning = null;
  els.audioWarning.classList.add('hidden');
}

// ---------------------------------------------------------------- 统计

function resetMediaStats(): void {
  for (const el of [els.statState, els.statBitrate, els.statRes, els.statFps, els.statRtt, els.statLoss]) {
    el.textContent = '—';
  }
}

function renderMediaStats(stats: PeerStats): void {
  els.statBitrate.textContent = formatBitrate(stats.outBitrateBps);
  const source = state.stream?.getVideoTracks()[0]?.getSettings();
  els.qualityStatus.textContent = `目标 ${hostQuality} · 实际采集 ${source?.width ?? '?'}×${source?.height ?? '?'} · 编码发送 ${stats.width ?? '?'}×${stats.height ?? '?'} · 上限 ${(hostBitrateTarget()/1e6).toFixed(1)} Mbps · ${stats.limitation === 'cpu' ? '编码性能受限' : stats.limitation === 'bandwidth' ? '网络带宽受限' : '浏览器自适应'}`;
  if (stats.width && stats.height) els.statRes.textContent = `${stats.width}×${stats.height}`;
  if (stats.fps !== undefined) els.statFps.textContent = `${stats.fps} fps`;
  if (stats.rttMs !== undefined) els.statRtt.textContent = `${stats.rttMs} ms`;
  if (stats.lossPct !== undefined) els.statLoss.textContent = `${stats.lossPct.toFixed(1)}%`;
}

// ---------------------------------------------------------------- 观众名单

function formatJoinedAt(ts: number): string {
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function renderViewers(): void {
  els.viewerCount.textContent = `${state.viewers.length} / ${state.maxViewers}`;
  els.viewerList.textContent = '';
  els.viewerEmpty.classList.toggle('hidden', state.viewers.length > 0);

  for (const viewer of state.viewers) {
    const item = document.createElement('li');
    item.className = 'viewer-item';

    const id = document.createElement('span');
    id.className = 'viewer-id mono';
    id.textContent = viewer.viewerId;
    id.title = viewer.viewerId;

    const meta = document.createElement('span');
    meta.className = 'viewer-meta';
    meta.textContent = viewer.joinedAt ? `进入于 ${formatJoinedAt(viewer.joinedAt)}` : '';

    const kick = document.createElement('button');
    kick.type = 'button';
    kick.className = 'btn ghost small danger';
    kick.textContent = '移出';
    kick.title = '把这位观众移出房间';
    kick.dataset.viewerId = viewer.viewerId;

    item.append(id, meta, kick);
    els.viewerList.appendChild(item);
  }
}

/** 服务端 authoritative 的完整名单：只保留名单里的观众，缺的补上 */
function applyViewerList(viewers: ViewerInfo[]): void {
  const seen = new Set<string>();
  const next: ViewerInfo[] = [];
  for (const viewer of viewers) {
    if (!viewer || typeof viewer.viewerId !== 'string' || seen.has(viewer.viewerId)) continue;
    seen.add(viewer.viewerId);
    next.push({
      viewerId: viewer.viewerId,
      joinedAt: Number.isFinite(viewer.joinedAt) ? viewer.joinedAt : Date.now(),
    });
  }
  next.sort((a, b) => a.joinedAt - b.joinedAt);
  state.viewers = next;
  renderViewers();
  syncViewerLinks();
}

function upsertViewer(viewerId: string, joinedAt?: number): void {
  const existing = state.viewers.find((viewer) => viewer.viewerId === viewerId);
  if (existing) {
    if (Number.isFinite(joinedAt)) existing.joinedAt = joinedAt as number;
  } else {
    state.viewers.push({ viewerId, joinedAt: Number.isFinite(joinedAt) ? (joinedAt as number) : Date.now() });
  }
  state.viewers.sort((a, b) => a.joinedAt - b.joinedAt);
  renderViewers();
  syncViewerLinks();
}

function removeViewer(viewerId: string): void {
  state.viewers = state.viewers.filter((viewer) => viewer.viewerId !== viewerId);
  renderViewers();
  syncViewerLinks();
}

/**
 * 让「连接表」和「观众名单」保持一致。
 *
 * 新观众：如果房主已经在共享，立刻给他开一条 media 连接；
 * 离开的观众：三条连接一起关掉，避免泄漏 PeerConnection；
 * 名单没变但连接已经 failed/closed（观众刷新页面重连）时补一条新的。
 */
function syncViewerLinks(): void {
  const ids = new Set(state.viewers.map((viewer) => viewer.viewerId));

  for (const viewerId of [...state.viewerLinks.keys()]) {
    if (!ids.has(viewerId)) closeViewer(viewerId);
  }

  for (const viewerId of ids) {
    ensureViewer(viewerId);
    const links = state.viewerLinks.get(viewerId);
    if (!state.stream || !links) continue;

    const mediaState = links.media?.pc.connectionState;
    if (!links.media || mediaState === 'failed' || mediaState === 'closed') {
      openMediaLink(viewerId);
    }
  }

  for (const links of state.viewerLinks.values()) links.media?.setVideoBitrate(hostBitrateTarget());
  setPeerOnline(state.viewers.length > 0);
}

// ---------------------------------------------------------------- 信令

function connectSignaling(): void {
  if (!state.roomId || !state.hostKey) return;

  // 重新建房/换房间时必须先断旧连接，否则旧 socket 和 PeerConnection 会一直挂着
  state.signaling?.close();
  for (const viewerId of [...state.viewerLinks.keys()]) closeViewer(viewerId);
  state.viewers = [];
  renderViewers();

  state.signaling = new Signaling({
    roomId: state.roomId,
    role: 'host',
    hostKey: state.hostKey,
    onStatus: (text, kind) => setPill(els.wsPill, text, kind),
    onMessage: handleMessage,
    onClose: (code) => {
      setPeerOnline(false);
      if (code === 4003 || code === 4004) {
        localStorage.removeItem(STORAGE_KEY);
        toast('房间已失效，请重新创建', 8000);
      } else if (code === 4002) {
        toast('这个房间在另一个页面也被打开了，本页已断开', 8000);
      }
    },
  });
  state.signaling.connect();
}

function handleMessage(msg: AnyMessage): void {
  switch (msg.type) {
    case 'quality-request': // 兼容旧观众，仅回传房主目标，不允许更改房主设置。
      if (msg.from) sendHostQuality(msg.from);
      break;
    case 'playback-command': {
      // 观众的暂停/继续请求：只接受房间里已知的观众，且由房主统一节流
      if (!isPlaybackCommand(msg)) break;
      if (!msg.from || !state.viewers.some((viewer) => viewer.viewerId === msg.from)) break;
      requestPlayback(msg.action, 'viewer');
      break;
    }
    case 'playback-state':
      // 播放状态只有房主能广播，收到别人的一律忽略（服务端也已经挡了一层）
      break;
    case 'hello':
      // 房主重连时拿到的是一份完整名单，按它重建每条观众连接
      if (msg.role !== 'host') break;
      state.maxViewers = msg.maxViewers;
      applyViewerList(msg.viewers);
      resyncOutbound();
      broadcastPlaybackState(true);
      break;

    case 'viewer-list':
      state.maxViewers = msg.maxViewers;
      applyViewerList(msg.viewers);
      break;

    case 'viewer-online':
      state.maxViewers = msg.maxViewers;
      upsertViewer(msg.viewerId, msg.joinedAt);
      // 已经在共享就立刻给新观众开画面；麦克风/摄像头也补一份
      resyncOutbound(msg.viewerId);
      // 新观众不知道房主当前的麦克风/摄像头开关状态，补一条广播
      if (state.mic.isOpen) sendSignal({ type: 'voice-state', on: !state.mic.muted });
      if (state.camera.isOpen) sendSignal({ type: 'camera-state', on: state.camera.enabled });
      // 源视频状态也补一份，否则新观众那边的暂停按钮不知道能不能用
      broadcastPlaybackState(true);
      if (!state.stream) toast('有观众进入房间，点「选择标签页并开始」');
      break;

    case 'viewer-offline':
      removeViewer(msg.viewerId);
      if (state.viewers.length === 0) resetMediaStats();
      if (msg.reason === 'kicked') toast('已把一位观众移出房间');
      break;

    case 'offer': {
      // 观众先发起的通道（比如对方先开麦/先开摄像头），按 from 找到是谁再应答
      if (!msg.from) break;
      const link = ensureLink(msg.channel, msg.from);
      void link.handleMessage(msg);
      break;
    }

    case 'answer':
    case 'ice':
    case 'renegotiate': {
      if (!msg.from) break;
      const links = state.viewerLinks.get(msg.from);
      if (!links) break;
      const link = msg.channel === 'voice'
        ? links.voice
        : msg.channel === 'camera'
          ? links.camera
          : links.media;
      void link?.handleMessage(msg);
      break;
    }

    case 'voice-state':
      setPill(els.voicePill, msg.on ? '对方正在说话' : '对方已静音', msg.on ? 'ok' : '');
      break;

    case 'camera-state':
      // 房主界面只能显示一路摄像头；只接受当前正在显示的那位观众的状态
      if (!msg.from || remoteCameraViewerId === null || remoteCameraViewerId === msg.from) {
        slotOf(els.pipRemote)?.classList.toggle('is-off', !msg.on);
      }
      break;

    case 'chat':
      chat?.receive(msg.text, msg.at);
      if (msg.danmaku) danmaku?.spawn(String(msg.text ?? ''));
      break;

    case 'bye':
      if (!msg.from) break;
      if (!msg.channel || msg.channel === 'media') {
        closeLink('media', msg.from);
        if (state.viewers.length === 0) resetMediaStats();
        setPill(els.peerPill, '对方已停止观看', '');
      } else {
        closeLink(msg.channel, msg.from);
      }
      break;

    default:
      break;
  }
}

function setPeerOnline(online: boolean): void {
  state.peerOnline = online;
  const count = state.viewers.length;
  if (!online || count === 0) {
    setPill(els.peerPill, '对方离线', '');
    return;
  }

  let connected = 0;
  for (const links of state.viewerLinks.values()) {
    if (links.media?.pc.connectionState === 'connected') connected += 1;
  }

  if (connected > 0) {
    setPill(els.peerPill, count === 1 ? '对方已连接' : `${connected} 位观众已连接`, 'ok');
  } else {
    setPill(els.peerPill, count === 1 ? '对方在房间中' : `${count} 位观众在房间中`, 'warn');
  }
}

// ---------------------------------------------------------------- 舞台和编辑层

function updateHostViewport(): void {
  const v = window.visualViewport;
  els.stage.style.setProperty('--composer-left', `${v?.offsetLeft ?? 0}px`);
  els.stage.style.setProperty('--composer-width', `${v?.width ?? window.innerWidth}px`);
  els.stage.style.setProperty('--composer-height', `${v?.height ?? window.innerHeight}px`);
  els.stage.style.setProperty('--keyboard-height', `${Math.max(0, window.innerHeight - (v?.height ?? window.innerHeight) - (v?.offsetTop ?? 0))}px`);
}

function setHostExpanded(expanded: boolean): void {
  document.body.classList.toggle('host-expanded', expanded);
  els.fullscreen.textContent = expanded ? '⛶ 退出放大' : '⛶ 放大画面';
  els.fullscreen.setAttribute('aria-pressed', String(expanded));
  updateHostViewport();
  window.dispatchEvent(new Event('stagechange'));
}

async function toggleHostFullscreen(): Promise<void> {
  if (document.fullscreenElement === els.stage) { await document.exitFullscreen(); return; }
  if (document.body.classList.contains('host-expanded')) { setHostExpanded(false); return; }
  setHostExpanded(true);
  // iPhone 不支持容器全屏时保留网页放大，绝不切到原生视频播放器。
  try {
    if (els.stage.requestFullscreen) await els.stage.requestFullscreen();
    else toast('已放大网页画面，保留聊天和互动');
  } catch { toast('使用网页放大模式，保留聊天和互动'); }
}

// ---------------------------------------------------------------- 启动

async function loadIceServers(): Promise<void> {
  try {
    const res = await fetch('/api/ice');
    const data = (await res.json()) as { iceServers?: IceServerConfig[] };
    if (Array.isArray(data.iceServers) && data.iceServers.length > 0) state.iceServers = data.iceServers;
  } catch {
    /* 用默认 STUN 也能跑 */
  }
}

async function init(): Promise<void> {
  els.quality.addEventListener('change', queueHostQuality);
  els.bitrate.addEventListener('change', queueHostQuality);
  await loadIceServers();
  setupSourceControl();

  // 浏览器能力问题要在动手之前讲清楚 —— 尤其是 Safari/Firefox 根本没有「标签页音频」
  const capability = state.capability;
  if (capability.blockTitle) {
    state.captureBlocked = true;
    els.unsupportedTitle.textContent = capability.blockTitle;
    els.unsupportedBody.textContent = capability.blockBody ?? '';
    els.unsupported.classList.remove('hidden');
    els.startCapture.disabled = true;
  }

  els.createRoom.addEventListener('click', () => void createRoom());
  els.copyLink.addEventListener('click', () => void copyLink());
  els.startCapture.addEventListener('click', () => void startCapture());
  els.stopCapture.addEventListener('click', () => stopCapture());
  els.hostPlayback.addEventListener('click', () => {
    // 明确按当前权威状态发 pause/play；状态未知时交给扩展自己判断
    const paused = state.sourceState.available ? state.sourceState.paused : null;
    requestPlayback(paused === true ? 'play' : paused === false ? 'pause' : 'toggle', 'host');
  });
  els.micBtn.addEventListener('click', () => void toggleMic());
  els.cameraBtn.addEventListener('click', () => void toggleCamera());
  els.volumeSlider.addEventListener('input', () => applyVolume(Number(els.volumeSlider.value)));
  applyVolume(hostVolume);
  els.prCreate.addEventListener('click', () => void createPersistentRoom());
  renderViewers();

  // 名单每次变化都会重建 DOM，踢人按钮用事件委托，避免反复绑监听
  els.viewerList.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest<HTMLButtonElement>('button[data-viewer-id]');
    const viewerId = button?.dataset.viewerId;
    if (!button || !viewerId) return;

    state.signaling?.send({ type: 'kick-viewer', viewerId });
    button.disabled = true;
    button.textContent = '已移出';
  });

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

  els.fullscreen.addEventListener('click', () => void toggleHostFullscreen());
  document.addEventListener('fullscreenchange', () => {
    document.body.classList.toggle('is-fullscreen', !!document.fullscreenElement);
    setHostExpanded(document.fullscreenElement === els.stage);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !document.fullscreenElement) setHostExpanded(false);
  });
  els.chatInput.addEventListener('focus', () => {
    document.body.classList.add('host-composing');
    updateHostViewport();
  });
  els.chatClose.addEventListener('click', () => {
    document.body.classList.remove('host-composing');
    els.emojiPanel.classList.add('hidden');
    els.chatInput.blur();
  });
  window.visualViewport?.addEventListener('resize', updateHostViewport);
  window.visualViewport?.addEventListener('scroll', updateHostViewport);
  window.addEventListener('resize', updateHostViewport);
  updateHostViewport();
  els.audioWarningFix.addEventListener('click', () => void startCapture());
  renderMicButton();
  renderCameraButton();
  startUiLoop();

  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved) {
    try {
      const parsed = JSON.parse(saved) as { roomId?: string; hostKey?: string };
      if (parsed.roomId && parsed.hostKey) {
        applyRoom({ roomId: parsed.roomId, hostKey: parsed.hostKey });
        connectSignaling();
      }
    } catch {
      /* 存的东西坏了就当没有 */
    }
  }

  window.addEventListener('beforeunload', () => {
    state.stream?.getTracks().forEach((t) => t.stop());
    state.mic.close();
    state.signaling?.close();
    state.sourceControl?.dispose();
  });

  // 排查用的只读快照，刻意不暴露 hostKey
  window.looklookDebug = () => {
    const links = [...state.viewerLinks.values()];
    const primary = links[0] ?? null;
    return {
      roomId: state.roomId,
      peerOnline: state.peerOnline,
      viewerCount: state.viewers.length,
      viewers: state.viewers.map((viewer) => {
        const viewerLinks = state.viewerLinks.get(viewer.viewerId);
        return {
          viewerId: viewer.viewerId,
          media: viewerLinks?.media?.pc.connectionState ?? null,
          voice: viewerLinks?.voice?.pc.connectionState ?? null,
          camera: viewerLinks?.camera?.pc.connectionState ?? null,
        };
      }),
      browser: state.capability.browser,
      canTabAudio: state.capability.canTabAudio,
      captureBlocked: state.captureBlocked,
      surface: state.stream?.getVideoTracks()[0]?.getSettings().displaySurface ?? null,
      audioTracks: state.stream?.getAudioTracks().length ?? 0,
      sharedLevel: state.sharedAudio?.sample() ?? 0,
      warning: state.warning,
      sourceControl: {
        connected: state.sourceState.connected,
        available: state.sourceState.available,
        paused: state.sourceState.paused,
        reason: state.sourceState.reason,
        pending: state.sourcePending,
      },
      media: primary?.media?.pc.connectionState ?? null,
      voice: primary?.voice?.pc.connectionState ?? null,
      voiceRecvAudio:
        primary?.voice?.pc.getReceivers().filter((r) => r.track?.kind === 'audio' && r.track.readyState === 'live')
          .length ?? 0,
      micOpen: state.mic.isOpen,
      micMuted: state.mic.muted,
      micTrackEnabled: state.mic.audioTrack?.enabled ?? null,
      remoteVoicePaused: els.remoteVoice.paused,
      remoteVoiceLevel: state.remoteVoiceLevel?.sample() ?? 0,
      camera: primary?.camera?.pc.connectionState ?? null,
      cameraOpen: state.camera.isOpen,
      cameraEnabled: state.camera.enabled,
      cameraLocalVideo: els.pipLocal.videoWidth,
      cameraRemoteVideo: els.pipRemote.videoWidth,
      cameraRecvVideo:
        primary?.camera?.pc.getReceivers().filter((r) => r.track?.kind === 'video' && r.track.readyState === 'live')
          .length ?? 0,
    };
  };
}

void init();
