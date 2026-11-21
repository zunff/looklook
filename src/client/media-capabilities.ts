/** 浏览器媒体能力探测。 */

/**
 * 能不能用 JS 改媒体元素音量。
 *
 * iOS Safari 里 HTMLMediaElement.volume 是只读的：赋值被静默忽略，
 * 声音只跟系统音量键走。这里用一个游离元素试一下，避免在界面上假装能调。
 */
export function canControlElementVolume(): boolean {
  try {
    const probe = document.createElement('video');
    probe.volume = 0.42;
    return Math.abs(probe.volume - 0.42) < 0.01;
  } catch {
    return false;
  }
}
