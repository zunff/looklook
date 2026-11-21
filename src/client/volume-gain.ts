/**
 * 输出音量控制。
 *
 * 桌面浏览器和 Android 直接设 `HTMLMediaElement.volume` 就行；
 * iOS Safari 里这个属性是只读的（赋值被静默忽略），唯一可行的办法是
 * 把元素的声音接进 AudioContext，用 GainNode 控音量。
 *
 * 风险控制：
 *   - 只有在「媒体元素音量不可写」的平台才启用这条路径，其它平台完全不碰；
 *   - 必须在用户手势里 create/resume，否则 iOS 会让上下文停在 suspended；
 *   - 一旦上下文起不来就标记失败，退回原来的元素音量（虽然 iOS 上无效），
 *     至少不会出现「接了增益图但没声音」的情况。
 */

interface Routed {
  gain: GainNode;
}

export class VolumeGain {
  private ctx: AudioContext | null = null;
  private routed = new Map<HTMLMediaElement, Routed>();
  private volume = 1;
  private failed = false;

  /** true 表示这个平台需要走 Web Audio；false 表示元素音量本来就够用 */
  readonly needsWebAudio: boolean;

  constructor(needsWebAudio: boolean) {
    this.needsWebAudio = needsWebAudio;
  }

  /** 增益图是否已经在跑（能在界面上如实显示"能调"） */
  get ready(): boolean {
    if (!this.needsWebAudio) return true;
    return !this.failed && this.ctx?.state === 'running';
  }

  /** 必须在用户手势里调用（iOS 要求上下文由手势创建/恢复） */
  async ensure(): Promise<boolean> {
    if (!this.needsWebAudio) return true;
    if (this.failed) return false;
    try {
      if (!this.ctx) {
        const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctor) {
          this.failed = true;
          return false;
        }
        this.ctx = new Ctor();
      }
      if (this.ctx.state !== 'running') await this.ctx.resume();
      if (this.ctx.state !== 'running') {
        this.failed = true;
        return false;
      }
      return true;
    } catch {
      this.failed = true;
      return false;
    }
  }

  /**
   * 把一个媒体元素接进增益图（幂等）。
   * 接进去之后这个元素的声音只从图里出，元素自身的 volume 不再起作用。
   */
  route(el: HTMLMediaElement | null): void {
    if (!el || !this.needsWebAudio || this.failed) return;
    if (!this.ctx || this.ctx.state !== 'running') return;
    if (this.routed.has(el)) return;
    try {
      const source = this.ctx.createMediaElementSource(el);
      const gain = this.ctx.createGain();
      gain.gain.value = this.volume;
      source.connect(gain).connect(this.ctx.destination);
      this.routed.set(el, { gain });
    } catch {
      // 同一个元素只能接一次；重复接入会抛，忽略即可
    }
  }

  setVolume(value: number): void {
    this.volume = Math.min(1, Math.max(0, value));
    for (const { gain } of this.routed.values()) gain.gain.value = this.volume;
  }

  /**
   * 只改某一个元素的增益。
   * 视频要随「对方说话了」自动压低，对方语音本身不能跟着变小，所以得分开调。
   */
  setVolumeFor(el: HTMLMediaElement | null, value: number): void {
    if (!el) return;
    const item = this.routed.get(el);
    if (item) item.gain.gain.value = Math.min(1, Math.max(0, value));
  }

  get current(): number {
    return this.volume;
  }
}