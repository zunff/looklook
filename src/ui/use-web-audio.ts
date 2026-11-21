/**
 * iOS 音频图的「解锁」：一个页面只需要挂这一个 hook。
 *
 * 三件事：
 *   - 任何一次触摸/点击都顺手试一下把 AudioContext 拉起来（iOS 只认手势）；
 *   - 从后台回来、来电结束之后 resume + 重建图，
 *     否则表现就是「图在动、声音没了」，得手动切一次后台才恢复；
 *   - 起不来就承认起不来（`routed` 变 false），退回元素播放 + 系统音量键，
 *     绝不出现「接了图却没声音」。
 */

import * as React from 'react';
import type { VolumeGain } from '@/client/volume-gain';

export interface WebAudioState {
  /** 声音是否走 Web Audio 图（桌面端元素音量够用，是 false） */
  routed: boolean;
  /** 增益图已经在跑，音量真的能调（桌面端元素本身就能调） */
  ready: boolean;
  /** 用户手势里调用（也可以直接挂在按钮上） */
  unlock: () => void;
}

export function useWebAudio(gain: VolumeGain): WebAudioState {
  const [ready, setReady] = React.useState(() => gain.ready);
  const [gaveUp, setGaveUp] = React.useState(false);

  const unlock = React.useCallback(() => {
    if (!gain.needsWebAudio || gaveUp) return;
    void gain.ensure().then((ok) => {
      setReady(ok);
      if (!ok) setGaveUp(true);
    });
  }, [gain, gaveUp]);

  React.useEffect(() => {
    if (!gain.needsWebAudio) return;

    const onGesture = (): void => {
      if (!gain.ready) unlock();
    };
    // 回到前台：上下文可能被系统挂起过，恢复 + 重建一次
    const onVisible = (): void => {
      if (document.visibilityState !== 'visible') return;
      void gain.resume().then((ok) => {
        if (!ok) return;
        setReady(true);
        setGaveUp(false);
      });
    };

    document.addEventListener('pointerdown', onGesture, true);
    document.addEventListener('touchend', onGesture, true);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);

    // 开屏先试一把：用户之前对这个站点交互过的话，浏览器会直接放行；
    // 没交互过就别建上下文（iOS 上建出来也是 suspended），等第一次手势
    const activation = (navigator as { userActivation?: { hasBeenActive: boolean } }).userActivation;
    if (!activation || activation.hasBeenActive) {
      void gain.resume().then((ok) => {
        if (ok) setReady(true);
      });
    }

    return () => {
      document.removeEventListener('pointerdown', onGesture, true);
      document.removeEventListener('touchend', onGesture, true);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [gain, unlock]);

  return {
    routed: gain.needsWebAudio && !gaveUp,
    ready: !gain.needsWebAudio || ready,
    unlock,
  };
}