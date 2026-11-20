/**
 * 麦克风采集 + 本地电平表。
 *
 * 视频平台的原始音频我们是通过标签页共享拿到的（echoCancellation 全关），
 * 但麦克风必须反过来 —— 全开，否则房主外放的声音会被麦克风收进去形成回声。
 */

import { AudioLevel } from './audio-level.js';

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
  private level: AudioLevel | null = null;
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
    this.level?.dispose();
    this.level = new AudioLevel(stream);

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

  sampleLevel(): number {
    return this.level?.sample() ?? 0;
  }

  close(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.track = null;
    this.level?.dispose();
    this.level = null;
  }
}
