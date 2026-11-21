import * as React from 'react';
import type { VolumeGain } from '@/client/volume-gain';

export interface VoiceSource {
  /** 'host' 或观众的 viewerId */
  id: string;
  stream: MediaStream;
}

export interface RemoteVoicesHandle {
  /**
   * 用户手势里调用：把每个 <audio> 接进增益图。
   * iOS 上不接图就调不了音量（元素 volume 是只读的）。
   */
  routeAll(): void;
  /** 被浏览器拦下自动播放之后，用户点一下恢复 */
  playAll(): void;
}

/**
 * 多路远端语音的播放器。
 *
 * 观众之间互通之后，同一个页面上可能同时有房主 + 好几个观众在说话，
 * 所以一个人一个 <audio>。音量统一走这里的 volume，避免各处各调一套。
 */
/**
 * 槽位数固定，元素从一开始就挂在 DOM 里。
 *
 * 这不是洁癖：iOS Safari 只肯给「页面加载时就存在、并且在手势里被激活过」的
 * 媒体元素放行自动播放，动态 new 出来的 <audio> 在语音到达时 play() 会被拒，
 * 表现就是「人明明在说话，这边一点声音都没有」。
 */
const SLOTS = 4;

export const RemoteVoices = React.forwardRef<
  RemoteVoicesHandle,
  {
    sources: VoiceSource[];
    volume: number;
    gain: VolumeGain;
    /** 有任意一路真的播起来了 */
    onPlayable: () => void;
    /** 被浏览器拦下自动播放 */
    onBlocked: () => void;
  }
>(function RemoteVoices({ sources, volume, gain, onPlayable, onBlocked }, ref) {
  const els = React.useRef(new Map<string, HTMLAudioElement>());

  const applyVolume = React.useCallback(() => {
    for (const el of els.current.values()) {
      el.volume = volume;
      gain.setVolumeFor(el, volume);
    }
  }, [gain, volume]);

  React.useImperativeHandle(
    ref,
    () => ({
      routeAll: () => {
        for (const el of els.current.values()) gain.route(el);
        applyVolume();
      },
      playAll: () => {
        for (const el of els.current.values()) {
          void el
            .play()
            .then(() => onPlayable())
            .catch(() => onBlocked());
        }
      },
    }),
    [applyVolume, gain, onBlocked, onPlayable],
  );

  // 槽位 i 放第 i 路语音；多余的元素 srcObject 置空，不会出声
  React.useEffect(() => {
    for (let index = 0; index < SLOTS; index += 1) {
      const el = els.current.get(String(index));
      if (!el) continue;
      const source = sources[index];
      if (!source) {
        if (el.srcObject) el.srcObject = null;
        continue;
      }
      if (el.srcObject !== source.stream) el.srcObject = source.stream;
      void el
        .play()
        .then(() => onPlayable())
        .catch(() => onBlocked());
    }
  }, [sources, onBlocked, onPlayable]);

  React.useEffect(() => {
    applyVolume();
  }, [applyVolume, sources]);

  return (
    <>
      {Array.from({ length: SLOTS }, (_, index) => (
        <audio
          key={index}
          ref={(el) => {
            if (el) els.current.set(String(index), el);
            else els.current.delete(String(index));
          }}
          autoPlay
          playsInline
          className="pointer-events-none absolute size-px opacity-0"
        />
      ))}
    </>
  );
});
