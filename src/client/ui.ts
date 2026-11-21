/** 页面和控制器共用的小工具（纯函数，不碰 DOM）。 */

/** 状态胶囊的语义色 */
export type PillKind = '' | 'ok' | 'warn' | 'bad';

export function formatBitrate(bps: number | undefined): string {
  if (!Number.isFinite(bps) || !bps || bps <= 0) return '—';
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}
