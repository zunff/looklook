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

function createContext(): AudioContext | null {
  try {
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    return Ctor ? new Ctor() : null;
  } catch {
    return null;
  }
}

export class SpeechDuck {
  /** 可能同时有好几个人在说话：一人一个分析器，取其中最大的电平 */
  private levels: AudioLevel[] = [];
  private timer: number | null = null;
  private gate = new SpeechGate();
  private spoken = false;
  /**
   * 所有分析器共用同一个上下文。
   * iOS Safari 一页只给几个 AudioContext，一路语音建一个的话，
   * 人一多就会把「输出音量」那条挤掉，声音直接没了。
   */
  private ctx: AudioContext | null = null;

  constructor(private readonly onSpeaking: (speaking: boolean) => void) {}

  get active(): boolean {
    return this.levels.some((level) => level.available);
  }

  /** 远端语音当前的最大电平（0–1，诊断用） */
  level(): number {
    let value = 0;
    for (const level of this.levels) value = Math.max(value, level.sample());
    return value;
  }

  /** 挂上所有远端语音流；空数组就拆掉 */
  attach(streams: Array<MediaStream | null | undefined>): void {
    this.detach();
    const live = streams.filter((stream): stream is MediaStream => !!stream);
    if (live.length === 0) return;
    this.ctx ??= createContext();
    this.levels = live
      .map((stream) => new AudioLevel(stream, this.ctx))
      .filter((level) => level.available);
    if (this.levels.length === 0) return;
    this.timer = window.setInterval(() => this.tick(), TICK_MS);
  }

  /** iOS 只认用户手势，进入页面后随便点一下就调一次 */
  resume(): void {
    if (this.ctx) void this.ctx.resume().catch(() => {});
    for (const level of this.levels) level.resume();
  }

  detach(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    for (const level of this.levels) level.dispose();
    this.levels = [];
    this.gate.reset();
    this.emit(false);
  }

  /** 页面卸载时收摊（上下文是自己建的，得自己关） */
  dispose(): void {
    this.detach();
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx) void ctx.close().catch(() => {});
  }

  private tick(): void {
    let value = 0;
    for (const level of this.levels) value = Math.max(value, level.sample());
    this.emit(this.gate.push(value, performance.now()));
  }

  private emit(next: boolean): void {
    if (this.spoken === next) return;
    this.spoken = next;
    this.onSpeaking(next);
  }
}
