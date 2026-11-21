/**
 * 「在说话 / 安静」的判决器：纯状态机，方便单测。
 *
 * 电平带滞回：高于 openLevel 立刻算说话，低于 closeLevel 且安静够久才算不说话，
 * 中间那段维持原判 —— 一段话里的字间停顿不该把视频音量来回拉扯。
 */

export interface SpeechGateOptions {
  /** 高于它就开口 */
  openLevel: number;
  /** 低于它才往「安静」走 */
  closeLevel: number;
  /** 安静多久才真的关掉，给句子之间的停顿留余地 */
  holdMs: number;
}

export const SPEECH_GATE_DEFAULTS: SpeechGateOptions = {
  openLevel: 0.18,
  closeLevel: 0.1,
  holdMs: 500,
};

export class SpeechGate {
  private readonly options: SpeechGateOptions;
  private speaking = false;
  private quietSince = 0;

  constructor(options: Partial<SpeechGateOptions> = {}) {
    this.options = { ...SPEECH_GATE_DEFAULTS, ...options };
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  /** 喂一帧电平（0..1）和当前时间（ms），返回这一帧之后算不算在说话 */
  push(level: number, now: number): boolean {
    const { openLevel, closeLevel, holdMs } = this.options;
    if (level >= openLevel) {
      this.quietSince = 0;
      this.speaking = true;
      return true;
    }
    if (!this.speaking) return false;
    // 已经在说话：只有掉到 closeLevel 以下才开始计安静时长。
    // 中间带既不重置计时也不重新计数 —— 否则底噪一直擦边就永远关不掉。
    if (level < closeLevel && !this.quietSince) this.quietSince = now;
    if (this.quietSince && now - this.quietSince >= holdMs) this.speaking = false;
    return this.speaking;
  }

  reset(): void {
    this.speaking = false;
    this.quietSince = 0;
  }
}
