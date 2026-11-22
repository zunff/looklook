/**
 * 麦克风采集 + 本地电平表。
 *
 * 视频平台的原始音频我们是通过标签页共享拿到的（echoCancellation 全关），
 * 但麦克风必须反过来 —— 全开，否则房主外放的声音会被麦克风收进去形成回声。
 */

import { AudioLevel } from './audio-level.js';
import { MicDsp } from './mic-dsp.js';

const GAIN_KEY = 'looklook.micGain';
const DSP_KEY = 'looklook.micDsp';

// voiceIsolation 还没进 TS 的 DOM 类型，用断言绕过去；浏览器不认识就忽略
const MIC_CONSTRAINTS = {
  audio: {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    // Chrome 起支持的人声隔离（把键盘声、音乐压下去）；不支持的浏览器直接忽略
    voiceIsolation: true,
    channelCount: 1,
    sampleRate: 48000,
  },
  video: false,
} as MediaStreamConstraints;

export class Mic {
  private stream: MediaStream | null = null;
  private track: MediaStreamTrack | null = null;
  private level: AudioLevel | null = null;
  private mutedState = false;

  /** 发送增益：经过 GainNode 处理，0–2（2 = 放大一倍） */
  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private processed: MediaStreamTrack | null = null;
  private gainValue = 1;
  /** 人声增强（高通 + presence + 噪声门 + 限幅），默认开 */
  private dspNode: MicDsp | null = null;
  private dspEnabled = true;
  /**
   * 处理链当前是否真的在出声。
   * iOS 在切到后台、来电、或系统音频打断时会把 AudioContext 挂起，
   * 这时候处理出来的轨道是静音的 —— 必须退回原始轨道，否则对面就听不见了。
   */
  private chainRunning = false;
  /** 处理链状态变了（挂起/恢复）时通知会话重新挂轨 */
  onOutboundChange: (() => void) | null = null;
  /** 发出去那条轨道自己的电平：用来发现「本地有声音、对面却收不到」 */
  private outboundLevel: AudioLevel | null = null;
  private silenceTimer: number | null = null;
  /** 连续几次「原始有声音、发出去是静音」就判定处理链坏了 */
  private silentTicks = 0;

  constructor() {
    try {
      const saved = Number(localStorage.getItem(GAIN_KEY));
      if (Number.isFinite(saved) && saved > 0) this.gainValue = Math.min(2, saved);
      this.dspEnabled = localStorage.getItem(DSP_KEY) !== '0';
    } catch {
      /* 隐私模式读不到就用默认值 */
    }
  }

  /** 原始麦克风轨道（电平表用） */
  get audioTrack(): MediaStreamTrack | null {
    return this.track;
  }

  /**
   * 真正发给对端的轨道：优先用增益处理过的，处理失败就用原始轨道。
   * 增益调的是「我发出去的声音」，改它不需要重新协商 SDP。
   */
  get outboundTrack(): MediaStreamTrack | null {
    if (this.chainRunning && this.processed && this.processed.readyState === 'live') return this.processed;
    return this.track;
  }

  get gain(): number {
    return this.gainValue;
  }

  /** 人声增强开关（持久化） */
  get dsp(): boolean {
    return this.dspEnabled;
  }

  async setDsp(enabled: boolean): Promise<void> {
    if (this.dspEnabled === enabled) return;
    this.dspEnabled = enabled;
    try {
      localStorage.setItem(DSP_KEY, enabled ? '1' : '0');
    } catch {
      /* 存不下就算了 */
    }
    // 链路结构变了：重接一次（没开麦就等下次 open）。
    // 处理后的轨道会换一条新的，调用方要拿 outboundTrack 重新挂到 sender 上。
    if (this.stream) await this.applyGain(this.stream);
  }

  setGain(value: number): void {
    const next = Math.min(2, Math.max(0, value));
    this.gainValue = next;
    try {
      localStorage.setItem(GAIN_KEY, String(next));
    } catch {
      /* 存不下就算了 */
    }
    if (this.dspNode) {
      this.dspNode.setGain(next);
      return;
    }
    if (this.gainNode) {
      this.gainNode.gain.value = next;
      return;
    }
    // 之前因为音频上下文没起来没接上，借这次用户手势再试一次
    if (this.stream) void this.applyGain(this.stream);
  }

  /**
   * 把麦克风接进增益图。
   * iOS 要求 AudioContext 由用户手势创建/恢复，所以必须 await 一下状态，
   * 起不来就老老实实用原始轨道，绝不出现「接了图却没声音」。
   */
  private async applyGain(stream: MediaStream): Promise<void> {
    this.teardownGain();
    // 电平表跟着旧上下文一起废了，重建（见下面的 finally）
    this.level?.dispose();
    this.level = null;
    try {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      const ctx = new Ctor();
      if (ctx.state !== 'running') await ctx.resume();
      if (ctx.state !== 'running') {
        void ctx.close().catch(() => {});
        return;
      }
      const source = ctx.createMediaStreamSource(stream);
      const destination = ctx.createMediaStreamDestination();

      if (this.dspEnabled) {
        // 人声增强：高通 → presence → 门 → 增益 → 限幅
        const dsp = new MicDsp(ctx, source, this.gainValue);
        dsp.output.connect(destination);
        this.dspNode = dsp;
      } else {
        const gain = ctx.createGain();
        gain.gain.value = this.gainValue;
        source.connect(gain).connect(destination);
        this.gainNode = gain;
      }

      const processed = destination.stream.getAudioTracks()[0];
      if (!processed) {
        this.dspNode?.close();
        this.dspNode = null;
        source.disconnect();
        void ctx.close().catch(() => {});
        return;
      }
      this.ctx = ctx;
      this.processed = processed;
      this.chainRunning = true;
      // 量一下「真正发出去的那条轨道」，链子哑了要能自己发现
      this.outboundLevel?.dispose();
      this.outboundLevel = new AudioLevel(new MediaStream([processed]), ctx);
      this.watchOutbound();
      ctx.onstatechange = () => {
        if (this.ctx !== ctx) return;
        const running = ctx.state === 'running';
        if (running === this.chainRunning) return;
        this.chainRunning = running;
        // 挂起时 outboundTrack 会自动退回原始轨道，这里只是让上层重新挂一下
        this.onOutboundChange?.();
      };
    } catch {
      this.teardownGain();
    } finally {
      // 电平表尽量复用处理链的上下文：iOS 一页只给几个 AudioContext，
      // 每处单开一个很容易把别的（输出音量那条）挤掉
      this.level ??= new AudioLevel(stream, this.ctx);
    }
  }

  private teardownGain(): void {
    this.stopWatchOutbound();
    this.outboundLevel?.dispose();
    this.outboundLevel = null;
    this.dspNode?.close();
    this.dspNode = null;
    this.chainRunning = false;
    try {
      this.gainNode?.disconnect();
    } catch {
      /* 忽略 */
    }
    this.processed = null;
    this.gainNode = null;
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx) void ctx.close().catch(() => {});
  }

  get muted(): boolean {
    return this.mutedState;
  }

  get isOpen(): boolean {
    return this.track !== null && this.track.readyState === 'live';
  }

  async open(): Promise<MediaStreamTrack> {
    if (this.track && this.track.readyState === 'live') {
      this.setMuted(false);
      return this.track;
    }

    const stream = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
    const [track] = stream.getAudioTracks();
    if (!track) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('没有拿到麦克风轨道');
    }

    this.stream = stream;
    this.track = track;
    this.mutedState = false;
    this.level?.dispose();
    this.level = null;

    // 在开麦这次点击里建增益图（iOS 只认手势）；电平表在里头一起重建。
    // 加个超时兜底：万一 resume() 的 promise 永远不落地，也不能把「开麦」卡死
    // —— 大不了这条链不用，直接用原始轨道发出去。
    await Promise.race([
      this.applyGain(stream),
      new Promise<void>((resolve) => window.setTimeout(resolve, 2000)),
    ]);

    track.addEventListener('ended', () => {
      this.track = null;
      this.teardownGain();
    });

    return track;
  }

  /** 静音用 enabled 开关，避免每次都重协商 SDP */
  setMuted(muted: boolean): void {
    this.mutedState = muted;
    if (this.track) this.track.enabled = !muted;
  }

  sampleLevel(): number {
    return this.level?.sample() ?? 0;
  }

  /** 真正发出去的那条轨道现在的电平（没有处理链时就是原始电平） */
  sampleOutboundLevel(): number {
    if (!this.chainRunning) return this.sampleLevel();
    return this.outboundLevel?.sample() ?? 0;
  }

  /**
   * 处理链的「哑巴」检测。
   *
   * 本地电平表读的是**原始轨道**，所以「麦克风有跳动、对面却没声音」这个现象
   * 靠它永远发现不了：处理链出来的那条轨道可能是静音的（上下文没真的跑、
   * 被系统打断、或者处理节点出问题）。这里直接量一下发出去的轨道，
   * 原始明显有声音、发出去却一直是 0，就判定链子坏了，退回原始轨道。
   */
  private watchOutbound(): void {
    this.stopWatchOutbound();
    this.silentTicks = 0;
    this.silenceTimer = window.setInterval(() => {
      if (!this.chainRunning) return;
      const raw = this.sampleLevel();
      const out = this.outboundLevel?.sample() ?? 0;
      // 原始有明显人声、发出去却几乎为零 —— 连续 3 次（约 1.5 秒）才动手
      if (raw > 0.08 && out < 0.01) this.silentTicks += 1;
      else this.silentTicks = 0;
      if (this.silentTicks < 3) return;
      this.silentTicks = 0;
      const stream = this.stream;
      // 处理链是哑的：拆掉它，直接用原始轨道（至少对面能听见）
      this.teardownGain();
      if (stream) {
        this.level?.dispose();
        this.level = new AudioLevel(stream, null);
      }
      this.onOutboundChange?.();
    }, 500);
  }

  private stopWatchOutbound(): void {
    if (this.silenceTimer !== null) window.clearInterval(this.silenceTimer);
    this.silenceTimer = null;
  }

  /**
   * 一行诊断：对面到底收到的是哪条轨道、这条轨道有没有在出声。
   * 「麦克风有跳动但对面没声音」这种问题，光看本地电平是查不出来的 ——
   * 电平表读的是原始轨道，发出去的却可能是处理链那条。
   */
  describe(): string {
    if (!this.isOpen) return '麦克风：未开';
    const chain = this.chainRunning ? '处理后' : '原始';
    const ctx = this.ctx ? this.ctx.state : '没建上下文';
    const raw = Math.round(this.sampleLevel() * 100);
    const out = Math.round(this.sampleOutboundLevel() * 100);
    return `麦克风：${this.muted ? '已静音' : '开麦'} · 发${chain}轨道 · 处理链 ${ctx} · 原始 ${raw}% / 发送 ${out}%`;
  }

  close(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.track = null;
    this.level?.dispose();
    this.level = null;
    this.teardownGain();
  }
}
