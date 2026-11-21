import * as React from 'react';
import { cn } from '@/ui/lib/utils';

/**
 * 电平条。用 rAF 直接写 CSS 变量，不走 React 渲染 —— 每秒 60 次重渲染太浪费。
 */
export function MicMeter({
  sample,
  className,
  label,
}: {
  sample: () => number;
  className?: string;
  label?: string;
}) {
  const ref = React.useRef<HTMLSpanElement>(null);

  React.useEffect(() => {
    let raf = 0;
    const tick = (): void => {
      const el = ref.current;
      if (el) el.style.setProperty('--level', Math.max(0, Math.min(1, sample())).toFixed(3));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [sample]);

  return (
    <span
      ref={ref}
      aria-hidden="true"
      aria-label={label}
      className={cn('inline-flex h-[18px] items-end gap-[3px]', className)}
      style={{ ['--level' as string]: 0 }}
    >
      {[5, 9, 13, 9, 5].map((max, index) => (
        <i
          key={index}
          className="block w-[3px] rounded-[2px] bg-ok transition-[height,opacity] duration-75"
          style={{
            height: `calc(4px + var(--level, 0) * ${max}px)`,
            opacity: 'calc(0.3 + var(--level, 0) * 0.7)',
          }}
        />
      ))}
    </span>
  );
}