import * as React from 'react';
import { cn } from '@/ui/lib/utils';

/**
 * 极简 toast：控制器（非 React 代码）也能直接调用 toast()。
 * 页面里只要渲染一次 <Toaster />。
 */
interface ToastItem {
  id: number;
  text: string;
}

let items: ToastItem[] = [];
let seq = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function toast(text: string, ms = 3200): void {
  if (!text) return;
  const id = ++seq;
  items = [...items, { id, text }].slice(-3);
  emit();
  window.setTimeout(() => {
    items = items.filter((item) => item.id !== id);
    emit();
  }, ms);
}

function useToasts(): ToastItem[] {
  return React.useSyncExternalStore(subscribe, () => items, () => items);
}

export function Toaster({ className }: { className?: string }) {
  const list = useToasts();
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        'pointer-events-none fixed inset-x-0 bottom-[max(24px,var(--safe-bottom))] z-[60] flex flex-col items-center gap-2 px-4',
        className,
      )}
    >
      {list.map((item) => (
        <div
          key={item.id}
          className="max-w-[min(560px,calc(100vw-40px))] rounded-pill border border-border-2 bg-surface-3/97 px-5 py-2.5 text-center text-[13.5px] text-ink shadow-lift animate-[toast-in_240ms_var(--ease-out-soft)] backdrop-blur-md"
        >
          {item.text}
        </div>
      ))}
    </div>
  );
}