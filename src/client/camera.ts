/**
 * 摄像头采集。
 *
 * 分辨率刻意压低（640×480 / 24fps）：这是个画中画小窗，不是主画面。
 * 给摄像头 1080p 只会白白抢走屏幕共享的码率，而屏幕上那才是要看的东西。
 */

const CAMERA_CONSTRAINTS: MediaStreamConstraints = {
  video: {
    width: { ideal: 640, max: 1280 },
    height: { ideal: 480, max: 720 },
    frameRate: { ideal: 24, max: 30 },
    facingMode: 'user',
  },
  audio: false,
};

export class Camera {
  private mediaStream: MediaStream | null = null;
  private track: MediaStreamTrack | null = null;
  private enabledState = true;

  get videoTrack(): MediaStreamTrack | null {
    return this.track && this.track.readyState === 'live' ? this.track : null;
  }

  get stream(): MediaStream | null {
    return this.mediaStream;
  }

  get isOpen(): boolean {
    return this.videoTrack !== null;
  }

  get enabled(): boolean {
    return this.enabledState;
  }

  async open(): Promise<MediaStreamTrack> {
    if (this.isOpen && this.track) {
      this.setEnabled(true);
      return this.track;
    }

    const stream = await navigator.mediaDevices.getUserMedia(CAMERA_CONSTRAINTS);
    const [track] = stream.getVideoTracks();
    if (!track) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('没有拿到摄像头轨道');
    }

    this.mediaStream = stream;
    this.track = track;
    this.enabledState = true;

    track.addEventListener('ended', () => {
      this.track = null;
    });

    return track;
  }

  /** 关摄像头用 enabled 开关，不断流也不重协商；对端会收到黑帧 */
  setEnabled(enabled: boolean): void {
    this.enabledState = enabled;
    if (this.track) this.track.enabled = enabled;
  }

  close(): void {
    this.mediaStream?.getTracks().forEach((t) => t.stop());
    this.mediaStream = null;
    this.track = null;
  }
}
