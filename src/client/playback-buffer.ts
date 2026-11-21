/** WebRTC 缓冲偏好：新 API 用毫秒，旧 Chromium API 用秒。不是实测延迟。 */
export type BufferReceiver = {
  jitterBufferTarget?: number | null;
  playoutDelayHint?: number | null;
};

export function setReceiverBuffer(receiver: BufferReceiver, targetMs: number): boolean {
  if (!Number.isFinite(targetMs) || targetMs < 0 || targetMs > 4000) return false;
  try {
    if ('jitterBufferTarget' in receiver) {
      receiver.jitterBufferTarget = targetMs;
      return true;
    }
  } catch { /* 尝试旧版 API */ }
  try {
    if ('playoutDelayHint' in receiver) {
      receiver.playoutDelayHint = targetMs / 1000;
      return true;
    }
  } catch { /* 不支持时保持浏览器默认播放 */ }
  return false;
}
