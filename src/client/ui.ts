/** 页面和控制器共用的小工具（纯函数，不碰 DOM）。 */

/** 状态胶囊的语义色 */
export type PillKind = '' | 'ok' | 'warn' | 'bad';

export function formatBitrate(bps: number | undefined): string {
  if (!Number.isFinite(bps) || !bps || bps <= 0) return '—';
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

/** 摄像头小窗上的角标：房主直接写房主，其他观众用 id 前 4 位区分 */
export function cameraLabel(id: string): string {
  if (id === 'host') return '房主';
  if (id === 'self') return '我';
  return `观众 ${id.slice(0, 4)}`;
}
