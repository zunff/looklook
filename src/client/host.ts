/** 房主端：标签页画面 / 麦克风 / 摄像头，每个通道一条独立 PeerConnection */

import { AudioLevel } from './audio-level.js';
import { Camera } from './camera.js';
import { Chat, Danmaku } from './chat.js';
import { isDocPipSupported, openDocPip } from './docpip.js';
import { makeDraggable, makeResizable } from './draggable.js';
import { describeSilence, detectCaptureCapability, diagnoseCapture } from './capture-audio.js';
import type { CaptureProblem } from './capture-audio.js';
import { Mic } from './mic.js';
import { PeerLink } from './rtc.js';
import type { PeerStats } from './rtc.js';
import { Signaling } from './signaling.js';
import { must, setPill, toast, formatBitrate, canCaptureMic } from './ui.js';
import type { AnyMessage, Channel, IceServerConfig, SignalMessage } from '../shared/protocol.js';

const STORAGE_KEY = 'looklook.host';

const els = {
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

const state = {
  roomId: null as string | null,
  hostKey: null as string | null,
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] as IceServerConfig[],
  signaling: null as Signaling | null,
  stream: null as MediaStream | null,
  mediaLink: null as PeerLink | null,
  voiceLink: null as PeerLink | null,
  cameraLink: null as PeerLink | null,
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
};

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

// ---------------------------------------------------------------- 采集

const allowAnySurface = new URLSearchParams(location.search).get('capture') === 'any';

const VIDEO_CONSTRAINTS: MediaTrackConstraints & { displaySurface?: string } = {
  frameRate: { ideal: 30, max: 30 },
  width: { ideal: 1920 },
  height: { ideal: 1080 },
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
    videoTrack.contentHint = 'motion';
    videoTrack.addEventListener('ended', () => stopCapture('你停止了共享'));
  } else {
    toast('没有拿到视频轨道');
  }

  // 这一步是整个应用最容易翻车的地方：看不到声音的原因可能完全不是代码问题
  state.sharedAudio?.dispose();
  state.sharedAudio = new AudioLevel(stream);
  state.silentSince = 0;
  applyCaptureDiagnosis(stream);

  if (state.peerOnline) openMediaLink();
}

function stopCapture(reason = '已停止共享'): void {
  state.signaling?.send({ type: 'bye', channel: 'media' });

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

  closeLink('media');
  resetMediaStats();
  if (reason) toast(reason);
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
    // 观众侧是 polite，房主侧不是 —— 冲突时总让步给观众，避免两边互相回滚
    polite: false,
    // 摄像头是画中画小窗，别让它抢走屏幕共享的码率
    videoBitrate: isCamera ? 1_200_000 : 8_000_000,
    videoFramerate: isCamera ? 24 : 30,
    send: sendSignal,
    onState: (s) => {
      if (channel === 'media') {
        els.statState.textContent = s;
        if (s === 'connected') setPill(els.peerPill, '对方已连接', 'ok');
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
      if (channel === 'media') renderMediaStats(stats);
    },
    onTrack: (stream) => {
      if (channel === 'camera') attachRemoteCamera(stream);
      else if (channel === 'voice') attachRemoteVoice(stream);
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

function attachRemoteVoice(stream: MediaStream): void {
  els.remoteVoice.srcObject = stream;
  els.remoteVoice.volume = hostVolume;
  void els.remoteVoice.play().catch(() => {
    /* 没有手势授权时会被拦；页面已经点过按钮，正常不会发生 */
  });
  state.remoteVoiceLevel?.dispose();
  state.remoteVoiceLevel = new AudioLevel(stream);
}

/**
 * 把本地已经打开的麦克风/摄像头同步到对端。
 *
 * 必须在 peerOnline 之后才能建链路 —— 早于对方上线就发起 offer，
 * 消息会被服务端直接丢掉（对端 socket 还不存在），之后不会自动补发。
 */
function resyncOutbound(): void {
  if (!state.peerOnline) return;

  const micTrack = state.mic.audioTrack;
  if (micTrack) ensureLink('voice').sendTrack(micTrack, new MediaStream([micTrack]));

  const cameraTrack = state.camera.videoTrack;
  if (cameraTrack) ensureLink('camera').sendTrack(cameraTrack, new MediaStream([cameraTrack]));
}

function openMediaLink(): void {
  if (!state.stream || !state.peerOnline) return;
  closeLink('media');

  const link = newLink('media');
  state.mediaLink = link;

  for (const track of state.stream.getTracks()) {
    link.addTrack(track, state.stream);
  }
  link.startStats();
  // addTrack 会触发 onnegotiationneeded，offer 自动发出去
}

/** 对端先发起的通道（比如对方先开麦/先开摄像头），按需建链路再应答 */
function ensureLink(channel: Channel): PeerLink {
  if (channel === 'voice') {
    if (!state.voiceLink) state.voiceLink = newLink('voice');
    return state.voiceLink;
  }
  if (channel === 'camera') {
    if (!state.cameraLink) state.cameraLink = newLink('camera');
    return state.cameraLink;
  }
  if (!state.mediaLink) state.mediaLink = newLink('media');
  return state.mediaLink;
}

function closeLink(channel: Channel): void {
  if (channel === 'media') {
    state.mediaLink?.close();
    state.mediaLink = null;
  } else if (channel === 'voice') {
    state.voiceLink?.close();
    state.voiceLink = null;
  } else {
    state.cameraLink?.close();
    state.cameraLink = null;
    els.pipRemote.srcObject = null;
    slotOf(els.pipRemote)?.classList.add('hidden');
    syncPipLayer();
  }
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
  if (stats.width && stats.height) els.statRes.textContent = `${stats.width}×${stats.height}`;
  if (stats.fps !== undefined) els.statFps.textContent = `${stats.fps} fps`;
  if (stats.rttMs !== undefined) els.statRtt.textContent = `${stats.rttMs} ms`;
  if (stats.lossPct !== undefined) els.statLoss.textContent = `${stats.lossPct.toFixed(1)}%`;
}

// ---------------------------------------------------------------- 信令

function connectSignaling(): void {
  if (!state.roomId || !state.hostKey) return;

  // 重新建房/换房间时必须先断旧连接，否则旧 socket 会一直挂着
  state.signaling?.close();
  closeLink('media');
  closeLink('voice');
  closeLink('camera');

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
    case 'hello':
      setPeerOnline(msg.peerOnline);
      break;

    case 'viewer-online':
      setPeerOnline(true);
      if (state.stream) openMediaLink();
      else toast('对方已进入房间，点「选择标签页并开始」');
      resyncOutbound();
      break;

    case 'viewer-offline':
      setPeerOnline(false);
      closeLink('media');
      closeLink('voice');
      closeLink('camera');
      resetMediaStats();
      break;

    case 'offer': {
      // 对端先发起的通道（比如对方先开麦/先开摄像头），我们按需建链路再应答
      const link = msg.channel === 'media' ? state.mediaLink : ensureLink(msg.channel);
      void link?.handleMessage(msg);
      break;
    }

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
        resetMediaStats();
        setPill(els.peerPill, '对方已停止观看', '');
      }
      break;

    default:
      break;
  }
}

function setPeerOnline(online: boolean): void {
  state.peerOnline = online;
  if (!online) setPill(els.peerPill, '对方离线', '');
  else if (state.mediaLink?.pc.connectionState === 'connected') setPill(els.peerPill, '对方已连接', 'ok');
  else setPill(els.peerPill, '对方在房间中', 'warn');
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
  await loadIceServers();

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
  els.micBtn.addEventListener('click', () => void toggleMic());
  els.cameraBtn.addEventListener('click', () => void toggleCamera());
  els.volumeSlider.addEventListener('input', () => applyVolume(Number(els.volumeSlider.value)));
  applyVolume(hostVolume);
  els.prCreate.addEventListener('click', () => void createPersistentRoom());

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
    document.body.classList.toggle('is-fullscreen', !!document.fullscreenElement);
  });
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
  });

  // 排查用的只读快照，刻意不暴露 hostKey
  window.looklookDebug = () => ({
    roomId: state.roomId,
    peerOnline: state.peerOnline,
    browser: state.capability.browser,
    canTabAudio: state.capability.canTabAudio,
    captureBlocked: state.captureBlocked,
    surface: state.stream?.getVideoTracks()[0]?.getSettings().displaySurface ?? null,
    audioTracks: state.stream?.getAudioTracks().length ?? 0,
    sharedLevel: state.sharedAudio?.sample() ?? 0,
    warning: state.warning,
    media: state.mediaLink?.pc.connectionState ?? null,
    voice: state.voiceLink?.pc.connectionState ?? null,
    voiceRecvAudio:
      state.voiceLink?.pc.getReceivers().filter((r) => r.track?.kind === 'audio' && r.track.readyState === 'live')
        .length ?? 0,
    micOpen: state.mic.isOpen,
    micMuted: state.mic.muted,
    micTrackEnabled: state.mic.audioTrack?.enabled ?? null,
    remoteVoicePaused: els.remoteVoice.paused,
    remoteVoiceLevel: state.remoteVoiceLevel?.sample() ?? 0,
    camera: state.cameraLink?.pc.connectionState ?? null,
    cameraOpen: state.camera.isOpen,
    cameraEnabled: state.camera.enabled,
    cameraLocalVideo: els.pipLocal.videoWidth,
    cameraRemoteVideo: els.pipRemote.videoWidth,
    cameraRecvVideo:
      state.cameraLink?.pc.getReceivers().filter((r) => r.track?.kind === 'video' && r.track.readyState === 'live')
        .length ?? 0,
  });
}

void init();
