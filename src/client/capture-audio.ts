/**
 * 「共享出去的东西里到底有没有声音」—— 整个应用最容易翻车的地方，所以单独拿出来。
 *
 * 关键事实（Chrome + macOS）：
 *   - 只有选「Chrome 标签页」并且勾选「同时分享标签页音频」才能拿到网页声音
 *   - 选「窗口」或「整个屏幕」拿不到 —— macOS 上要 Chrome 141+ 且系统 14.2+ 才支持
 *     系统音频（靠 Core Audio taps），绝大多数人没有
 *   - 那个勾选框默认可能是不勾的，不勾就得到一个零音频轨道的流，不报错，只是安静
 *
 * 所以这里不靠猜：直接读 displaySurface 和音频轨道数，给出具体原因。
 */

export type CaptureSurface = 'browser' | 'window' | 'monitor' | null;

export type CaptureProblem = 'no-audio-track' | 'wrong-surface' | 'silent';

export interface CaptureDiagnosis {
  surface: CaptureSurface;
  hasAudioTrack: boolean;
  problem: CaptureProblem | null;
  title: string;
  body: string;
}

const SURFACE_LABEL: Record<string, string> = {
  browser: '标签页',
  window: '窗口',
  monitor: '整个屏幕',
};

export function diagnoseCapture(stream: MediaStream): CaptureDiagnosis {
  const [videoTrack] = stream.getVideoTracks();
  const surface = (videoTrack?.getSettings().displaySurface ?? null) as CaptureSurface;
  const hasAudioTrack = stream.getAudioTracks().length > 0;
  const surfaceLabel = surface ? (SURFACE_LABEL[surface] ?? surface) : '未知';

  if (hasAudioTrack) {
    return {
      surface,
      hasAudioTrack,
      problem: null,
      title: '',
      body: '',
    };
  }

  if (surface === 'window' || surface === 'monitor') {
    return {
      surface,
      hasAudioTrack,
      problem: 'wrong-surface',
      title: `你共享的是「${surfaceLabel}」，这种模式拿不到网页声音`,
      body:
        'Chrome 只在共享「标签页」时提供音频选项。窗口和整个屏幕在 macOS 上都没有声音，' +
        '这是浏览器和系统的限制。请重新选择，改选「Chrome 标签页」。',
    };
  }

  return {
    surface,
    hasAudioTrack,
    problem: 'no-audio-track',
    title: '没有采集到音频轨道',
    body:
      '你选了标签页，但没勾「同时分享标签页音频」。重新选择标签页时，' +
      '注意选择框左下角那个勾选框 —— 不勾的话对方只能看到画面，听不到声音。',
  };
}

export function describeSilence(): { title: string; body: string } {
  return {
    title: '画面在播，但共享里没有声音',
    body:
      '常见原因：标签页被静音了（标签上有个小喇叭图标）、视频本身没在播、' +
      '或者播放器音量是 0。如果确认平台上一切正常，那就退回重新选择标签页，并确认勾了「同时分享标签页音频」。',
  };
}
