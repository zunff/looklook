import { resolutionScale } from './video-quality.js';
import type { VideoQuality } from './video-quality.js';
import type { Channel, IceCandidate, IceServerConfig, SessionDescription, SignalMessage } from '../shared/protocol.js';

/**
 * 一条 RTCPeerConnection = 一个通道。
 *
 * 用「完美协商」（perfect negotiation）而不是固定的「房主 offer / 观众 answer」：
 * 因为语音是双向的，观众开麦时也需要自己发起重协商。
 * 冲突（glare）由 polite 一侧回滚解决，两侧谁是 polite 必须相反。
 */

export function mediaBitrateForViewers(count: number): number { return count <= 1 ? 8_000_000 : count === 2 ? 6_000_000 : 4_500_000; }

export interface PeerStats {
  outBitrateBps?: number;
  inBitrateBps?: number;
  width?: number;
  height?: number;
  fps?: number;
  rttMs?: number;
  lossPct?: number;
  limitation?: string;
  /**
   * 这条链路是怎么打通的：'直连' 还是 'TURN 中继'。
   * 「画面黑着、弹幕正常」时第一件事就看这个 —— 中继没配好时跨省往往连不上。
   */
  path?: string;
}

export interface PeerLinkOptions {
  channel: Channel;
  iceServers: IceServerConfig[];
  /** 冲突时让这一步。两侧必须一个 true 一个 false */
  polite: boolean;
  /** 视频发送码率上限，默认 6Mbps（屏幕共享）；摄像头场景该压低 */
  videoBitrate?: number;
  videoFramerate?: number;
  /** 网络拥塞时在清晰度和帧率之间均衡降级 */
  degradationPreference?: RTCDegradationPreference;
  send: (msg: SignalMessage) => void;
  onState?: (state: RTCPeerConnectionState) => void;
  onTrack?: (stream: MediaStream) => void;
  onStats?: (stats: PeerStats) => void;
}

export class PeerLink {
  readonly channel: Channel;
  readonly pc: RTCPeerConnection;

  private readonly opts: PeerLinkOptions;
  private quality: VideoQuality = 'auto';
  private sourceHeight = 0;
  private tuning: Promise<void> = Promise.resolve();
  private pendingIce: IceCandidate[] = [];
  private makingOffer = false;
  private ignoreOffer = false;
  private statsTimer: number | undefined;
  private lastOutBytes: number | null = null;
  private lastOutAt = 0;
  private lastInBytes: number | null = null;
  private lastInAt = 0;

  constructor(opts: PeerLinkOptions) {
    this.opts = opts;
    this.channel = opts.channel;

    this.pc = new RTCPeerConnection({
      iceServers: opts.iceServers as RTCIceServer[],
      bundlePolicy: 'max-bundle',
    });

    this.pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.opts.send({
          type: 'ice',
          channel: this.channel,
          candidate: event.candidate.toJSON(),
        });
      }
    };

    this.pc.onnegotiationneeded = () => {
      void this.negotiate();
    };

    this.pc.ontrack = (event) => {
      const [stream] = event.streams;
      if (stream) {
        this.opts.onTrack?.(stream);
        return;
      }
      const fallback = new MediaStream();
      for (const receiver of this.pc.getReceivers()) {
        if (receiver.track) fallback.addTrack(receiver.track);
      }
      this.opts.onTrack?.(fallback);
    };

    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState === "connected") this.setVideoBitrate(this.opts.videoBitrate ?? 8_000_000);
      this.opts.onState?.(this.pc.connectionState);
    };
  }

  addTrack(track: MediaStreamTrack, stream: MediaStream): RTCRtpSender {
    const sender = this.pc.addTrack(track, stream);
    if (track.kind === 'video') void this.tuneVideoSender(sender);
    return sender;
  }

  /**
   * 优先保持源画面细节；码率上限仍由网络拥塞控制决定。
   */
  setVideoQuality(quality: VideoQuality, sourceHeight: number): void {
    this.quality = quality;
    this.sourceHeight = sourceHeight;
    this.setVideoBitrate(this.opts.videoBitrate ?? 8_000_000);
  }

  setVideoBitrate(bitrate: number): void {
    this.opts.videoBitrate = bitrate;
    this.tuning = this.tuning.then(async () => {
      if (this.pc.connectionState === 'closed') return;
      for (const sender of this.pc.getSenders()) if (sender.track?.kind === 'video') await this.tuneVideoSender(sender);
    }).catch(() => { /* 下次连接或人数更新重试 */ });
  }

  private async tuneVideoSender(sender: RTCRtpSender): Promise<void> {
    try {
      const params = sender.getParameters();
      if (!params.encodings?.length) return;
      const encoding = params.encodings[0];
      if (encoding) {
        encoding.maxBitrate = this.opts.videoBitrate ?? 8_000_000;
        encoding.maxFramerate = this.opts.videoFramerate ?? 30;
        encoding.scaleResolutionDownBy = resolutionScale(this.sourceHeight || sender.track?.getSettings?.().height || 0, this.quality);
      }
      params.degradationPreference = this.opts.degradationPreference ?? 'maintain-resolution';
      await sender.setParameters(params);
    } catch (err) {
      // 有些浏览器在协商完成前不让改，不影响使用
      console.warn(`[${this.channel}] 设置码率上限失败`, err);
    }
  }

  /** 预留一个可收可发的音频槽位，之后用 replaceTrack 填麦克风，避免多出多余的 transceiver */
  reserveAudioSlot(): RTCRtpTransceiver {
    return this.pc.addTransceiver('audio', { direction: 'sendrecv' });
  }

  /**
   * 「确保这条连接在发这个轨道」。
   *
   * 不能只看 getSenders().length —— 一条只收不发的 transceiver 同样会有 sender 对象，
   * 在它上面 replaceTrack 不会真的把媒体发出去（方向没变）。所以要判断的是
   * **有没有 sender 真的持有同类轨道**：没有就 addTrack（新增一条 m-line 并重协商），
   * 有就 replaceTrack（不重协商，瞬时完成）。
   */
  sendTrack(track: MediaStreamTrack, stream: MediaStream): void {
    const sender = this.pc.getSenders().find((s) => s.track && s.track.kind === track.kind);
    if (sender) {
      void sender.replaceTrack(track);
      return;
    }
    this.addTrack(track, stream);
  }

  async handleMessage(msg: SignalMessage): Promise<void> {
    switch (msg.type) {
      case 'offer':
        await this.handleOffer(msg.sdp);
        break;
      case 'answer':
        await this.handleAnswer(msg.sdp);
        break;
      case 'ice':
        await this.handleIce(msg.candidate);
        break;
      case 'renegotiate':
        // 对端主动要求重来一次
        if (this.pc.signalingState === 'stable') this.pc.dispatchEvent(new Event('negotiationneeded'));
        break;
      default:
        break;
    }
  }

  startStats(intervalMs = 1000): void {
    this.stopStats();
    this.lastOutBytes = null;
    this.lastInBytes = null;
    this.lastOutAt = 0;
    this.lastInAt = 0;
    this.statsTimer = window.setInterval(() => {
      void this.pollStats();
    }, intervalMs);
  }

  stopStats(): void {
    window.clearInterval(this.statsTimer);
    this.statsTimer = undefined;
  }

  close(): void {
    this.stopStats();
    const pc = this.pc;
    pc.onconnectionstatechange = null;
    pc.onicecandidate = null;
    pc.onnegotiationneeded = null;
    pc.ontrack = null;
    try {
      pc.close();
    } catch {
      /* ignore */
    }
    this.pendingIce = [];
  }

  // -------------------------------------------------------------- 内部

  private async negotiate(): Promise<void> {
    try {
      this.makingOffer = true;
      // 无参 setLocalDescription 会自动生成 offer 或 answer
      await this.pc.setLocalDescription();
      const local = this.pc.localDescription;
      if (!local) return;
      this.opts.send({
        type: 'offer',
        channel: this.channel,
        sdp: local.toJSON() as SessionDescription,
      });
    } catch (err) {
      console.error(`[${this.channel}] 发起协商失败`, err);
    } finally {
      this.makingOffer = false;
    }
  }

  private async handleOffer(sdp: SessionDescription): Promise<void> {
    const description = sdp as RTCSessionDescriptionInit;
    const collision = this.makingOffer || this.pc.signalingState !== 'stable';
    this.ignoreOffer = !this.opts.polite && collision;

    if (this.ignoreOffer) {
      console.warn(`[${this.channel}] 同时发起协商，按 polite=${this.opts.polite} 忽略对方的 offer`);
      return;
    }

    try {
      if (collision) {
        await Promise.all([
          this.pc.setLocalDescription({ type: 'rollback' } as RTCLocalSessionDescriptionInit),
          this.pc.setRemoteDescription(description),
        ]);
      } else {
        await this.pc.setRemoteDescription(description);
      }
      await this.flushPendingIce();

      await this.pc.setLocalDescription();
      const local = this.pc.localDescription;
      if (!local) return;
      this.opts.send({
        type: 'answer',
        channel: this.channel,
        sdp: local.toJSON() as SessionDescription,
      });
    } catch (err) {
      console.error(`[${this.channel}] 处理 offer 失败`, err);
    }
  }

  private async handleAnswer(sdp: SessionDescription): Promise<void> {
    if (this.pc.signalingState !== 'have-local-offer') {
      console.warn(`[${this.channel}] 忽略意外的 answer（当前状态 ${this.pc.signalingState}）`);
      return;
    }
    try {
      await this.pc.setRemoteDescription(sdp as RTCSessionDescriptionInit);
      await this.flushPendingIce();
    } catch (err) {
      console.error(`[${this.channel}] 处理 answer 失败`, err);
    }
  }

  private async handleIce(candidate: IceCandidate): Promise<void> {
    if (this.ignoreOffer) return;
    if (!this.pc.remoteDescription) {
      this.pendingIce.push(candidate);
      return;
    }
    try {
      await this.pc.addIceCandidate(candidate as RTCIceCandidateInit);
    } catch (err) {
      console.warn(`[${this.channel}] 添加 ICE 候选失败`, err);
    }
  }

  private async flushPendingIce(): Promise<void> {
    const queued = this.pendingIce;
    this.pendingIce = [];
    for (const candidate of queued) {
      try {
        await this.pc.addIceCandidate(candidate as RTCIceCandidateInit);
      } catch (err) {
        console.warn(`[${this.channel}] 补投 ICE 失败`, err);
      }
    }
  }

  private async pollStats(): Promise<void> {
    if (this.pc.connectionState !== 'connected') return;

    let report: RTCStatsReport;
    try {
      report = await this.pc.getStats();
    } catch {
      return;
    }

    const stats: PeerStats = {};
    let outbound: RTCOutboundRtpStreamStats | null = null;
    let inbound: RTCInboundRtpStreamStats | null = null;
    let remoteInbound: any = null;
    let remoteOutbound: any = null;

    report.forEach((entry) => {
      const kind = (entry as { kind?: string; mediaType?: string }).kind ?? (entry as { mediaType?: string }).mediaType;
      if (kind !== 'video') return;
      if (entry.type === 'outbound-rtp') outbound = entry as RTCOutboundRtpStreamStats;
      if (entry.type === 'inbound-rtp') inbound = entry as RTCInboundRtpStreamStats;
      if (entry.type === 'remote-inbound-rtp') remoteInbound = entry;
      if (entry.type === 'remote-outbound-rtp') remoteOutbound = entry;
    });

    const out = outbound as RTCOutboundRtpStreamStats | null;
    if (out) {
      const outBytes = out.bytesSent ?? 0;
      const now = out.timestamp;
      const prevBytes = this.lastOutBytes;
      const prevAt = this.lastOutAt;
      if (prevBytes !== null && prevAt > 0 && now > prevAt) {
        stats.outBitrateBps = ((outBytes - prevBytes) * 8 * 1000) / (now - prevAt);
      }
      this.lastOutBytes = outBytes;
      this.lastOutAt = now;
      stats.limitation = out.qualityLimitationReason;
      if (out.frameWidth) stats.width = out.frameWidth;
      if (out.frameHeight) stats.height = out.frameHeight;
      if (out.framesPerSecond !== undefined) stats.fps = Math.round(out.framesPerSecond);
    }

    const inc = inbound as RTCInboundRtpStreamStats | null;
    if (inc) {
      const inBytes = inc.bytesReceived ?? 0;
      const now = inc.timestamp;
      const prevBytes = this.lastInBytes;
      const prevAt = this.lastInAt;
      if (prevBytes !== null && prevAt > 0 && now > prevAt) {
        stats.inBitrateBps = ((inBytes - prevBytes) * 8 * 1000) / (now - prevAt);
      }
      this.lastInBytes = inBytes;
      this.lastInAt = now;
      if (inc.frameWidth) stats.width = inc.frameWidth;
      if (inc.frameHeight) stats.height = inc.frameHeight;
      if (inc.framesPerSecond !== undefined) stats.fps = Math.round(inc.framesPerSecond);
      const lost = inc.packetsLost;
      const received = inc.packetsReceived;
      if (lost !== undefined && received !== undefined && lost + received > 0) {
        stats.lossPct = (lost / (lost + received)) * 100;
      }
    }

    const rtt = remoteInbound?.roundTripTime ?? remoteOutbound?.roundTripTime;
    if (typeof rtt === 'number') stats.rttMs = Math.round(rtt * 1000);

    stats.path = this.selectedPath(report);

    this.opts.onStats?.(stats);
  }

  /**
   * 实际选中的那条候选对是直连还是中继。
   * 跨省/跨运营商的对称 NAT 只能靠 TURN，而 TURN 端口没放行时表现就是
   * 「弹幕正常、画面永远黑着」—— 所以这个字段值得显示出来。
   */
  private selectedPath(report: RTCStatsReport): string | undefined {
    const byId = new Map<string, RTCStats & Record<string, unknown>>();
    let selectedPairId = '';
    report.forEach((entry) => {
      const item = entry as RTCStats & Record<string, unknown>;
      byId.set(item.id, item);
      if (item.type === 'transport' && typeof item.selectedCandidatePairId === 'string') {
        selectedPairId = item.selectedCandidatePairId;
      }
    });
    if (!selectedPairId) return undefined;
    const pair = byId.get(selectedPairId);
    if (!pair) return undefined;
    const local = byId.get(String(pair.localCandidateId ?? ''));
    const remote = byId.get(String(pair.remoteCandidateId ?? ''));
    const types = [local?.candidateType, remote?.candidateType].filter(
      (value): value is string => typeof value === 'string',
    );
    if (types.length === 0) return undefined;
    if (types.includes('relay')) return 'TURN 中继';
    return '直连';
  }
}
