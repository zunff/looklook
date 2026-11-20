/**
 * 麦克风采集 + 本地电平表。
 *
 * 视频平台的原始音频我们是通过标签页共享拿到的（echoCancellation 全关），
 * 但麦克风必须反过来 —— 全开，否则房主外放的声音会被麦克风收进去形成回声。
 */

const MIC_CONSTRAINTS: MediaStreamConstraints = {
  audio: {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
    sampleRate: 48000,
  },
  video: false,
};

export class Mic {
  private stream: MediaStream | null = null;
  private track: MediaStreamTrack | null = null;
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private buffer: Uint8Array<ArrayBuffer> | null = null;
  private mutedState = false;

  get audioTrack(): MediaStreamTrack | null {
    return this.track;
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
    this.attachAnalyser(stream);

    track.addEventListener('ended', () => {
      this.track = null;
    });

    return track;
  }

  /** 静音用 enabled 开关，避免每次都重协商 SDP */
  setMuted(muted: boolean): void {
    this.mutedState = muted;
    if (this.track) this.track.enabled = !muted;
  }

  /** 返回 0..1 的瞬时音量，用来驱动电平条 */
  sampleLevel(): number {
    const analyser = this.analyser;
    const buffer = this.buffer;
    if (!analyser || !buffer) return 0;
    analyser.getByteTimeDomainData(buffer);

    let sum = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      const v = (buffer[i] ?? 128) - 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / buffer.length) / 128;
    // 人声的动态范围太宽，开个平方根让它看起来自然一点
    return Math.min(1, Math.sqrt(rms) * 2.2);
  }

  close(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.track = null;
    this.analyser = null;
    this.buffer = null;
    void this.ctx?.close();
    this.ctx = null;
  }

  private attachAnalyser(stream: MediaStream): void {
    try {
      const ctx = new AudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      // 不要连到 destination，否则会听到自己的回声
      this.ctx = ctx;
      this.analyser = analyser;
      this.buffer = new Uint8Array(new ArrayBuffer(analyser.fftSize));
      void ctx.resume();
    } catch {
      // 没有 AudioContext 也不影响通话，只是没电平条
      this.ctx = null;
      this.analyser = null;
      this.buffer = null;
    }
  }
}
