import { AudioLevel } from '@/client/audio-level';
import { Camera } from '@/client/camera';
import { Mic } from '@/client/mic';
import { PeerLink, mediaBitrateForViewers } from '@/client/rtc';
import type { PeerStats } from '@/client/rtc';
import { Signaling } from '@/client/signaling';
import { SourceControlClient } from '@/client/source-control';
import type { SourceControlState } from '@/client/source-control';
import { describeSilence, detectCaptureCapability, diagnoseCapture } from '@/client/capture-audio';
import type { CaptureProblem } from '@/client/capture-audio';
import { cameraLabel, formatBitrate } from '@/client/ui';
import { isVideoQuality } from '@/client/video-quality';
import type { VideoQuality } from '@/client/video-quality';
import type { AnyMessage, Channel, IceServerConfig, PlaybackAction, SignalMessage, ViewerInfo } from '@/shared/protocol';
import { MAX_VIEWERS_PER_ROOM, PLAYBACK_UNAVAILABLE_MESSAGE, isPlaybackCommand } from '@/shared/protocol';
import { toast } from '@/ui/toast';
import { getAccountSnapshot } from './account-store';
import { ChatStore } from './chat-store';

export type PillKind = '' | 'ok' | 'warn' | 'bad';
export interface Pill {
  text: string;
  kind: PillKind;
}

const STORAGE_KEY = 'looklook.host';
const VOLUME_KEY = 'looklook.volume';

interface RemoteCamera {
  stream: MediaStream;
  /** 有没有真的收到画面 */
  live: boolean;
  /**
   * 对方明确说的「摄像头开着没有」。关摄像头只是改发黑帧、轨道不会 mute，
   * 所以以这条消息为准，别被后面的 unmute 翻回来。
   */
  desired: boolean | null;
  /** 最近一次变「开」的时间，多观众时用来决定先给谁 */
  since: number;
  unwatch: () => void;
}

export interface HostSnapshot {
  roomId: string | null;
  watchUrl: string | null;
  viewers: ViewerInfo[];
  maxViewers: number;
  ws: Pill;
  peer: Pill;
  voice: Pill;
  source: Pill;
  micOpen: boolean;
  micMuted: boolean;
  cameraOpen: boolean;
  cameraEnabled: boolean;
  /** 对方摄像头的真实状态（是否在推流 / 是否被对方关掉） */
  /** 现在真的能看的观众摄像头，按「最近开的那位在前」排好 */
  remoteCameras: Array<{ id: string; label: string }>;
  /** 对方语音流是否已挂上（驱动 <audio> 重新绑定） */
  remoteVoiceReady: boolean;
  /** 现在能听到的观众语音（viewerId 列表） */
  voicePeers: string[];
  capturing: boolean;
  captureBlocked: { title: string; body: string } | null;
  warning: { title: string; body: string } | null;
  quality: VideoQuality;
  bitrate: number;
  qualityStatus: string;
  stats: {
    state: string;
    bitrate: string;
    resolution: string;
    fps: string;
    rtt: string;
    loss: string;
  };
  sourceAvailable: boolean;
  sourcePaused: boolean | null;
  sourcePending: boolean;
  sourceTitle: string;
  chatUnread: number;
  volume: number;
  /** 麦克风发送增益，0–2 */
  micGain: number;
  /** 人声增强（高通/presence/噪声门/限幅） */
  micDsp: boolean;
}

interface ViewerLinks {
  media: PeerLink | null;
  voice: PeerLink | null;
  camera: PeerLink | null;
}

function initialSnapshot(): HostSnapshot {
  return {
    roomId: null,
    watchUrl: null,
    viewers: [],
    maxViewers: MAX_VIEWERS_PER_ROOM,
    ws: { text: '信令未连接', kind: '' },
    peer: { text: '对方离线', kind: '' },
    voice: { text: '语音未开启', kind: '' },
    source: { text: '源控制未连接', kind: '' },
    micOpen: false,
    micMuted: false,
    cameraOpen: false,
    cameraEnabled: true,
    remoteCameras: [],
    remoteVoiceReady: false,
    voicePeers: [],
    capturing: false,
    captureBlocked: null,
    warning: null,
    quality: 'auto',
    bitrate: 0,
    qualityStatus: '按房间记住，改完立即生效。',
    stats: { state: '—', bitrate: '—', resolution: '—', fps: '—', rtt: '—', loss: '—' },
    sourceAvailable: false,
    sourcePaused: null,
    sourcePending: false,
    sourceTitle: PLAYBACK_UNAVAILABLE_MESSAGE,
    chatUnread: 0,
    volume: 1,
    micGain: 1,
    micDsp: true,
  };
}

/**
 * 房主端会话：所有 WebRTC / 信令 / 采集逻辑都收在这里，跟 React 无关。
 * 页面用 useHostSession() 订阅状态，只会拿到不可变快照。
 */
export class HostSession {
  private snapshot: HostSnapshot = initialSnapshot();
  private listeners = new Set<() => void>();

  private hostKey: string | null = null;
  private iceServers: IceServerConfig[] = [{ urls: 'stun:stun.l.google.com:19302' }];
  private signaling: Signaling | null = null;
  private stream: MediaStream | null = null;
  private viewerLinks = new Map<string, ViewerLinks>();
  private mic = new Mic();
  private camera = new Camera();
  private sharedAudio: AudioLevel | null = null;
  private warning: CaptureProblem | null = null;
  private silentSince = 0;
  private lastVideoTime = -1;
  private capability = detectCaptureCapability();
  private sourceControl: SourceControlClient | null = null;
  private sourceState: SourceControlState = {
    available: false,
    paused: null,
    reason: 'pending',
    message: '正在检测源控制扩展…',
    at: Date.now(),
    connected: false,
  };
  private sourcePending = false;
  private sourcePendingTimer = 0;
  private lastViewerSourceAt = 0;
  private lastPlaybackBroadcastKey = '';
  private qualityUpdate: Promise<void> = Promise.resolve();



  chat: ChatStore | null = null;
  chatOpen = false;
  /** 收到带 danmaku 标记的消息时交给页面飘屏（弹幕层是命令式 DOM） */
  onDanmaku: ((text: string) => void) | null = null;

  /** 交给 <video> / <audio> 直接挂载的对象 */
  captureStream: MediaStream | null = null;
  cameraStream: MediaStream | null = null;
  /** 观众摄像头：viewerId → 流（只放真的收到画面的） */
  private cameras = new Map<string, RemoteCamera>();
  /** 观众说过的摄像头开关状态（消息可能比轨道先到） */
  private cameraHints = new Map<string, boolean>();
  /** 观众语音：viewerId → 流（可能同时有好几个人在说） */
  private voices = new Map<string, MediaStream>();
  /** 上一次通知出去的语音流，用来发现「人没变但流换了」 */
  private lastVoiceStreams: Array<MediaStream | null> = [];

  // ---------------------------------------------------------------- 订阅

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): HostSnapshot => this.snapshot;

  private patch(next: Partial<HostSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...next };
    for (const listener of this.listeners) listener();
  }

  // ---------------------------------------------------------------- 启动

  async init(): Promise<void> {
    await this.loadIceServers();
    this.setupSourceControl();
    // 处理链被系统挂起/恢复时换回原始轨道，别让对方那边没声音。
    // （观众端一直有这段，房主端以前漏了 —— 房主开麦后切一下后台，
    //   发出去的还是那条已经哑掉的处理后轨道，观众就再也听不见了。）
    this.mic.onOutboundChange = () => this.resyncOutbound();

    if (this.capability.blockTitle) {
      this.patch({
        captureBlocked: {
          title: this.capability.blockTitle,
          body: this.capability.blockBody ?? '',
        },
      });
    }

    const volume = Number(localStorage.getItem(VOLUME_KEY) ?? '1');
    this.patch({ volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1 });
    this.patch({ micGain: this.mic.gain, micDsp: this.mic.dsp });

    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      try {
        const parsed = JSON.parse(saved) as { roomId?: string; hostKey?: string };
        if (parsed.roomId && parsed.hostKey) {
          this.applyRoom({ roomId: parsed.roomId, hostKey: parsed.hostKey });
          this.connectSignaling();
        }
      } catch {
        /* 存的东西坏了就当没有 */
      }
    }
  }

  dispose(): void {
    this.stream?.getTracks().forEach((track) => track.stop());
    this.mic.close();
    this.closeAllCameras();
    this.voices.clear();
    this.syncVoices();
    this.signaling?.close();
    this.sourceControl?.dispose();
  }

  private async loadIceServers(): Promise<void> {
    try {
      const res = await fetch('/api/ice');
      const data = (await res.json()) as { iceServers?: IceServerConfig[] };
      if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
        this.iceServers = data.iceServers;
      }
    } catch {
      /* 默认 STUN 也能跑 */
    }
  }

  // ---------------------------------------------------------------- 房间

  async createRoom(id: string, name: string, password: string): Promise<void> {
    const res = await fetch('/api/room/persistent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, name, password }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      roomId?: string;
      hostKey?: string;
      name?: string;
      error?: string;
    };
    if (!res.ok || !data.roomId || !data.hostKey) {
      throw new Error(data.error ?? `创建失败（HTTP ${res.status}）`);
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ roomId: data.roomId, hostKey: data.hostKey }));
    this.applyRoom({ roomId: data.roomId, hostKey: data.hostKey });
    this.connectSignaling();
    toast(`房间「${data.name || data.roomId}」已创建，把链接发给对方`);
  }

  clearRoom(): void {
    localStorage.removeItem(STORAGE_KEY);
  }

  private applyRoom(room: { roomId: string; hostKey: string }): void {
    this.hostKey = room.hostKey;

    let quality: VideoQuality = 'auto';
    let bitrate = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(`looklook.hostQuality.${room.roomId}`) ?? '{}') as {
        quality?: unknown;
        bitrate?: unknown;
      };
      if (isVideoQuality(saved.quality)) quality = saved.quality;
      if (typeof saved.bitrate === 'number' && [0, 4, 6, 8, 12].includes(saved.bitrate)) {
        bitrate = saved.bitrate;
      }
    } catch {
      /* 未保存 */
    }

    this.chat = new ChatStore(room.roomId);
    this.patch({
      roomId: room.roomId,
      watchUrl: new URL(`/w/${room.roomId}`, location.origin).toString(),
      quality,
      bitrate,
    });
  }

  // ---------------------------------------------------------------- 聊天

  /** 自己名字：登录了用账号名，没登录按角色给默认值（服务端也会盖一遍） */
  private selfName(): string {
    return getAccountSnapshot()?.user?.username ?? '房主';
  }

  sendChat(text: string, asDanmaku: boolean): boolean {
    const message = this.chat?.add(text, this.selfName());
    if (!message) return false;
    this.sendSignal({ type: 'chat', text: message.text, at: message.at, danmaku: asDanmaku });
    return true;
  }

  markChatRead(): void {
    if (this.snapshot.chatUnread !== 0) this.patch({ chatUnread: 0 });
  }

  // ---------------------------------------------------------------- 源视频控制

  private setupSourceControl(): void {
    if (this.sourceControl) return;
    this.sourceControl = new SourceControlClient({
      onState: (next) => {
        this.sourceState = next;
        this.renderSource();
        this.broadcastPlaybackState();
      },
      onResult: (result) => {
        if (this.sourcePending) {
          this.sourcePending = false;
          window.clearTimeout(this.sourcePendingTimer);
          this.renderSource();
        }
        if (!result.ok && result.error && result.error !== 'rate-limited') {
          toast(`源视频控制失败：${result.error}`, 7000);
        }
      },
    });
    this.renderSource();
  }

  private renderSource(): void {
    const source = this.sourceState;

    if (this.sourcePending) {
      this.patch({
        sourcePending: true,
        source: { text: '源控制处理中', kind: 'warn' },
        sourceTitle: '正在等扩展确认…',
      });
      return;
    }

    if (!source.available) {
      const pending = source.reason === 'pending';
      const unsupported = source.reason === 'unsupported';
      this.patch({
        sourcePending: false,
        sourceAvailable: false,
        sourcePaused: null,
        sourceTitle: source.message ?? PLAYBACK_UNAVAILABLE_MESSAGE,
        source: pending
          ? { text: '源控制检测中', kind: 'warn' }
          : { text: unsupported ? '源控制不支持' : '源控制未连接', kind: unsupported ? 'warn' : 'bad' },
      });
      return;
    }

    const paused = source.paused === true;
    this.patch({
      sourcePending: false,
      sourceAvailable: true,
      sourcePaused: paused,
      sourceTitle: paused ? '继续源站里的视频' : '暂停源站里的视频',
      source: paused
        ? { text: '源视频已暂停', kind: 'warn' }
        : { text: '源视频播放中', kind: 'ok' },
    });
  }

  private broadcastPlaybackState(force = false): void {
    const source = this.sourceState;
    const paused = source.available ? source.paused : null;
    const key = `${source.available}|${paused}|${source.reason}|${source.message ?? ''}`;
    if (!force && key === this.lastPlaybackBroadcastKey) return;
    this.lastPlaybackBroadcastKey = key;

    this.sendSignal({
      type: 'playback-state',
      available: source.available,
      paused,
      reason: source.reason,
      ...(source.message ? { message: source.message.slice(0, 200) } : {}),
      at: Date.now(),
    });
  }

  requestPlayback(action: PlaybackAction, trigger: 'host' | 'viewer' = 'host'): void {
    if (trigger === 'viewer') {
      const now = Date.now();
      if (now - this.lastViewerSourceAt < 1000) {
        this.broadcastPlaybackState(true);
        return;
      }
      this.lastViewerSourceAt = now;
    }

    if (!this.sourceState.available || !this.sourceControl) {
      toast(PLAYBACK_UNAVAILABLE_MESSAGE, 6000);
      this.broadcastPlaybackState(true);
      return;
    }
    if (this.sourcePending) return;

    const result = this.sourceControl.request(action);
    if (!result.sent) {
      this.sourceState = {
        ...this.sourceState,
        available: false,
        paused: null,
        reason: 'unavailable',
        message: '源控制扩展没有响应，请确认扩展已安装并配对',
        at: Date.now(),
        connected: false,
      };
      this.renderSource();
      this.broadcastPlaybackState(true);
      toast(PLAYBACK_UNAVAILABLE_MESSAGE, 6000);
      return;
    }

    this.sourcePending = true;
    this.patch({ sourcePending: true, source: { text: '源控制处理中', kind: 'warn' } });
    window.clearTimeout(this.sourcePendingTimer);
    this.sourcePendingTimer = window.setTimeout(() => {
      this.sourcePending = false;
      this.renderSource();
      toast('源控制扩展没有确认状态，请检查源标签页是否还在播放', 7000);
    }, 6000);
  }

  toggleSourcePlayback(): void {
    const paused = this.sourceState.available ? this.sourceState.paused : null;
    this.requestPlayback(paused === true ? 'play' : paused === false ? 'pause' : 'toggle', 'host');
  }

  // ---------------------------------------------------------------- 采集

  async startCapture(): Promise<void> {
    if (this.capability.blockTitle) {
      toast(this.capability.blockTitle, 6000);
      return;
    }

    const allowAnySurface = new URLSearchParams(location.search).get('capture') === 'any';
    let stream: MediaStream;
    try {
      const constraints = {
        video: {
          frameRate: { ideal: 30, max: 30 },
          width: { ideal: 1920, max: 1920 },
          height: { ideal: 1080, max: 1080 },
          displaySurface: 'browser',
        },
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          sampleRate: 48000,
          channelCount: 2,
        },
        ...(allowAnySurface
          ? {}
          : {
              // 绝不能用 preferCurrentTab: true —— 它会跳过多选、直接锁当前标签页
              selfBrowserSurface: 'exclude',
              surfaceSwitching: 'exclude',
              systemAudio: 'exclude',
              monitorTypeSurfaces: 'exclude',
            }),
      } as DisplayMediaStreamOptions;
      stream = await navigator.mediaDevices.getDisplayMedia(constraints);
    } catch (err) {
      const name = (err as Error).name;
      toast(name === 'NotAllowedError' ? '已取消选择，或浏览器拒绝了共享权限' : `采集失败：${(err as Error).message}`);
      return;
    }

    this.stream = stream;
    this.captureStream = stream;
    this.patch({ capturing: true });

    const [videoTrack] = stream.getVideoTracks();
    if (videoTrack) {
      videoTrack.contentHint = 'detail'; // 影视内容优先流畅度，掉帧比掉清晰度更难受
      await this.applyQuality();
      videoTrack.addEventListener('ended', () => this.stopCapture('你停止了共享'));
    } else {
      toast('没有拿到视频轨道');
    }

    this.sharedAudio?.dispose();
    this.sharedAudio = new AudioLevel(stream);
    this.silentSince = 0;
    this.applyCaptureDiagnosis(stream);

    for (const viewerId of this.viewerLinks.keys()) this.openMediaLink(viewerId);
    this.patch({});

    // Chrome 会把「正在共享到 xxx」这条浏览器提示条顶在页面外侧，网页关不掉它；
    // 进全屏后浏览器界面会整体隐藏。这里只提一次，不常驻打扰。
    try {
      if (!localStorage.getItem('looklook.immersiveHint')) {
        localStorage.setItem('looklook.immersiveHint', '1');
        toast('想藏掉浏览器顶部那条共享提示，按 F 或点右下角 ⛶ 进沉浸模式', 8000);
      }
    } catch {
      /* 存储不可用时就不提示了 */
    }
  }

  stopCapture(reason = '已停止共享'): void {
    for (const [viewerId, links] of this.viewerLinks) {
      if (links.media) this.signaling?.send({ type: 'bye', channel: 'media', to: viewerId });
    }

    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.captureStream = null;
    this.sharedAudio?.dispose();
    this.sharedAudio = null;
    this.silentSince = 0;
    this.lastVideoTime = -1;
    this.closeAllLinks('media');
    this.patch({
      capturing: false,
      warning: null,
      stats: initialSnapshot().stats,
    });
    if (reason) toast(reason);
  }

  private applyCaptureDiagnosis(stream: MediaStream): void {
    const diagnosis = diagnoseCapture(stream);
    if (diagnosis.problem === 'wrong-surface' || diagnosis.problem === 'no-audio-track') {
      this.warning = diagnosis.problem;
      this.patch({ warning: { title: diagnosis.title, body: diagnosis.body } });
      toast(diagnosis.title, 8000);
      return;
    }
    this.warning = null;
    this.patch({ warning: null });
  }

  /** 画面在走、但音频一直是数字静音时才怀疑静音标签页 */
  sampleSharedLevel(): number {
    return this.sharedAudio?.sample() ?? 0;
  }

  sampleMicLevel(): number {
    return this.mic.isOpen && !this.mic.muted ? this.mic.sampleLevel() : 0;
  }

  /** 由 UI 的 rAF 循环调用；判断「共享声音一直是 0」这类软问题 */
  tickDiagnostics(videoCurrentTime: number): void {
    if (!this.stream || !this.sharedAudio) return;
    const live = videoCurrentTime > 0 && videoCurrentTime !== this.lastVideoTime;
    this.lastVideoTime = videoCurrentTime;
    if (this.warning === 'wrong-surface' || this.warning === 'no-audio-track' || !live) return;

    if (this.sharedAudio.sample() < 0.01) {
      if (!this.silentSince) this.silentSince = performance.now();
      else if (performance.now() - this.silentSince > 15_000 && this.warning !== 'silent') {
        const { title, body } = describeSilence();
        this.warning = 'silent';
        this.patch({ warning: { title, body } });
      }
    } else {
      this.silentSince = 0;
      if (this.warning === 'silent') {
        this.warning = null;
        this.patch({ warning: null });
      }
    }
  }

  // ---------------------------------------------------------------- 麦克风 / 摄像头

  async toggleMic(): Promise<void> {
    if (typeof navigator.mediaDevices?.getUserMedia !== 'function') {
      toast('当前浏览器不支持麦克风采集（需要 https 或 localhost）');
      return;
    }

    if (this.mic.isOpen) {
      this.mic.setMuted(!this.mic.muted);
      this.sendSignal({ type: 'voice-state', on: !this.mic.muted });
      this.patch({ micOpen: true, micMuted: this.mic.muted });
      return;
    }

    try {
      await this.mic.open();
      this.resyncOutbound();
      this.sendSignal({ type: 'voice-state', on: true });
      this.patch({ micOpen: true, micMuted: false });
      toast('已开麦 —— 建议戴耳机，否则会听到回声');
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
      this.sendSignal({ type: 'camera-state', on: next });
      this.patch({ cameraEnabled: next });
      return;
    }

    try {
      const track = await this.camera.open();
      this.cameraStream = new MediaStream([track]);
      this.resyncOutbound();
      this.sendSignal({ type: 'camera-state', on: true });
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

  // ---------------------------------------------------------------- 画质

  setQuality(quality: VideoQuality, bitrate: number): void {
    if (!isVideoQuality(quality)) return;
    try {
      if (this.snapshot.roomId) {
        localStorage.setItem(
          `looklook.hostQuality.${this.snapshot.roomId}`,
          JSON.stringify({ quality, bitrate }),
        );
      }
    } catch {
      toast('浏览器存储不可用，无法记住设置');
    }
    this.patch({ quality, bitrate });
    this.qualityUpdate = this.qualityUpdate.then(() => this.applyQuality());
  }

  private bitrateTarget(): number {
    return this.snapshot.bitrate
      ? this.snapshot.bitrate * 1_000_000
      : mediaBitrateForViewers(this.snapshot.viewers.length);
  }

  private sendHostQuality(viewerId: string): void {
    const settings = this.stream?.getVideoTracks()[0]?.getSettings();
    this.sendTo(viewerId, {
      type: 'quality-state',
      quality: this.snapshot.quality,
      sourceWidth: settings?.width ?? 0,
      sourceHeight: settings?.height ?? 0,
    });
  }

  private async applyQuality(): Promise<void> {
    const track = this.stream?.getVideoTracks()[0];
    if (!track) {
      this.patch({ qualityStatus: '已保存，下次共享自动应用。' });
      return;
    }
    const height = this.snapshot.quality === '720p' ? 720 : 1080;
    try {
      await track.applyConstraints(
        this.snapshot.quality === 'auto'
          ? { width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 30, max: 30 } }
          : {
              width: { min: (height * 16) / 9, ideal: (height * 16) / 9, max: (height * 16) / 9 },
              height: { min: height, ideal: height, max: height },
              frameRate: { ideal: 30, max: 30 },
            },
      );
    } catch {
      toast('共享源不支持所选采集尺寸，将保留实际画面；请放大源站视频或重新选择标签页');
    }
    const actual = track.getSettings();
    for (const [id, links] of this.viewerLinks) {
      links.media?.setVideoQuality(this.snapshot.quality, actual.height ?? 0);
      links.media?.setVideoBitrate(this.bitrateTarget());
      this.sendHostQuality(id);
    }
    this.patch({
      qualityStatus: `目标 ${this.snapshot.quality} · 实际采集 ${actual.width ?? '?'}×${actual.height ?? '?'} · 每路码率上限 ${(this.bitrateTarget() / 1e6).toFixed(1)} Mbps（非保证值）`,
    });
  }

  // ---------------------------------------------------------------- 通道

  private sendSignal(msg: SignalMessage): void {
    this.signaling?.send(msg);
  }

  private sendTo(viewerId: string, msg: SignalMessage): void {
    this.signaling?.send({ ...msg, to: viewerId });
  }

  private newLink(channel: Channel, viewerId: string): PeerLink {
    const isCamera = channel === 'camera';
    return new PeerLink({
      channel,
      iceServers: this.iceServers,
      polite: false,
      videoBitrate: isCamera ? 1_200_000 : this.bitrateTarget(),
      videoFramerate: isCamera ? 24 : 30,
      degradationPreference: isCamera ? 'balanced' : 'maintain-resolution',
      send: (msg) => this.sendTo(viewerId, msg),
      onState: (state) => {
        if (channel === 'media') {
          this.patch({
            stats: { ...this.snapshot.stats, state },
            ...(state === 'connected'
              ? { peer: { text: this.snapshot.viewers.length > 1 ? `${this.snapshot.viewers.length} 位观众已连接` : '对方已连接', kind: 'ok' as PillKind } }
              : state === 'failed'
                ? { peer: { text: '连接失败', kind: 'bad' as PillKind } }
                : state === 'disconnected'
                  ? { peer: { text: '连接不稳定', kind: 'warn' as PillKind } }
                  : {}),
          });
          return;
        }
        if (channel === 'voice' && state === 'connected') {
          this.patch({ voice: { text: '语音已连接', kind: 'ok' } });
        } else if (channel === 'voice' && state === 'failed') {
          this.patch({ voice: { text: '语音连接失败', kind: 'bad' } });
        }
      },
      onStats: (stats) => {
        if (channel === 'media') this.renderStats(stats, viewerId);
      },
      onTrack: (stream) => {
        if (channel === 'camera') {
          this.trackCamera(viewerId, stream);
        } else if (channel === 'voice') {
          this.voices.set(viewerId, stream);
          this.syncVoices();
        }
      },
    });
  }

  private renderStats(stats: PeerStats, viewerId: string): void {
    const source = this.stream?.getVideoTracks()[0]?.getSettings();
    this.patch({
      stats: {
        state: this.snapshot.stats.state,
        bitrate: formatBitrate(stats.outBitrateBps),
        resolution: stats.width && stats.height ? `${stats.width}×${stats.height}` : '—',
        fps: stats.fps !== undefined ? `${stats.fps} fps` : '—',
        rtt: stats.rttMs !== undefined ? `${stats.rttMs} ms` : '—',
        loss: stats.lossPct !== undefined ? `${stats.lossPct.toFixed(1)}%` : '—',
      },
      qualityStatus: `目标 ${this.snapshot.quality} · 实际采集 ${source?.width ?? '?'}×${source?.height ?? '?'} · 编码发送 ${stats.width ?? '?'}×${stats.height ?? '?'} · 上限 ${(this.bitrateTarget() / 1e6).toFixed(1)} Mbps · ${stats.limitation === 'cpu' ? '编码性能受限' : stats.limitation === 'bandwidth' ? '网络带宽受限' : '浏览器自适应'}${stats.path ? ` · 链路 ${stats.path}` : ''}`,
    });
    const settings = this.stream?.getVideoTracks()[0]?.getSettings();
    this.sendTo(viewerId, {
      type: 'quality-state',
      quality: this.snapshot.quality,
      sourceWidth: settings?.width ?? 0,
      sourceHeight: settings?.height ?? 0,
      sentWidth: stats.width,
      sentHeight: stats.height,
      limitation: stats.limitation,
    });
  }

  private ensureViewer(viewerId: string): ViewerLinks {
    let links = this.viewerLinks.get(viewerId);
    if (!links) {
      links = { media: null, voice: null, camera: null };
      this.viewerLinks.set(viewerId, links);
    }
    return links;
  }

  /**
   * 观众摄像头：轨道「存在」不等于「有画面」——对方没开摄像头时，协商出来的
   * 接收轨道照样在（Safari 上就是一个一直黑着的 video），以前会留个黑框。
   * 所以默认当它是关的，只有真的收到帧（track 触发 unmute）或对方明确说「开了」
   * （`camera-state {on:true}`）才进列表；mute / ended 立刻移走。
   *
   * 多观众时列表里有多个，页面上的小窗自己选看哪一个。
   */
  private trackCamera(viewerId: string, stream: MediaStream | null): void {
    this.cameras.get(viewerId)?.unwatch();
    this.cameras.delete(viewerId);
    if (!stream) {
      this.syncCameras();
      return;
    }

    const track = stream.getVideoTracks()[0];
    // 消息常常比轨道先到，所以记下来
    const desired = this.cameraHints.get(viewerId) ?? null;
    const entry: RemoteCamera = {
      stream,
      live: desired === true,
      desired,
      since: Date.now(),
      unwatch: () => {},
    };
    const setLive = (live: boolean): void => {
      // 对方说过「关了」就不要再被「有帧到达」翻回来（关着也照样发黑帧）
      if (entry.desired === false) return;
      if (entry.live === live) return;
      entry.live = live;
      if (live) entry.since = Date.now();
      this.syncCameras();
    };
    const onUnmute = (): void => setLive(true);
    const onMute = (): void => setLive(false);
    const onEnded = (): void => this.trackCamera(viewerId, null);

    track?.addEventListener('unmute', onUnmute);
    track?.addEventListener('mute', onMute);
    track?.addEventListener('ended', onEnded);
    entry.unwatch = () => {
      track?.removeEventListener('unmute', onUnmute);
      track?.removeEventListener('mute', onMute);
      track?.removeEventListener('ended', onEnded);
    };

    this.cameras.set(viewerId, entry);
    this.syncCameras();
  }

  private syncCameras(): void {
    const list = [...this.cameras.entries()]
      .filter(([, entry]) => entry.live)
      // 最近开摄像头的那位排前面，房主的小窗默认先给新人看
      .sort((a, b) => b[1].since - a[1].since)
      .map(([id]) => ({ id, label: cameraLabel(id) }));
    const current = this.snapshot.remoteCameras;
    const same =
      current.length === list.length &&
      current.every((item, i) => item.id === list[i]?.id && item.label === list[i]?.label);
    if (!same) this.patch({ remoteCameras: list });
  }

  private syncVoices(): void {
    const ids = [...this.voices.keys()].sort();
    const current = this.snapshot.voicePeers;
    const same = current.length === ids.length && current.every((id, i) => id === ids[i]);
    // 人没变、流对象换了（重连、换链路）也得通知一次，否则页面还在播死掉的流
    const streams = ids.map((id) => this.voices.get(id) ?? null);
    const streamsSame =
      streams.length === this.lastVoiceStreams.length &&
      streams.every((stream, i) => stream === this.lastVoiceStreams[i]);
    if (same && streamsSame) return;
    this.lastVoiceStreams = streams;
    this.patch({ voicePeers: [...ids], remoteVoiceReady: ids.length > 0 });
  }

  voiceStreamOf(viewerId: string): MediaStream | null {
    return this.voices.get(viewerId) ?? null;
  }

  /** 一行诊断：我发出去的到底是哪条轨道（原始还是处理链那条） */
  micReport(): string {
    return this.mic.describe();
  }

  /** 一行诊断：语音链路通没通、观众的声音收到没有 */
  voiceReport(): string {
    const links = [...this.viewerLinks.values()];
    const states = links.map((item) => item.voice?.pc.connectionState ?? '未建').join(' / ');
    const heard =
      this.voices.size === 0
        ? '没收到'
        : [...this.voices]
            .map(([id, stream]) => {
              const track = stream.getAudioTracks()[0];
              if (!track) return `${id}:无音轨`;
              return `${id}:${track.readyState}${track.muted ? '/静音中' : ''}`;
            })
            .join(' ');
    return `语音链路：${states || '无观众'} · 观众语音 ${heard}`;
  }

  private closeAllCameras(): void {
    for (const viewerId of [...this.cameras.keys()]) this.trackCamera(viewerId, null);
  }

  /** 页面拿流用这个：没在列表里的、或者没收到画面的都返回 null */
  remoteCameraStreamOf(viewerId: string): MediaStream | null {
    const entry = this.cameras.get(viewerId);
    return entry && entry.live ? entry.stream : null;
  }


  private resyncOutbound(viewerId?: string): void {
    const ids = viewerId ? [viewerId] : [...this.viewerLinks.keys()];
    if (ids.length === 0) return;
    const micTrack = this.mic.outboundTrack;
    const cameraTrack = this.camera.videoTrack;

    for (const id of ids) {
      if (micTrack) this.ensureLink('voice', id).sendTrack(micTrack, new MediaStream([micTrack]));
      if (cameraTrack) this.ensureLink('camera', id).sendTrack(cameraTrack, new MediaStream([cameraTrack]));
    }
  }

  private openMediaLink(viewerId: string): void {
    const stream = this.stream;
    if (!stream) return;
    const links = this.ensureViewer(viewerId);
    links.media?.close();

    const link = this.newLink('media', viewerId);
    links.media = link;
    for (const track of stream.getTracks()) link.addTrack(track, stream);
    link.setVideoQuality(this.snapshot.quality, stream.getVideoTracks()[0]?.getSettings().height ?? 0);
    link.startStats();
  }

  private ensureLink(channel: Channel, viewerId: string): PeerLink {
    const links = this.ensureViewer(viewerId);
    if (channel === 'voice') {
      if (!links.voice) links.voice = this.newLink('voice', viewerId);
      return links.voice;
    }
    if (channel === 'camera') {
      if (!links.camera) links.camera = this.newLink('camera', viewerId);
      return links.camera;
    }
    if (!links.media) links.media = this.newLink('media', viewerId);
    return links.media;
  }

  private closeLink(channel: Channel, viewerId: string): void {
    const links = this.viewerLinks.get(viewerId);
    if (!links) return;
    if (channel === 'media') {
      links.media?.close();
      links.media = null;
    } else if (channel === 'voice') {
      links.voice?.close();
      links.voice = null;
      if (this.voices.delete(viewerId)) this.syncVoices();
    } else {
      links.camera?.close();
      links.camera = null;
      this.trackCamera(viewerId, null);
    }
  }

  private closeAllLinks(channel: Channel): void {
    for (const viewerId of this.viewerLinks.keys()) this.closeLink(channel, viewerId);
  }

  private closeViewer(viewerId: string): void {
    this.closeLink('media', viewerId);
    this.closeLink('voice', viewerId);
    this.closeLink('camera', viewerId);
    this.viewerLinks.delete(viewerId);
  }

  kickViewer(viewerId: string): void {
    this.signaling?.send({ type: 'kick-viewer', viewerId });
  }

  // ---------------------------------------------------------------- 信令

  private connectSignaling(): void {
    if (!this.snapshot.roomId || !this.hostKey) return;

    this.signaling?.close();
    for (const viewerId of [...this.viewerLinks.keys()]) this.closeViewer(viewerId);
    this.patch({ viewers: [] });

    this.signaling = new Signaling({
      roomId: this.snapshot.roomId,
      role: 'host',
      hostKey: this.hostKey,
      onStatus: (text, kind) => this.patch({ ws: { text, kind } }),
      onMessage: (msg) => this.handleMessage(msg),
      onClose: (code) => {
        if (code === 4003) {
          // 房间绑定了账号：凭证别删，登录后刷新就能回来
          toast('这个房间绑定了账号，请先登录账号再打开房主端', 9000);
        } else if (code === 4004) {
          localStorage.removeItem(STORAGE_KEY);
          toast('房间已失效，请重新创建', 8000);
        } else if (code === 4002) {
          toast('这个房间在另一个页面也被打开了，本页已断开', 8000);
        }
        this.patch({ peer: { text: '对方离线', kind: '' } });
      },
    });
    this.signaling.connect();
  }

  private handleMessage(msg: AnyMessage): void {
    switch (msg.type) {
      case 'quality-request':
        if (msg.from) this.sendHostQuality(msg.from);
        break;

      case 'playback-command':
        if (!isPlaybackCommand(msg)) break;
        if (!msg.from || !this.snapshot.viewers.some((viewer) => viewer.viewerId === msg.from)) break;
        this.requestPlayback(msg.action, 'viewer');
        break;

      case 'playback-state':
        break; // 只有房主能广播

      case 'hello':
        if (msg.role !== 'host') break;
        this.applyViewerList(msg.viewers, msg.maxViewers);
        this.resyncOutbound();
        this.broadcastPlaybackState(true);
        break;

      case 'viewer-list':
        this.applyViewerList(msg.viewers, msg.maxViewers);
        break;

      case 'viewer-online':
        this.upsertViewer(msg.viewerId, msg.joinedAt, msg.maxViewers);
        this.resyncOutbound(msg.viewerId);
        if (this.mic.isOpen) this.sendSignal({ type: 'voice-state', on: !this.mic.muted });
        if (this.camera.isOpen) this.sendSignal({ type: 'camera-state', on: this.camera.enabled });
        this.broadcastPlaybackState(true);
        if (!this.stream) toast('有观众进来了，点「共享标签页」开始');
        break;

      case 'viewer-offline':
        this.removeViewer(msg.viewerId);
        if (msg.reason === 'kicked') toast('已把一位观众移出房间');
        break;

      case 'offer': {
        if (!msg.from) break;
        void this.ensureLink(msg.channel, msg.from).handleMessage(msg);
        break;
      }

      case 'answer':
      case 'ice':
      case 'renegotiate': {
        if (!msg.from) break;
        const links = this.viewerLinks.get(msg.from);
        if (!links) break;
        const link =
          msg.channel === 'voice' ? links.voice : msg.channel === 'camera' ? links.camera : links.media;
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

      case 'camera-state': {
        if (msg.from) this.cameraHints.set(msg.from, msg.on);
        const entry = msg.from ? this.cameras.get(msg.from) : undefined;
        if (!entry) break;
        entry.desired = msg.on;
        if (msg.on) {
          if (!entry.live) {
            entry.live = true;
            entry.since = Date.now();
            this.syncCameras();
          }
        } else if (entry.live) {
          // 关摄像头时远端轨道不会变成 muted（只是发黑帧），只能靠这条消息收窗
          entry.live = false;
          this.syncCameras();
        }
        break;
      }

      case 'chat': {
        const message = this.chat?.receive(msg.text, msg.at, msg.name);
        if (message && !this.chatOpen) this.patch({ chatUnread: this.snapshot.chatUnread + 1 });
        if (message && msg.danmaku) this.onDanmaku?.(message.text);
        break;
      }

      case 'bye':
        if (!msg.from) break;
        if (!msg.channel || msg.channel === 'media') {
          this.closeLink('media', msg.from);
          this.patch({ peer: { text: '对方已停止观看', kind: '' } });
        } else {
          this.closeLink(msg.channel, msg.from);
        }
        break;

      default:
        break;
    }
  }

  private applyViewerList(viewers: ViewerInfo[], maxViewers: number): void {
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
    this.patch({ viewers: next, maxViewers });
    this.syncViewerLinks();
  }

  private upsertViewer(viewerId: string, joinedAt: number, maxViewers: number): void {
    const viewers = [...this.snapshot.viewers];
    const existing = viewers.find((viewer) => viewer.viewerId === viewerId);
    if (existing) {
      if (Number.isFinite(joinedAt)) existing.joinedAt = joinedAt;
    } else {
      viewers.push({ viewerId, joinedAt: Number.isFinite(joinedAt) ? joinedAt : Date.now() });
    }
    viewers.sort((a, b) => a.joinedAt - b.joinedAt);
    this.patch({ viewers, maxViewers });
    this.syncViewerLinks();
  }

  private removeViewer(viewerId: string): void {
    this.patch({ viewers: this.snapshot.viewers.filter((viewer) => viewer.viewerId !== viewerId) });
    this.syncViewerLinks();
  }

  private syncViewerLinks(): void {
    const ids = new Set(this.snapshot.viewers.map((viewer) => viewer.viewerId));

    for (const viewerId of [...this.viewerLinks.keys()]) {
      if (!ids.has(viewerId)) this.closeViewer(viewerId);
    }

    for (const viewerId of ids) {
      this.ensureViewer(viewerId);
      const links = this.viewerLinks.get(viewerId);
      if (!this.stream || !links) continue;
      const state = links.media?.pc.connectionState;
      if (!links.media || state === 'failed' || state === 'closed') this.openMediaLink(viewerId);
    }

    for (const links of this.viewerLinks.values()) links.media?.setVideoBitrate(this.bitrateTarget());

    const count = this.snapshot.viewers.length;
    if (count === 0) {
      this.patch({ peer: { text: '对方离线', kind: '' } });
      return;
    }
    this.patch({
      peer: {
        text: count === 1 ? '对方在房间中' : `${count} 位观众在房间中`,
        kind: 'warn',
      },
    });
  }
}