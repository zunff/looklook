/**
 * 「对方在说话」检测：给自动压低视频音量用的。
 *
 * 只用 AnalyserNode 读能量，不接 destination —— 一接出来本机就听到自己的回声。
 * 判决带滞回：开口阈值高、闭嘴阈值低，中间那段保持原状，免得一句话被切成十几段。
 * AudioContext 在 iOS 上要手势才能跑，所以页面里点一下的时候调 resume()。
 */

import { AudioLevel } from './audio-level.js';
import { SpeechGate } from './speech-gate.js';

const TICK_MS = 120;

export class SpeechDuck {
  private level: AudioLevel | null = null;
  private timer: number | null = null;
  private gate = new SpeechGate();
  private spoken = false;

  constructor(private readonly onSpeaking: (speaking: boolean) => void) {}

  get active(): boolean {
    return this.level?.available ?? false;
  }

  /** 挂上对方语音流；传 null 就拆掉 */
  attach(stream: MediaStream | null): void {
    this.detach();
    if (!stream) return;
    this.level = new AudioLevel(stream);
    if (!this.level.available) {
      this.level = null;
      return;
    }
    this.timer = window.setInterval(() => this.tick(), TICK_MS);
  }

  /** iOS 只认用户手势，进入页面后随便点一下就调一次 */
  resume(): void {
    this.level?.resume();
  }

  detach(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    this.level?.dispose();
    this.level = null;
    this.gate.reset();
    this.emit(false);
  }

  private tick(): void {
    const value = this.level?.sample() ?? 0;
    this.emit(this.gate.push(value, performance.now()));
  }

  private emit(next: boolean): void {
    if (this.spoken === next) return;
    this.spoken = next;
    this.onSpeaking(next);
  }
}
