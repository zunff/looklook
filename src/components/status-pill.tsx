import * as React from 'react';
import { cn } from '@/ui/lib/utils';

export type PillKind = '' | 'ok' | 'warn' | 'bad';

const dot: Record<PillKind, string> = {
  '': 'bg-muted-2',
  ok: 'bg-ok shadow-[0_0_7px_rgba(124,207,155,0.8)]',
  warn: 'bg-warn',
  bad: 'bg-bad',
};

const skin: Record<PillKind, string> = {
  '': 'text-muted border-border bg-surface-2/85',
  ok: 'text-ok border-ok/35 bg-ok/10',
  warn: 'text-warn border-warn/35 bg-warn/10',
  bad: 'text-bad border-bad/35 bg-bad/10',
};

export function StatusPill({
  text,
  kind = '',
  className,
  hidden,
}: {
  text: string;
  kind?: PillKind;
  className?: string;
  hidden?: boolean;
}) {
  if (hidden) return null;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-pill border px-2.5 py-0.5 text-[12px] font-medium backdrop-blur-md',
        skin[kind],
        className,
      )}
    >
      <span className={cn('size-1.5 shrink-0 rounded-full', dot[kind])} />
      {text}
    </span>
  );
}