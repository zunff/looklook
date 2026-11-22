import { AudioLevel } from '@/client/audio-level';
import { Camera } from '@/client/camera';
import { Mic } from '@/client/mic';
import { PeerLink } from '@/client/rtc';
import type { PeerStats } from '@/client/rtc';
import { setReceiverBuffer } from '@/client/playback-buffer';
import { Signaling } from '@/client/signaling';
import { cameraLabel, formatBitrate } from '@/client/ui';
import type { VideoQuality } from '@/client/video-quality';
import type { AnyMessage, Channel, IceServerConfig, PlaybackStateFields, SignalMessage } from '@/shared/protocol';
import {
  MAX_VIEWERS_PER_ROOM,
  PLAYBACK_UNAVAILABLE_MESSAGE,
  isPlaybackState,
  parseRoomId,
} from '@/shared/protocol';
import { toast } from '@/ui/toast';
import { getAccountSnapshot } from './account-store';
import { ChatStore } from './chat-store';
import type { Pill, PillKind } from './host-session';

const VOLUME_KEY = 'looklook.volume';
const PASS_KEY = 'looklook.pass.';
const VIEWER_ID_KEY = 'looklook.viewerId.';

export type OverlayKind =
  | 'password'
  | 'connecting'
  | 'waiting-host'
  | 'host-left'
  | 'host-stopped'
  | 'kicked'
  | 'full'
  | 'error'
  | 'tap-to-play'
  | null;

export interface ViewerOverlay {
  kind: OverlayKind;
  title: string;
  text: string;
  hint?: string;
  /** 密码遮罩用 */
  roomName?: string;
  canRetry?: boolean;
  action?: 'enter' | 'play';
}

interface RemoteCamera {
  stream: MediaStream;
  /** 有没有真的收到画面 */
  live: boolean;
  /**
   * 对端明确说的「摄像头开着没有」。
   *
   * 关摄像头时轨道不会 mute，只是改发黑帧 —— 于是 `unmute` 事件照样会来，
   * 光看它就会在角落摆一块纯黑的框。所以以这条消息为准：
   * 一旦说了「关」，后面再来多少帧都不算数。
   */
  desired: boolean | null;
  unwatch: () => void;
}

export interface ViewerSnapshot {
  roomId: string | null;
  hostOnline: boolean;
  status: Pill;
  voice: Pill;
  micOpen: boolean;
  micMuted: boolean;
  cameraOpen: boolean;
  cameraEnabled: boolean;
  /** 现在真的能看的远端摄像头（房主 / 其他观众），按「房主优先」排好 */
  remoteCameras: Array<{ id: string; label: string }>;
  /** 房主的语音流是否已经到达（驱动 <audio> 重新绑定，胶囊变化并不能代表这件事） */
  remoteVoiceReady: boolean;
  /** 现在能听到的远端语音（'host' + 其他观众），按「房主优先」排好 */
  voicePeers: string[];
  hasMedia: boolean;
  overlay: ViewerOverlay | null;
  playback: PlaybackStateFields & { pending: boolean };
  qualityInfo: string;
  sourceStatus: string;
  statsText: string;
  stableBuffer: boolean;
  volume: number;
  chatUnread: number;
  voiceBlocked: boolean;
  /** 麦克风发送增益，0–2 */
  micGain: number;
  /** 人声增强（高通/presence/噪声门/限幅） */
  micDsp: boolean;
}

function initial(): ViewerSnapshot {
  return {
    roomId: null,
    hostOnline: false,
    status: { text: '未连接', kind: '' },
    voice: { text: '语音未开启', kind: '' },
    micOpen: false,
    micMuted: false,
    cameraOpen: false,
    cameraEnabled: true,
    remoteCameras: [],
    remoteVoiceReady: false,
    voicePeers: [],
    hasMedia: false,
    overlay: {
      kind: 'connecting',
      title: '准备进入',
      text: '浏览器要求先点一下才允许带声音播放',
      hint: '',
      action: 'enter',
    },
    playback: {
      available: false,
      paused: null,
      reason: 'pending',
      message: '等待房主的源控制状态',
      at: Date.now(),
      pending: false,
    },
    qualityInfo: '',
    sourceStatus: '源控制：等待房主',
    statsText: '等待连接',
    stableBuffer: false,
    volume: 1,
    micGain: 1,
    micDsp: true,
    chatUnread: 0,
    voiceBlocked: false,
  };
}

/**
 * 观众端会话：收画面、双向语音、双向摄像头、源视频控制请求。
 * 和房主端一样，所有 WebRTC 逻辑都在这里，React 只负责画。
 */
export class ViewerSession {
  private snapshot: ViewerSnapshot = initial();
  private listeners = new Set<() => void>();

  private iceServers: IceServerConfig[] = [{ urls: 'stun:stun.l.google.com:19302' }];
  private signaling: Signaling | null = null;
  private mediaLink: PeerLink | null = null;
  private voiceLink: PeerLink | null = null;
  private cameraLink: PeerLink | null = null;
  private mic = new Mic();
  private camera = new Camera();
  private token: string | null = null;
  private started = false;
  private sourceWidth = 0;
  private sourceHeight = 0;
  private sentWidth = 0;
  private sentHeight = 0;
  private qualityLimitation = '';
  private playbackBufferMs = 0;
  private receiverBufferTouched = false;
  private playbackPendingTimer = 0;
  private sourceBadgeTimer = 0;

  chat: ChatStore | null = null;
  chatOpen = false;
  /**
   * 弹幕层是命令式 DOM（一帧一条，不适合进 React 快照），
   * 收到带 danmaku 标记的消息时通过这个回调交给页面去飘。
   */
  onDanmaku: ((text: string) => void) | null = null;

  mediaStream: MediaStream | null = null;
  /** 自己的观众 id，观众之间直连时用来决定谁让谁（perfect negotiation） */
  private viewerId: string | null = null;
  /** 远端摄像头：'host' 或别的观众的 viewerId —— 只放真的收到画面的 */
  private cameras = new Map<string, RemoteCamera>();
  /** 对方说过的摄像头开关状态（消息可能比轨道先到） */
  private cameraHints = new Map<string, boolean>();
  /** 观众 ↔ 观众 的摄像头直连（房主那条走 cameraLink） */
  private peerCameraLinks = new Map<string, PeerLink>();
  localCameraStream: MediaStream | null = null;
  /** 远端语音：'host' 或别的观众的 viewerId */
  private voices = new Map<string, MediaStream>();
  /** 上一次通知出去的语音流，用来发现「人没变但流换了」 */
  private lastVoiceStreams: Array<MediaStream | null> = [];
  /** 观众 ↔ 观众 的语音直连 */
  private peerVoiceLinks = new Map<string, PeerLink>();

  constructor(readonly roomId: string | null) {
    this.patch({ roomId });
    if (roomId) this.chat = new ChatStore(roomId);
    // 处理链被系统挂起/恢复时换回原始轨道，别让对方那边没声音
    this.mic.onOutboundChange = () => this.resyncOutbound();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): ViewerSnapshot => this.snapshot;

  private patch(next: Partial<ViewerSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...next };
    for (const listener of this.listeners) listener();
  }

  // ---------------------------------------------------------------- 启动

  async init(): Promise<void> {
    await this.loadIceServers();
    const volume = Number(localStorage.getItem(VOLUME_KEY) ?? '1');
    this.patch({ volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1 });
    this.patch({ micGain: this.mic.gain, micDsp: this.mic.dsp });

    if (!this.roomId) {
      this.showOverlay({
        kind: 'error',
        title: '房间码无效',
        text: '链接看起来不完整，请向房主要完整链接',
      });
      return;
    }

    let token: string | null = null;
    try {
      token = sessionStorage.getItem(`looklook.token.${this.roomId}`);
    } catch {
      token = null;
    }
    if (token) {
      this.token = token;
      this.start();
      return;
    }
    await this.checkPassword();
  }

  dispose(): void {
    this.send({ type: 'bye', channel: 'media' });
    this.mic.close();
    this.trackCamera('host', null);
    this.closeAllPeerCameras();
    this.closeAllPeerVoices();
    this.signaling?.close();
  }

  private async loadIceServers(): Promise<void> {
    try {
      const res = await fetch('/api/ice');
      const data = (await res.json()) as { iceServers?: IceServerConfig[] };
      if (Array.isArray(data.iceServers) && data.iceServers.length > 0) this.iceServers = data.iceServers;
    } catch {
      /* 默认 STUN */
    }
  }

  private start(): void {
    this.started = true;
    this.showOverlay({ kind: 'connecting', title: '正在连接', text: '等待房主的画面' });
    this.connect();
  }

  async enter(): Promise<void> {
    if (this.started) return;
    this.start();
  }

  private showOverlay(overlay: Omit<ViewerOverlay, 'kind'> & { kind: OverlayKind }): void {
    this.patch({ overlay: { ...overlay, hint: overlay.hint ?? '' } });
  }

  hideOverlay(): void {
    if (this.snapshot.overlay) this.patch({ overlay: null });
  }

  /**
   * 浏览器拦下自动播放时用：给用户一个真正的手势入口。
   * 移动端 Safari 不认「几秒前点过进入观看」这次手势，必须再点一下。
   */
  markTapToPlay(): void {
    // 密码/断线这类遮罩优先级更高，不要被播放提示顶掉
    const kind = this.snapshot.overlay?.kind;
    if (kind && kind !== 'connecting' && kind !== 'tap-to-play') return;
    this.showOverlay({
      kind: 'tap-to-play',
      title: '点一下开始播放',
      text: '浏览器拦住了自动播放，点下面这个按钮继续',
      action: 'play',
    });
  }

  // ---------------------------------------------------------------- 密码

  private async checkPassword(): Promise<void> {
    if (!this.roomId) return;
    let info: { needsPassword?: boolean; name?: string } | null = null;
    try {
      const res = await fetch(`/api/room/${this.roomId}`);
      if (res.status === 404) {
        this.showOverlay({
          kind: 'error',
          title: '房间不存在或已过期',
          text: '请向房主要一个新链接',
        });
        return;
      }
      info = (await res.json()) as { needsPassword?: boolean; name?: string };
    } catch {
      return; // 网络抖动就按无密码走
    }

    if (!info?.needsPassword) {
      this.showOverlay({
        kind: 'connecting',
        title: '准备进入',
        text: '房间码',
        action: 'enter',
        hint: '浏览器要求先有一次点击才允许带声音播放。',
      });
      return;
    }

    // 记住过密码就直接进
    const saved = localStorage.getItem(PASS_KEY + this.roomId);
    if (saved) {
      const token = await this.unlockWith(saved);
      if (token) {
        this.token = token;
        this.start();
        return;
      }
      localStorage.removeItem(PASS_KEY + this.roomId);
    }

    this.showOverlay({
      kind: 'password',
      title: info?.name ? `进入「${info.name}」` : '这是一个加密房间',
      text: '输入密码才能进入',
      roomName: info?.name,
    });
  }

  private async unlockWith(password: string): Promise<string | null> {
    try {
      const res = await fetch(`/api/room/${this.roomId}/unlock`, {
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

  /** @returns 是否成功 */
  async submitPassword(password: string, remember: boolean): Promise<boolean> {
    const token = await this.unlockWith(password);
    if (!token) return false;
    if (remember) localStorage.setItem(PASS_KEY + this.roomId, password);
    this.token = token;
    this.start();
    return true;
  }

  // ---------------------------------------------------------------- 信令

  private send(msg: SignalMessage): void {
    this.signaling?.send(msg);
  }

  private connect(): void {
    if (!this.roomId) return;
    this.signaling = new Signaling({
      roomId: this.roomId,
      role: 'viewer',
      token: this.token ?? undefined,
      viewerId: sessionStorage.getItem(VIEWER_ID_KEY + this.roomId) ?? undefined,
      onStatus: (text, kind) => this.patch({ status: { text, kind }, statsText: text }),
      onMessage: (msg) => this.handleMessage(msg),
      onClose: (code) => {
        if (code === 4004) {
          this.showOverlay({ kind: 'error', title: '房间不存在或已过期', text: '请向房主要一个新链接' });
        } else if (code === 4002) {
          this.showOverlay({
            kind: 'error',
            title: '这个观众位已在另一个页面打开',
            text: '你在另一个标签页里打开了同一个房间，这里已断开。',
            hint: '关掉那个页面后刷新本页即可重新接上。',
          });
        } else if (code === 4006) {
          this.teardownLinks();
          this.closeAllPeerCameras();
          this.closeAllPeerVoices();
          this.showOverlay({
            kind: 'kicked',
            title: '你已被移出房间',
            text: '房主把你移出了这个房间，页面不会自动重连。',
            hint: '如果需要继续观看，请让房主重新邀请你。',
          });
        } else if (code === 4005) {
          // 进入凭证过期（服务器重启过就会这样）：清掉旧 token，重新走一次密码流程
          try {
            sessionStorage.removeItem(`looklook.token.${this.roomId}`);
          } catch {
            /* 隐私模式忽略 */
          }
          this.token = null;
          this.started = false;
          void this.checkPassword();
        } else if (code === 4007) {
          this.teardownLinks();
          this.closeAllPeerCameras();
          this.closeAllPeerVoices();
          this.showOverlay({
            kind: 'full',
            title: '房间人数已满',
            text: `这个房间最多同时有 ${MAX_VIEWERS_PER_ROOM} 位观众。`,
            hint: '等有人离开后刷新页面再试。',
          });
        } else if (code >= 4000 && code < 4100) {
          // 其余致命断开不能把页面晾在「正在连接」上
          this.showOverlay({
            kind: 'error',
            title: '连接被服务端断开',
            text: `原因代码 ${code}，刷新页面或向房主要一个新的链接。`,
          });
        }
      },
    });
    this.signaling.connect();
  }

  private newLink(channel: Channel): PeerLink {
    const isCamera = channel === 'camera';
    return new PeerLink({
      channel,
      iceServers: this.iceServers,
      polite: true,
      videoBitrate: isCamera ? 1_200_000 : 8_000_000,
      videoFramerate: isCamera ? 24 : 30,
      send: (msg) => this.send(msg),
      onTrack: (stream) => {
        if (channel === 'media') {
          this.mediaStream = stream;
          this.applyBuffer();
          this.patch({ hasMedia: true });
          this.hideOverlay();
        } else if (channel === 'camera') {
          this.trackCamera('host', stream);
        } else {
          this.voices.set('host', stream);
          this.syncVoices();
          this.patch({ voiceBlocked: false });
        }
      },
      onState: (state) => {
        if (channel === 'media') {
          if (state === 'connecting') this.setStatus('连接中', 'warn');
          else if (state === 'connected') this.setStatus('已连接', 'ok');
          else if (state === 'disconnected') this.setStatus('连接不稳定', 'warn');
          else if (state === 'failed') {
            // 弹幕正常、画面却一直不通，基本就是两端都在对称 NAT 后面、又连不上中继
            this.setStatus('连接失败', 'bad');
            if (!this.snapshot.qualityInfo.includes('直连打不通')) {
              this.patch({
                qualityInfo: `${this.snapshot.qualityInfo}\n直连打不通。跨省 / 跨运营商的对称 NAT 需要 TURN 中继，确认服务器的 3478 与 49160-49200 端口对外放行。`,
              });
            }
            this.send({ type: 'renegotiate', channel: 'media' });
          }
        } else if (channel === 'voice') {
          if (state === 'connected') this.patch({ voice: { text: '语音已连接', kind: 'ok' } });
          else if (state === 'failed') this.patch({ voice: { text: '语音连接失败', kind: 'bad' } });
        }
      },
      onStats: (stats) => {
        if (channel === 'media') this.renderStats(stats);
      },
    });
  }

  private setStatus(text: string, kind: PillKind): void {
    this.patch({ status: { text, kind }, statsText: text });
  }

  /**
   * 观众之间的摄像头直连。
   *
   * 两个人的 id 大小关系决定谁是 polite —— 两边算出来的结果必须相反，
   * 否则同时开摄像头时会撞 offer。
   */
  private syncVoices(): void {
    const ids = [...this.voices.keys()].sort((a, b) =>
      a === 'host' ? -1 : b === 'host' ? 1 : a.localeCompare(b),
    );
    const current = this.snapshot.voicePeers;
    const same = current.length === ids.length && current.every((id, i) => id === ids[i]);
    // 人没变、流对象换了（重连、换链路）也得通知一次：
    // 页面那边只按 voicePeers 这个数组算 sources，不通知就一直在播已经死掉的流
    const streams = ids.map((id) => this.voices.get(id) ?? null);
    const streamsSame =
      streams.length === this.lastVoiceStreams.length &&
      streams.every((stream, i) => stream === this.lastVoiceStreams[i]);
    if (same && streamsSame) return;
    this.lastVoiceStreams = streams;
    this.patch({ voicePeers: [...ids], remoteVoiceReady: this.voices.has('host') });
  }

  voiceStreamOf(id: string): MediaStream | null {
    return this.voices.get(id) ?? null;
  }

  /**
   * 一行诊断：「对面在说话但这边没声音」到底是没收到、还是收到了播不出来。
   * 收没收到看这里，播没播看 `VolumeGain.describe()`。
   */
  voiceReport(): string {
    const link = this.voiceLink ? this.voiceLink.pc.connectionState : '未建';
    const received =
      this.voices.size === 0
        ? '一路都没收到'
        : [...this.voices]
            .map(([id, stream]) => {
              const track = stream.getAudioTracks()[0];
              if (!track) return `${id}:无音轨`;
              return `${id}:${track.readyState}${track.muted ? '/静音中' : ''}`;
            })
            .join(' ');
    return `语音链路：${link} · 远端语音 ${received}`;
  }

  /** 画面流里到底有没有音频轨（共享标签页时勾没勾「同时分享音频」） */
  mediaReport(): string {
    const stream = this.mediaStream;
    if (!stream) return '画面：未收到';
    return `画面：视频 ${stream.getVideoTracks().length} 路 · 音频 ${stream.getAudioTracks().length} 路`;
  }

  /** 观众之间的语音直连：规则和摄像头那条一样，只是通道换成 voice */
  private ensurePeerVoice(peerId: string): PeerLink {
    const existing = this.peerVoiceLinks.get(peerId);
    if (existing) return existing;

    const link = new PeerLink({
      channel: 'voice',
      iceServers: this.iceServers,
      polite: (this.viewerId ?? '') > peerId,
      send: (msg) => this.signaling?.send({ ...msg, to: peerId }),
      onTrack: (stream) => {
        this.voices.set(peerId, stream);
        this.syncVoices();
        this.patch({ voiceBlocked: false });
      },
    });
    this.peerVoiceLinks.set(peerId, link);
    return link;
  }

  private closePeerVoice(peerId: string): void {
    this.peerVoiceLinks.get(peerId)?.close();
    this.peerVoiceLinks.delete(peerId);
    if (this.voices.delete(peerId)) this.syncVoices();
  }

  private closeAllPeerVoices(): void {
    for (const peerId of [...this.peerVoiceLinks.keys()]) this.closePeerVoice(peerId);
  }

  private ensurePeerCamera(peerId: string): PeerLink {
    const existing = this.peerCameraLinks.get(peerId);
    if (existing) return existing;

    const link = new PeerLink({
      channel: 'camera',
      iceServers: this.iceServers,
      polite: (this.viewerId ?? '') > peerId,
      // 观众之间的这条路只传小窗，压得比房主那条还低
      videoBitrate: 700_000,
      videoFramerate: 20,
      send: (msg) => this.signaling?.send({ ...msg, to: peerId }),
      onTrack: (stream) => this.trackCamera(peerId, stream),
    });
    this.peerCameraLinks.set(peerId, link);
    return link;
  }

  private closePeerCamera(peerId: string): void {
    this.peerCameraLinks.get(peerId)?.close();
    this.peerCameraLinks.delete(peerId);
    this.trackCamera(peerId, null);
  }

  private closeAllPeerCameras(): void {
    for (const peerId of [...this.peerCameraLinks.keys()]) this.closePeerCamera(peerId);
  }

  private ensureLink(channel: Channel): PeerLink {
    if (channel === 'voice') {
      if (!this.voiceLink) this.voiceLink = this.newLink('voice');
      return this.voiceLink;
    }
    if (channel === 'camera') {
      if (!this.cameraLink) this.cameraLink = this.newLink('camera');
      return this.cameraLink;
    }
    if (!this.mediaLink) {
      this.mediaLink = this.newLink('media');
      this.mediaLink.startStats();
    }
    return this.mediaLink;
  }

  /**
   * 远端摄像头轨道「存在」不等于「有画面」：
   *   - 对端根本没开摄像头时，协商出来的接收轨道照样在（Safari 上就是一个一直黑着
   *     的 video），以前会在角落留个黑框，得手动点 ×；
   *   - 对端页面挂起 / 关页面 / 链路抖动时，`camera-state` 这条消息根本发不出来。
   * 所以默认当它是关的，只有真的收到帧（track 触发 unmute）或对方明确说「开了」
   * （`camera-state {on:true}`）才进列表；mute / ended 立刻移走。
   *
   * id：'host' 是房主，其余是别的观众的 viewerId。
   */
  private trackCamera(id: string, stream: MediaStream | null): void {
    this.cameras.get(id)?.unwatch();
    this.cameras.delete(id);
    if (!stream) {
      this.syncCameras();
      return;
    }

    const track = stream.getVideoTracks()[0];
    // 消息常常比轨道先到（对方先发 camera-state，再挂上流），所以记下来
    const desired = this.cameraHints.get(id) ?? null;
    const entry: RemoteCamera = {
      stream,
      live: desired === true,
      desired,
      unwatch: () => {},
    };
    const setLive = (live: boolean): void => {
      // 对方说了「摄像头关了」就别再被「有帧到达」翻回来（关着也照样发黑帧）
      if (entry.desired === false) return;
      if (entry.live === live) return;
      entry.live = live;
      this.syncCameras();
    };
    const onUnmute = (): void => setLive(true);
    const onMute = (): void => setLive(false);
    const onEnded = (): void => this.trackCamera(id, null);

    track?.addEventListener('unmute', onUnmute);
    track?.addEventListener('mute', onMute);
    track?.addEventListener('ended', onEnded);
    entry.unwatch = () => {
      track?.removeEventListener('unmute', onUnmute);
      track?.removeEventListener('mute', onMute);
      track?.removeEventListener('ended', onEnded);
    };

    this.cameras.set(id, entry);
    this.syncCameras();
  }

  /** 对方发来 camera-state：即使轨道还没到也先记着，等轨道来了再按这个判定 */
  private markCameraState(id: string, on: boolean): void {
    this.cameraHints.set(id, on);
    const entry = this.cameras.get(id);
    if (!entry) return;
    entry.desired = on;
    if (entry.live === on) return;
    // 关摄像头时远端轨道不会变成 muted（只是发黑帧），只能靠这条消息收窗
    entry.live = on;
    this.syncCameras();
  }

  private syncCameras(): void {
    const list = [...this.cameras.entries()]
      .filter(([, entry]) => entry.live)
      .map(([id]) => ({ id, label: cameraLabel(id) }))
      // 房主永远排第一，其余按 id 稳定排序
      .sort((a, b) => (a.id === 'host' ? -1 : b.id === 'host' ? 1 : a.id.localeCompare(b.id)));
    const current = this.snapshot.remoteCameras;
    const same =
      current.length === list.length &&
      current.every((item, i) => item.id === list[i]?.id && item.label === list[i]?.label);
    if (!same) this.patch({ remoteCameras: list });
  }

  /** 页面拿流用这个：没在列表里的、或者没收到画面的都返回 null */
  remoteCameraStreamOf(id: string): MediaStream | null {
    const entry = this.cameras.get(id);
    return entry && entry.live ? entry.stream : null;
  }


  private resyncOutbound(): void {
    const micTrack = this.mic.outboundTrack;
    const cameraTrack = this.camera.videoTrack;

    if (this.snapshot.hostOnline) {
      if (micTrack) this.ensureLink('voice').sendTrack(micTrack, new MediaStream([micTrack]));
      if (cameraTrack) this.ensureLink('camera').sendTrack(cameraTrack, new MediaStream([cameraTrack]));
    }

    // 观众之间：麦克风和摄像头都要发给其他观众（房主不在线时同样有效）
    if (micTrack) {
      for (const peerId of this.peerVoiceLinks.keys()) {
        this.ensurePeerVoice(peerId).sendTrack(micTrack, new MediaStream([micTrack]));
      }
    }
    if (cameraTrack) {
      for (const peerId of this.peerCameraLinks.keys()) {
        this.ensurePeerCamera(peerId).sendTrack(cameraTrack, new MediaStream([cameraTrack]));
      }
    }
  }

  /** 摄像头开关要同时告诉房主和其他观众：小窗是按这条消息决定显不显示的 */
  private sendCameraState(on: boolean): void {
    this.send({ type: 'camera-state', on });
    for (const peerId of this.peerCameraLinks.keys()) {
      this.signaling?.send({ type: 'camera-state', on, to: peerId });
    }
  }

  private closeLink(channel: Channel): void {
    if (channel === 'voice') {
      this.voiceLink?.close();
      this.voiceLink = null;
      this.voices.delete('host');
      this.syncVoices();
    } else if (channel === 'camera') {
      this.cameraLink?.close();
      this.cameraLink = null;
      this.trackCamera('host', null);
    } else {
      this.mediaLink?.close();
      this.mediaLink = null;
      this.mediaStream = null;
      this.patch({ hasMedia: false });
    }
  }

  private teardownLinks(): void {
    this.closeLink('media');
    this.closeLink('voice');
    this.closeLink('camera');
  }

  // ---------------------------------------------------------------- 播放缓冲

  private applyBuffer(): void {
    const receivers =
      this.mediaLink?.pc.getReceivers().filter((receiver) => receiver.track.readyState === 'live') ?? [];
    if (!this.playbackBufferMs && !this.receiverBufferTouched) {
      this.patch({ stableBuffer: false });
      return;
    }
    const supported = receivers.map((receiver) => setReceiverBuffer(receiver, this.playbackBufferMs));
    if (supported.some(Boolean)) this.receiverBufferTouched = true;
    const allSupported = supported.length > 0 && supported.every(Boolean);
    if (!allSupported && this.playbackBufferMs) {
      for (const receiver of receivers) setReceiverBuffer(receiver, 0);
      this.playbackBufferMs = 0;
    }
    this.patch({ stableBuffer: allSupported && this.playbackBufferMs > 0 });
    if (!allSupported) toast('当前浏览器不支持缓冲目标设置，使用自动缓冲');
  }

  toggleBuffer(): void {
    this.playbackBufferMs = this.playbackBufferMs > 0 ? 0 : 1000;
    const supported = (() => {
      const receivers =
        this.mediaLink?.pc.getReceivers().filter((receiver) => receiver.track.readyState === 'live') ?? [];
      const results = receivers.map((receiver) => setReceiverBuffer(receiver, this.playbackBufferMs));
      if (results.some(Boolean)) this.receiverBufferTouched = true;
      const ok = results.length > 0 && results.every(Boolean);
      if (!ok && this.playbackBufferMs) {
        for (const receiver of receivers) setReceiverBuffer(receiver, 0);
        this.playbackBufferMs = 0;
      }
      return ok;
    })();
    this.patch({ stableBuffer: supported && this.playbackBufferMs > 0 });
    toast(
      supported
        ? this.playbackBufferMs
          ? '平稳模式：缓冲目标约 1 秒'
          : '已切换实时模式，可点⟳追赶最新画面'
        : '当前浏览器不支持缓冲目标设置，保持自动缓冲',
    );
  }

  /** 让播放器重新挂载视频源，尽量甩掉积累的延迟 */
  async catchUpToLive(video: HTMLVideoElement | null): Promise<void> {
    if (!video || !(video.srcObject instanceof MediaStream)) {
      toast('收到房主画面后才能同步');
      return;
    }
    this.playbackBufferMs = 0;
    this.applyBuffer();
    const stream = video.srcObject;
    video.srcObject = null;
    video.srcObject = stream;
    try {
      await video.play();
      toast('已切回实时模式，正在追赶最新画面');
    } catch {
      this.showOverlay({
        kind: 'tap-to-play',
        title: '点击继续播放',
        text: '同步后需要点一下恢复播放',
        action: 'play',
      });
    }
  }

  // ---------------------------------------------------------------- 源视频

  private markPlaybackUnavailable(message: string): void {
    window.clearTimeout(this.playbackPendingTimer);
    this.patch({
      playback: {
        available: false,
        paused: null,
        reason: 'unavailable',
        message,
        at: Date.now(),
        pending: false,
      },
      sourceStatus: `源控制：${message}`,
    });
  }

  requestSourcePlayback(): void {
    const playback = this.snapshot.playback;
    if (playback.pending) return;

    if (!playback.available) {
      toast(playback.message ?? PLAYBACK_UNAVAILABLE_MESSAGE, 6000);
      return;
    }

    const action = playback.paused === true ? 'play' : playback.paused === false ? 'pause' : 'toggle';
    this.send({ type: 'playback-command', action });
    this.patch({ playback: { ...playback, pending: true } });
    window.clearTimeout(this.playbackPendingTimer);
    this.playbackPendingTimer = window.setTimeout(() => {
      this.patch({ playback: { ...this.snapshot.playback, pending: false } });
      toast('房主端没有确认源视频状态，请稍后再试', 5000);
    }, 6000);
  }

  // ---------------------------------------------------------------- 麦克风 / 摄像头

  async toggleMic(): Promise<void> {
    if (typeof navigator.mediaDevices?.getUserMedia !== 'function') {
      toast('当前浏览器不支持麦克风采集（需要 https）');
      return;
    }
    if (this.mic.isOpen) {
      this.mic.setMuted(!this.mic.muted);
      this.send({ type: 'voice-state', on: !this.mic.muted });
      this.patch({ micOpen: true, micMuted: this.mic.muted });
      return;
    }
    try {
      await this.mic.open();
      this.resyncOutbound();
      this.send({ type: 'voice-state', on: true });
      this.patch({ micOpen: true, micMuted: false });
      toast('已开麦 —— 建议戴耳机，否则对方会听到回声');
    } catch (err) {
      toast(`麦克风打开失败：${(err as Error).message}`);
    }
  }

  async toggleCamera(): Promise<void> {
    if (typeof navigator.mediaDevices?.getUserMedia !== 'function') {
      toast('当前浏览器不支持摄像头采集（需要 https）');
      return;
    }
    if (this.camera.isOpen) {
      const next = !this.camera.enabled;
      this.camera.setEnabled(next);
      this.sendCameraState(next);
      this.patch({ cameraEnabled: next });
      return;
    }
    try {
      const track = await this.camera.open();
      this.localCameraStream = new MediaStream([track]);
      this.resyncOutbound();
      this.sendCameraState(true);
      this.patch({ cameraOpen: true, cameraEnabled: true });
    } catch (err) {
      toast(`摄像头打开失败：${(err as Error).message}`);
    }
  }

  setVolume(value: number): void {
    const volume = Math.min(1, Math.max(0, value));
    localStorage.setItem(VOLUME_KEY, String(volume));
    this.patch({ volume });
  }

  /** 调「我说话的响声」，持久化，下次进来还是这个值 */
  setMicGain(value: number): void {
    this.mic.setGain(value);
    this.patch({ micGain: this.mic.gain });
  }

  /** 人声增强：高通 + presence + 噪声门 + 限幅 */
  setMicDsp(enabled: boolean): void {
    void this.mic.setDsp(enabled).then(() => {
      // 换了新的处理轨道，必须重新挂到 sender 上，否则对面还听旧的那条
      this.resyncOutbound();
      this.patch({ micDsp: this.mic.dsp });
    });
  }

  markVoicePlayable(): void {
    if (this.snapshot.voiceBlocked) this.patch({ voiceBlocked: false });
  }

  /** 浏览器拦下了语音自动播放：页面上给个按钮让用户点一下 */
  markVoiceBlocked(): void {
    if (!this.snapshot.voiceBlocked) this.patch({ voiceBlocked: true });
  }

  // ---------------------------------------------------------------- 聊天

  /** 自己名字：登录了用账号名，没登录按角色给默认值（服务端也会盖一遍） */
  private selfName(): string {
    return getAccountSnapshot()?.user?.username ?? '游客';
  }

  sendChat(text: string, asDanmaku: boolean): boolean {
    if (!(this.signaling?.isOpen && this.snapshot.hostOnline)) {
      toast('对方不在线，消息没发出去，输入已保留');
      return false;
    }
    const message = this.chat?.add(text, this.selfName());
    if (!message) return false;
    this.send({ type: 'chat', text: message.text, at: message.at, danmaku: asDanmaku });
    return true;
  }

  markChatRead(): void {
    if (this.snapshot.chatUnread !== 0) this.patch({ chatUnread: 0 });
  }

  // ---------------------------------------------------------------- 消息

  private renderStats(stats: PeerStats): void {
    this.sentWidth = stats.width ?? this.sentWidth;
    this.sentHeight = stats.height ?? this.sentHeight;
    this.renderQualityInfo();
    const parts = [this.playbackBufferMs ? '稳定' : '实时'];
    if (stats.width && stats.height) parts.push(`${stats.width}×${stats.height}`);
    if (stats.fps !== undefined) parts.push(`${Math.round(stats.fps)}fps`);
    if (stats.inBitrateBps !== undefined) parts.push(formatBitrate(stats.inBitrateBps));
    if (stats.lossPct !== undefined && stats.lossPct > 1) parts.push(`丢包 ${stats.lossPct.toFixed(1)}%`);
    if (stats.path) parts.push(stats.path);
    this.patch({ statsText: parts.join(' · ') });
  }

  private renderQualityInfo(): void {
    const parts = [
      `房主采集：${this.sourceWidth && this.sourceHeight ? `${this.sourceWidth}×${this.sourceHeight}` : '等待数据'}`,
      `编码发送：${this.sentWidth && this.sentHeight ? `${this.sentWidth}×${this.sentHeight}` : '等待数据'}`,
    ];
    if (this.qualityLimitation === 'bandwidth') parts.push('发送端正在受网络带宽限制。');
    if (this.qualityLimitation === 'cpu') parts.push('发送端正在受编码性能限制。');
    this.patch({ qualityInfo: parts.join('\n') });
  }

  private handleMessage(msg: AnyMessage): void {
    switch (msg.type) {
      case 'hello':
        if (msg.role === 'viewer' && this.roomId) {
          sessionStorage.setItem(VIEWER_ID_KEY + this.roomId, msg.viewerId);
          this.signaling?.setViewerId(msg.viewerId);
          this.viewerId = msg.viewerId;
          // 先进房间的人：把已经在房间里的观众一次性建好直连
          for (const peer of msg.peers ?? []) {
            if (peer.viewerId === msg.viewerId) continue;
            this.ensurePeerCamera(peer.viewerId);
            this.ensurePeerVoice(peer.viewerId);
          }
          // 我可能先开着摄像头，新认识的人也要收到
          this.resyncOutbound();
        }
        this.send({ type: 'quality-request', quality: 'auto' });
        this.patch({ hostOnline: msg.peerOnline });
        if (msg.peerOnline) {
          this.setStatus('等待画面', 'warn');
          this.hideOverlay();
          this.resyncOutbound();
          if (this.mic.isOpen) this.send({ type: 'voice-state', on: !this.mic.muted });
          if (this.camera.isOpen) this.sendCameraState(this.camera.enabled);
        } else {
          this.markPlaybackUnavailable('房主还没开播，源控制暂不可用');
          this.showOverlay({
            kind: 'waiting-host',
            title: '房主还没开播',
            text: '房间存在，等房主开始共享后画面会自动出现',
            hint: '这个页面会保持连接，不用刷新。',
          });
        }
        break;

      case 'quality-state':
        this.sourceWidth = msg.sourceWidth;
        this.sourceHeight = msg.sourceHeight;
        if (msg.sentWidth) this.sentWidth = msg.sentWidth;
        if (msg.sentHeight) this.sentHeight = msg.sentHeight;
        this.qualityLimitation = msg.limitation ?? '';
        this.renderQualityInfo();
        break;

      case 'playback-state':
        if (!isPlaybackState(msg)) break;
        window.clearTimeout(this.playbackPendingTimer);
        this.patch({
          playback: {
            available: msg.available,
            paused: msg.paused,
            reason: msg.reason,
            ...(msg.message ? { message: msg.message } : {}),
            at: msg.at,
            pending: false,
          },
          sourceStatus: msg.available
            ? msg.paused
              ? '源控制：源视频已暂停'
              : '源控制：源视频播放中'
            : `源控制：${msg.message ?? PLAYBACK_UNAVAILABLE_MESSAGE}`,
        });
        break;

      case 'host-online':
        this.send({ type: 'quality-request', quality: 'auto' });
        this.patch({ hostOnline: true });
        this.hideOverlay();
        this.resyncOutbound();
        // 房主刚上线（比如刷新过），把它需要知道的我的状态补一遍
        if (this.mic.isOpen) this.send({ type: 'voice-state', on: !this.mic.muted });
        if (this.camera.isOpen) this.sendCameraState(this.camera.enabled);
        break;

      case 'viewer-online':
        if (msg.viewerId !== this.viewerId) {
          // 对方可能是断线重连（同一个 id、新连接），旧链路已经废了，重建
          this.closePeerCamera(msg.viewerId);
          this.closePeerVoice(msg.viewerId);
          this.ensurePeerCamera(msg.viewerId);
          this.ensurePeerVoice(msg.viewerId);
          this.resyncOutbound();
        }
        break;

      case 'viewer-offline':
        this.closePeerCamera(msg.viewerId);
        this.closePeerVoice(msg.viewerId);
        break;

      case 'host-offline':
        this.patch({ hostOnline: false });
        this.teardownLinks();
        this.setStatus('房主离线', 'bad');
        this.markPlaybackUnavailable('房主离线，源控制暂不可用');
        this.showOverlay({
          kind: 'host-left',
          title: '房主已离开',
          text: '房间还在，等房主重新开播就会自动恢复',
          hint: '页面会保持连接，不需要刷新。',
        });
        break;

      case 'viewer-kicked':
        this.patch({ hostOnline: false });
        this.teardownLinks();
        this.closeAllPeerCameras();
        this.setStatus('已被移出房间', 'bad');
        this.markPlaybackUnavailable('已离开房间，源控制不可用');
        this.signaling?.close();
        this.showOverlay({
          kind: 'kicked',
          title: '你已被移出房间',
          text: '房主把你移出了这个房间，页面不会自动重连。',
          hint: '如果需要继续观看，请让房主重新邀请你。',
        });
        break;

      case 'offer': {
        // 带 from 的是别的观众发来的（观众之间直连），其余是房主
        if (msg.from) {
          const link = msg.channel === 'voice' ? this.ensurePeerVoice(msg.from) : this.ensurePeerCamera(msg.from);
          void link.handleMessage(msg);
        } else {
          void this.ensureLink(msg.channel).handleMessage(msg);
        }
        break;
      }

      case 'answer':
      case 'ice':
      case 'renegotiate': {
        if (msg.from) {
          const link = msg.channel === 'voice' ? this.peerVoiceLinks.get(msg.from) : this.peerCameraLinks.get(msg.from);
          void link?.handleMessage(msg);
          break;
        }
        const link =
          msg.channel === 'voice' ? this.voiceLink : msg.channel === 'camera' ? this.cameraLink : this.mediaLink;
        void link?.handleMessage(msg);
        break;
      }

      case 'voice-state':
        this.patch({
          voice: msg.on
            ? { text: '对方正在说话', kind: 'ok' }
            : { text: '对方已静音', kind: '' },
        });
        break;

      case 'camera-state':
        this.markCameraState(msg.from ?? 'host', msg.on);
        break;

      case 'chat': {
        const message = this.chat?.receive(msg.text, msg.at, msg.name);
        if (message && !this.chatOpen) this.patch({ chatUnread: this.snapshot.chatUnread + 1 });
        if (message && msg.danmaku) this.onDanmaku?.(message.text);
        break;
      }

      case 'bye':
        if (!msg.channel || msg.channel === 'media') {
          this.closeLink('media');
          this.setStatus('房主已停止共享', '');
          this.markPlaybackUnavailable('房主已停止共享，源控制暂不可用');
          this.showOverlay({
            kind: 'host-stopped',
            title: '房主已停止共享',
            text: '房间还在，等房主重新开始共享，画面会自动恢复',
            hint: '页面会保持连接，不需要刷新。',
          });
        }
        break;

      default:
        break;
    }
  }

  /** 供 UI 判断新消息/红点用的抖动清理 */
  disposeTimers(): void {
    window.clearTimeout(this.playbackPendingTimer);
    window.clearTimeout(this.sourceBadgeTimer);
  }
}