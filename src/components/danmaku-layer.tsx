import * as React from 'react';
import { cn } from '@/ui/lib/utils';

export interface DanmakuHandle {
  spawn: (text: string, small?: boolean) => void;
}

/**
 * 弹幕层。刻意保留命令式实现：这里只关心「往 DOM 里塞一个带动画的节点」，
 * 走 React 渲染反而每次都要重建整棵树。
 */
export const DanmakuLayer = React.forwardRef<
  DanmakuHandle,
  { enabled: boolean; className?: string }
>(function DanmakuLayer({ enabled, className }, ref) {
  const layerRef = React.useRef<HTMLDivElement>(null);
  const laneUntil = React.useRef<number[]>([]);

  React.useImperativeHandle(ref, () => ({
    spawn(text, small = false) {
      const layer = layerRef.current;
      if (!layer || !enabled) return;
      if (!layer.clientWidth || !layer.clientHeight) return;

      const lanes = Math.max(1, Math.floor((layer.clientHeight * 0.65) / 34));
      const now = performance.now();
      const lane = Array.from({ length: lanes }, (_, i) => i).find(
        (i) => (laneUntil.current[i] ?? 0) <= now,
      );
      // 撑满时不硬塞，避免两条弹幕叠在一起（完整内容仍在聊天记录里）
      if (lane === undefined) return;

      const el = document.createElement('span');
      el.className = cn('danmaku-item', small ? 'text-[15px]' : 'text-[19px]');
      el.textContent = String(text).slice(0, 100);
      el.style.top = `${8 + lane * 34}px`;
      layer.appendChild(el);

      const distance = layer.clientWidth + el.offsetWidth;
      const duration = (distance / 90) * 1000; // 恒定像素速度，后面的弹幕不会追尾
      el.style.setProperty('--danmaku-distance', `${-distance}px`);
      el.style.animationDuration = `${duration}ms`;
      laneUntil.current[lane] = now + ((el.offsetWidth + 36) / 90) * 1000;

      const remove = (): void => el.remove();
      el.addEventListener('animationend', remove, { once: true });
      window.setTimeout(remove, duration + 1000);
      if (layer.childElementCount > 40) layer.firstElementChild?.remove();
    },
  }), [enabled]);

  React.useEffect(() => {
    if (enabled) return;
    layerRef.current?.replaceChildren();
    laneUntil.current = [];
  }, [enabled]);

  return (
    <div
      ref={layerRef}
      className={cn('pointer-events-none absolute inset-0 z-[4] overflow-hidden', className)}
      hidden={!enabled}
    />
  );
});