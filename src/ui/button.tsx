import { Slot } from '@radix-ui/react-slot';
import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import * as React from 'react';
import { cn } from '@/ui/lib/utils';

const buttonVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-sm font-medium transition-colors duration-150 disabled:pointer-events-none disabled:opacity-40 [&_svg]:shrink-0 select-none',
  {
    variants: {
      variant: {
        default:
          'border border-border-2 bg-surface-2 text-ink hover:bg-surface-3 active:translate-y-px',
        primary:
          'border border-accent bg-accent text-accent-ink font-semibold hover:bg-accent-2 hover:border-accent-2 active:translate-y-px',
        ghost: 'border border-transparent bg-transparent text-muted hover:bg-surface-2 hover:text-ink',
        outline:
          'border border-border-2 bg-transparent text-ink hover:bg-surface-2 hover:border-surface-4',
        danger:
          'border border-bad/35 bg-transparent text-bad hover:bg-bad/12 hover:border-bad/55',
        'player':
          'border border-transparent bg-transparent text-ink/90 hover:bg-white/10 hover:text-ink',
        'player-accent':
          'border border-accent bg-accent text-accent-ink font-semibold hover:bg-accent-2 hover:border-accent-2',
        'player-on': 'border border-transparent bg-ok/18 text-ok hover:bg-ok/25',
        'player-warn': 'border border-transparent bg-warn/18 text-warn hover:bg-warn/25',
      },
      size: {
        sm: 'h-8 px-3 text-[12.5px] rounded-xs [&_svg]:size-3.5',
        default: 'h-10 px-4 text-sm [&_svg]:size-4',
        lg: 'h-12 px-6 text-[15.5px] rounded-md [&_svg]:size-[18px]',
        icon: 'size-10 rounded-sm p-0 [&_svg]:size-[18px]',
        'icon-sm': 'size-8 rounded-xs p-0 [&_svg]:size-4',
        'player-icon': 'size-[38px] rounded-[10px] p-0 [&_svg]:size-[19px]',
        'player-wide': 'h-[38px] px-2.5 rounded-[10px] text-[12.5px] [&_svg]:size-[19px]',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { className, variant, size, asChild = false, type, ...props },
  ref,
) {
  const Comp = asChild ? Slot : 'button';
  return (
    <Comp
      ref={ref}
      className={cn(buttonVariants({ variant, size }), className)}
      {...(asChild ? {} : { type: type ?? 'button' })}
      {...props}
    />
  );
});

export { buttonVariants };