import * as React from 'react';
import type { VolumeGain } from '@/client/volume-gain';

export interface VoiceSource {
  /** 'host' 或观众的 viewerId */
  id: string;
  stream: MediaStream;
}

export interface RemoteVoicesHandle {
  /** 被浏览器拦下自动播放之后，用户点一下恢复 */
  playAll(): void;
}

/**
 * 多路远端语音的播放器。
 *
 * 观众之间互通之后，同一个页面上可能同时有房主 + 好几个观众在说话，
 * 所以一个人一路。两种播法：
 *
 *   - 桌面 / Android：一个 `<audio>` 播一路，音量走元素 `.volume`；
 *   - iOS：`<audio>` 完全不参与，语音流直接接进 Web Audio 增益图
 *     （见 `volume-gain.ts`）。iOS 上媒体元素的远端流既调不了音量，
 *     又会被自动播放策略卡住，绕开它反而最省事。
 */
/**
 * 槽位数固定，元素从一开始就挂在 DOM 里。
 *
 * 这是给「元素播」那条路准备的：换流时复用同一个元素，不会因为动态 new
 * 出来的 `<audio>` 没被手势激活过而被自动播放策略拒掉。
 */
const SLOTS = 4;

export const RemoteVoices = React.forwardRef<
  RemoteVoicesHandle,
  {
    sources: VoiceSource[];
    volume: number;
    gain: VolumeGain;
    /** true：声音走 Web Audio 图（iOS），`<audio>` 不挂流 */
    webAudio: boolean;
    /** 有任意一路真的播起来了 */
    onPlayable: () => void;
    /** 被浏览器拦下自动播放 */
    onBlocked: () => void;
  }
>(function RemoteVoices({ sources, volume, gain, webAudio, onPlayable, onBlocked }, ref) {
  const els = React.useRef(new Map<string, HTMLAudioElement>());

  const applyVolume = React.useCallback(() => {
    if (webAudio) {
      // 语音不跟着画面压低，只跟总音量
      gain.setVolume(volume);
      return;
    }
    for (const el of els.current.values()) el.volume = volume;
  }, [gain, volume, webAudio]);

  const playElements = React.useCallback((): void => {
    for (const el of els.current.values()) {
      if (!el.srcObject) continue;
      void el
        .play()
        .then(() => onPlayable())
        .catch(() => onBlocked());
    }
  }, [onBlocked, onPlayable]);

  React.useImperativeHandle(
    ref,
    () => ({
      playAll: () => {
        if (webAudio) {
          // 图没起来就没得播，交给页面上的「点一下恢复」
          void gain.ensure();
          return;
        }
        playElements();
      },
    }),
    [gain, playElements, webAudio],
  );

  /**
   * 语音到达时那次 `play()` 在手机上多半会被自动播放策略拒掉。
   *
   * 以前只有「点画面」和右上角那个小喇叭会重试，用户不知道要点，就一直没声音
   * —— 所以这里挂一个页面级的手势重试：随便点一下（点空白、点控制条、发弹幕都算）
   * 就把每一路 `<audio>` 再播一次。已经在播的元素上再 `play()` 是幂等的。
   */
  React.useEffect(() => {
    if (webAudio) return;
    const retry = (): void => playElements();
    document.addEventListener('pointerdown', retry, true);
    document.addEventListener('touchend', retry, true);
    return () => {
      document.removeEventListener('pointerdown', retry, true);
      document.removeEventListener('touchend', retry, true);
    };
  }, [playElements, webAudio]);

  // 元素播放这条路：槽位 i 放第 i 路语音，多余的元素 srcObject 置空，不会出声
  React.useEffect(() => {
    if (webAudio) {
      // iOS 走增益图，元素别抢声音
      for (const el of els.current.values()) {
        if (el.srcObject) el.srcObject = null;
      }
      return;
    }
    for (let index = 0; index < SLOTS; index += 1) {
      const el = els.current.get(String(index));
      if (!el) continue;
      const source = sources[index];
      if (!source) {
        if (el.srcObject) el.srcObject = null;
        continue;
      }
      if (el.srcObject !== source.stream) el.srcObject = source.stream;
    }
    playElements();
  }, [sources, webAudio, playElements]);

  // iOS：每一路语音直接接进增益图（幂等，换流/关麦自己会拆）
  React.useEffect(() => {
    if (!webAudio) return;
    gain.retain(
      'voice',
      sources.map((source) => source.stream),
    );
  }, [gain, sources, webAudio]);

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
