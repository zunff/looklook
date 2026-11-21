/**
 * iOS 音频图的「解锁」：一个页面只需要挂这一个 hook。
 *
 * 三件事：
 *   - 任何一次触摸/点击都顺手试一下把 AudioContext 拉起来（iOS 只认手势）；
 *   - 从后台回来、来电结束之后 resume + 重建图，
 *     否则表现就是「图在动、声音没了」，得手动切一次后台才恢复；
 *   - 图没起来之前，页面上的声音继续走媒体元素（`routed === false`），
 *     起来了再整体切到图上 —— 绝不出现「接了图却没声音」。
 */

import * as React from 'react';
import type { VolumeGain } from '@/client/volume-gain';

export interface WebAudioState {
  /** 声音是否走 Web Audio 图；false 就是还在用媒体元素（桌面端一直是 false） */
  routed: boolean;
  /** 音量真的能靠这个图调（桌面端元素本身就能调） */
  ready: boolean;
  /** 用户手势里调用（也可以直接挂在按钮上） */
  unlock: () => void;
}

export function useWebAudio(gain: VolumeGain): WebAudioState {
  const [ready, setReady] = React.useState(() => gain.ready);
  const unlocking = React.useRef(false);

  const unlock = React.useCallback(() => {
    if (!gain.needsWebAudio || unlocking.current) return;
    unlocking.current = true;
    void gain.ensure().then((ok) => {
      unlocking.current = false;
      setReady(ok);
    });
  }, [gain]);

  React.useEffect(() => {
    if (!gain.needsWebAudio) return;

    const onGesture = (): void => {
      // 没起来就一直试：iOS 上有时要多点几下才肯给音频会话
      if (!gain.ready) unlock();
    };
    // 回到前台：上下文可能被系统挂起过，恢复 + 重建一次
    const onVisible = (): void => {
      if (document.visibilityState !== 'visible') return;
      void gain.resume().then((ok) => setReady(ok));
    };

    // 覆盖面尽量宽：手势类型在不同 iOS 版本上认的不一样，
    // touchstart 最先触发，click/keydown 兜住 webview 里拿不到 pointer 的情况
    const GESTURES = ['pointerdown', 'touchstart', 'touchend', 'click', 'keydown'] as const;
    for (const type of GESTURES) document.addEventListener(type, onGesture, true);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);

    return () => {
      for (const type of GESTURES) document.removeEventListener(type, onGesture, true);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [gain, unlock]);

  return {
    // 只有图真的在跑才把声音交给它；没跑起来就老老实实用媒体元素
    routed: gain.needsWebAudio && ready,
    ready: !gain.needsWebAudio || ready,
    unlock,
  };
}