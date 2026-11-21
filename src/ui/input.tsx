import * as React from 'react';
import { cn } from '@/ui/lib/utils';

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  function Input({ className, ...props }, ref) {
    return (
      <input
        ref={ref}
        className={cn(
          'h-11 w-full min-w-0 rounded-sm border border-border-2 bg-surface-2 px-3 text-[15px] text-ink',
          'placeholder:text-muted-2 transition-colors',
          'focus:border-accent focus:bg-surface-3 focus:outline-none',
          'disabled:opacity-50',
          className,
        )}
        {...props}
      />
    );
  },
);

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(function Textarea({ className, ...props }, ref) {
  return (
    <textarea
      ref={ref}
      className={cn(
        'w-full min-w-0 rounded-sm border border-border-2 bg-surface-2 px-3 py-2 text-[15px] text-ink',
        'placeholder:text-muted-2 transition-colors',
        'focus:border-accent focus:bg-surface-3 focus:outline-none',
        className,
      )}
      {...props}
    />
  );
});

export const Select = React.forwardRef<
  HTMLSelectElement,
  React.SelectHTMLAttributes<HTMLSelectElement>
>(function Select({ className, ...props }, ref) {
  return (
    <select
      ref={ref}
      className={cn(
        'h-11 w-full min-w-0 appearance-none rounded-sm border border-border-2 bg-surface-2 px-3 pr-8 text-[15px] text-ink',
        'bg-[length:5px_5px,5px_5px] bg-[position:calc(100%-16px)_19px,calc(100%-11px)_19px] bg-no-repeat',
        'bg-[image:linear-gradient(45deg,transparent_50%,var(--color-muted)_50%),linear-gradient(135deg,var(--color-muted)_50%,transparent_50%)]',
        'focus:border-accent focus:bg-surface-3 focus:outline-none',
        className,
      )}
      {...props}
    />
  );
});