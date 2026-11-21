import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import * as React from 'react';
import { cn } from '@/ui/lib/utils';

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

/** 弹层两种形态：居中对话框，和手机上贴底的抽屉 */
type Placement = 'center' | 'bottom';

const placementClasses: Record<Placement, string> = {
  center:
    'left-1/2 top-1/2 w-[min(440px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 rounded-lg animate-[pop-in_180ms_var(--ease-out-soft)]',
  bottom:
    'inset-x-2 bottom-2 w-auto max-h-[80dvh] translate-y-0 rounded-lg animate-[sheet-up_220ms_var(--ease-out-soft)] ' +
    'sm:inset-x-auto sm:left-1/2 sm:top-1/2 sm:bottom-auto sm:w-[min(440px,calc(100vw-32px))] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:animate-[pop-in_180ms_var(--ease-out-soft)]',
};

export const DialogContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    placement?: Placement;
    hideClose?: boolean;
  }
>(function DialogContent({ className, children, placement = 'center', hideClose, ...props }, ref) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/72 backdrop-blur-sm animate-[fade-in_160ms_ease-out]" />
      <DialogPrimitive.Content
        ref={ref}
        className={cn(
          'fixed z-50 flex flex-col gap-3 overflow-y-auto border border-border-2 bg-surface p-5 shadow-float outline-none',
          placementClasses[placement],
          className,
        )}
        {...props}
      >
        {children}
        {hideClose ? null : (
          <DialogPrimitive.Close
            aria-label="关闭"
            className="absolute right-3 top-3 grid size-8 place-items-center rounded-xs text-muted-2 transition-colors hover:bg-surface-3 hover:text-ink"
          >
            <X className="size-4" />
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
});

export function DialogTitle({ className, ...props }: React.ComponentPropsWithoutRef<'h2'>) {
  return <h2 className={cn('text-[17px] font-semibold text-ink-strong', className)} {...props} />;
}

export function DialogDescription({ className, ...props }: React.ComponentPropsWithoutRef<'p'>) {
  return <p className={cn('text-[13.5px] text-muted', className)} {...props} />;
}