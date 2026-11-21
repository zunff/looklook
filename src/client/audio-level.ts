/**
 * 从一个 MediaStream 上取实时音量（0..1），用来驱动电平条和静音检测。
 *
 * 注意：AnalyserNode 只接 analyser，千万不要连到 destination，
 * 否则本机会听到自己的回声。
 */
export class AudioLevel {
  private ctx: AudioContext | null = null;
  /** 上下文是不是自己建的（自己建的才负责关） */
  private ownCtx = false;
  private analyser: AnalyserNode | null = null;
  private buffer: Uint8Array<ArrayBuffer> | null = null;

  /**
   * `shared` 传进来就复用别人的 AudioContext。
   * iOS Safari 一页只给几个上下文，一路语音建一个很容易把预算吃光，
   * 到时候先建的那个（输出音量那条）反而被挂起 —— 表现就是突然没声音。
   */
  constructor(stream: MediaStream | null, shared?: AudioContext | null) {
    if (!stream) return;
    try {
      const ctx = shared ?? new AudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);

      this.ctx = ctx;
      this.ownCtx = !shared;
      this.analyser = analyser;
      this.buffer = new Uint8Array(new ArrayBuffer(analyser.fftSize));
      if (this.ownCtx) void ctx.resume();
    } catch {
      // 没有 AudioContext 不影响主流程，只是没有电平条
      this.ctx = null;
      this.analyser = null;
      this.buffer = null;
    }
  }

  get available(): boolean {
    return this.analyser !== null;
  }

  /** iOS 上上下文可能是 suspended，用户点一下屏幕再调这个 */
  resume(): void {
    if (!this.ctx) return;
    void this.ctx.resume().catch(() => {});
  }

  sample(): number {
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
    // 开平方让小声的部分也能看见
    return Math.min(1, Math.sqrt(rms) * 2.2);
  }

  dispose(): void {
    const ctx = this.ownCtx ? this.ctx : null;
    this.analyser = null;
    this.buffer = null;
    this.ctx = null;
    this.ownCtx = false;
    if (ctx) void ctx.close().catch(() => {});
  }
}
