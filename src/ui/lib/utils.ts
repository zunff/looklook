import { clsx } from 'clsx';
import type { ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/** shadcn 的约定：合并类名时后者覆盖前者的冲突项 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}