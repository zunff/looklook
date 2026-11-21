export type VideoQuality = 'auto' | '720p' | '1080p';
export const isVideoQuality = (value: unknown): value is VideoQuality => value === 'auto' || value === '720p' || value === '1080p';
/** 只下采样，不把低清源伪装成高清。每位观众独立设置。 */
export function resolutionScale(sourceHeight: number, quality: VideoQuality): number {
  if (quality === 'auto' || !Number.isFinite(sourceHeight) || sourceHeight <= 0) return 1;
  return Math.max(1, sourceHeight / (quality === '720p' ? 720 : 1080));
}
export function readQuality(roomId: string, storage: Pick<Storage, 'getItem'>): VideoQuality {
  try { const value = storage.getItem('looklook.quality.' + roomId); return isVideoQuality(value) ? value : 'auto'; } catch { return 'auto'; }
}
