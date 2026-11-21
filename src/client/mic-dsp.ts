/**
 * 麦克风的「人声增强」DSP 链（全原生 Web Audio 节点，零依赖、几乎不耗电）。
 *
 *   source → 高通 80Hz → presence 提升 2.6kHz → 轻噪声门 → 增益 → 限幅 → destination
 *
 * 四段各管一件事：
 *   - 高通：桌面震动、空调、手持的低频轰鸣，说话里本来就没有，先切掉
 *   - presence：2–4kHz 是辅音和清晰度所在，抬 4dB 让人声从背景里站出来
 *   - 噪声门：低于阈值的帧压到 -10dB（不是静音，避免"呼吸感"和吞字头）
 *   - 限幅：麦克风增益调到 100% 以上时防止削顶（那是真正的失真，削了就救不回来）
 *
 * 判决逻辑复用 SpeechGate（带滞回 + hold），所以只有一份单测。
 */

import { SpeechGate } from './speech-gate.js';

/** 高通截止：低于这个频率基本只有噪音 */
const HIGH_PASS_HZ = 80;
/** presence 中心频率与增益 */
const PRESENCE_HZ = 2600;
const PRESENCE_DB = 4;
/** 限幅器：-6dB 以上开始压，比例很陡但不硬削 */
const LIMIT_THRESHOLD_DB = -6;
const LIMIT_RATIO = 16;
/** 噪声门：安静时压到多少、从多少电平开合 */
const GATE_FLOOR = 0.32;
const GATE_OPEN = 0.008;
const GATE_CLOSE = 0.004;
const GATE_HOLD_MS = 120;
const GATE_TICK_MS = 60;
const GATE_RAMP_S = 0.05;

export class MicDsp {
  private readonly source: AudioNode;
  private readonly highpass: BiquadFilterNode;
  private readonly presence: BiquadFilterNode;
  private readonly gate: GainNode;
  private readonly gain: GainNode;
  private readonly limiter: DynamicsCompressorNode;
  private readonly analyser: AnalyserNode;
  private readonly buffer: Float32Array<ArrayBuffer>;
  private readonly gateState = new SpeechGate({
    openLevel: GATE_OPEN,
    closeLevel: GATE_CLOSE,
    holdMs: GATE_HOLD_MS,
  });
  private timer: number | null = null;

  constructor(
    private readonly ctx: AudioContext,
    source: AudioNode,
    gainValue: number,
  ) {
    this.source = source;
    this.highpass = ctx.createBiquadFilter();
    this.highpass.type = 'highpass';
    this.highpass.frequency.value = HIGH_PASS_HZ;
    this.highpass.Q.value = 0.7;

    this.presence = ctx.createBiquadFilter();
    this.presence.type = 'peaking';
    this.presence.frequency.value = PRESENCE_HZ;
    this.presence.Q.value = 1.1;
    this.presence.gain.value = PRESENCE_DB;

    this.gate = ctx.createGain();
    this.gate.gain.value = 1;

    this.gain = ctx.createGain();
    this.gain.gain.value = gainValue;

    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = LIMIT_THRESHOLD_DB;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = LIMIT_RATIO;
    this.limiter.attack.value = 0.003;
    this.limiter.release.value = 0.2;

    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.buffer = new Float32Array(new ArrayBuffer(this.analyser.fftSize * 4));

    source.connect(this.highpass);
    this.highpass.connect(this.presence);
    // 旁路取一份进分析器（AnalyserNode 不消耗信号），噪声门看的是滤波后的电平
    this.presence.connect(this.analyser);
    this.presence.connect(this.gate);
    this.gate.connect(this.gain);
    this.gain.connect(this.limiter);

    this.timer = window.setInterval(() => this.tick(), GATE_TICK_MS);
  }

  get output(): AudioNode {
    return this.limiter;
  }

  setGain(value: number): void {
    this.gain.gain.value = Math.min(2, Math.max(0, value));
  }

  private tick(): void {
    this.analyser.getFloatTimeDomainData(this.buffer);
    let sum = 0;
    for (let i = 0; i < this.buffer.length; i += 1) {
      const v = this.buffer[i] ?? 0;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / this.buffer.length);
    const open = this.gateState.push(rms, performance.now());
    const target = open ? 1 : GATE_FLOOR;
    if (Math.abs(this.gate.gain.value - target) < 0.02) return;
    // 慢一点跟上，避免每个字头都被切一下
    this.gate.gain.setTargetAtTime(target, this.ctx.currentTime, GATE_RAMP_S);
  }

  close(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    try {
      this.source.disconnect(this.highpass);
      this.highpass.disconnect();
      this.presence.disconnect();
      this.gate.disconnect();
      this.gain.disconnect();
      this.limiter.disconnect();
      this.analyser.disconnect();
    } catch {
      /* 已经断了就算了 */
    }
  }
}
