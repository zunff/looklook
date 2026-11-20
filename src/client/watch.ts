/** 观众端：接收画面 + 双向语音 */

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
  fullscreen: must<HTMLButtonElement>('#fullscreen'),
};

const roomId = parseRoomId(location.pathname, location.search);

const state = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] as IceServerConfig[],
  signaling: null as Signaling | null,
  mediaLink: null as PeerLink | null,
  voiceLink: null as PeerLink | null,
  mic: new Mic(),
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

// ---------------------------------------------------------------- 通道

function sendSignal(msg: SignalMessage): void {
  state.signaling?.send(msg);
}

function newLink(channel: Channel): PeerLink {
  return new PeerLink({
    channel,
    iceServers: state.iceServers,
    // 观众是 polite 的一侧：发生协商冲突时让房主
    polite: true,
    send: sendSignal,
    onTrack: (stream) => {
      if (channel === 'media') {
        attachMedia(stream);
      } else {
        els.voice.srcObject = stream;
        void els.voice.play().catch(() => {
          /* 未获得手势授权时会被拦，等用户点一下 */
        });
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
      } else if (s === 'connected') {
        setPill(els.voicePill, '语音已连接', 'ok');
      } else if (s === 'failed') {
        setPill(els.voicePill, '语音连接失败', 'bad');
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
  if (!state.mediaLink) {
    state.mediaLink = newLink('media');
    state.mediaLink.startStats();
  }
  return state.mediaLink;
}

function closeLink(channel: Channel): void {
  if (channel === 'voice') {
    state.voiceLink?.close();
    state.voiceLink = null;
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
    const track = await state.mic.open();
    const link = ensureLink('voice');
    // 若已经协商过就换轨道，否则 addTrack 触发一次重协商
    const senders = link.pc.getSenders();
    if (senders.length === 0) link.addTrack(track, new MediaStream([track]));
    else await senders[0]?.replaceTrack(track);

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
      break;

    case 'host-offline':
      state.hostOnline = false;
      closeLink('media');
      closeLink('voice');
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
      const link = msg.channel === 'voice' ? state.voiceLink : state.mediaLink;
      void link?.handleMessage(msg);
      break;
    }

    case 'voice-state':
      setPill(els.voicePill, msg.on ? '对方正在说话' : '对方已静音', msg.on ? 'ok' : '');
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

  els.micBtn.addEventListener('click', () => void toggleMic());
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
  });
}

void init();
