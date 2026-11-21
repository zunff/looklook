import { LogOut, UserRound } from 'lucide-react';
import * as React from 'react';
import { useAccount } from '@/session/account-store';
import { refreshAccount } from '@/session/account-store';
import { logout } from '@/session/account';
import { toast } from '@/ui/toast';
import { cn } from '@/ui/lib/utils';

/**
 * 顶栏账号状态。
 *
 * 以前登录完页面一句话都不说，用户不知道自己登没登。
 * 现在三件事常驻可见：有没有登录、登录的是谁、怎么退出。
 */
export function AccountBar({ className }: { className?: string }) {
  const account = useAccount();
  const [busy, setBusy] = React.useState(false);

  if (!account || !account.enabled) return null;

  const user = account.user;

  if (!user) {
    return (
      <a
        href="/account"
        className={cn(
          'inline-flex h-9 items-center gap-1.5 rounded-pill bg-accent px-4 text-[13.5px] font-semibold text-accent-ink transition-colors hover:bg-accent-2',
          className,
        )}
      >
        <UserRound className="size-4" />
        登录
      </a>
    );
  }

  async function handleLogout(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      await logout();
      await refreshAccount();
      toast('已退出登录');
    } catch (err) {
      toast((err as Error).message || '退出失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={cn('flex items-center gap-2', className)}>
      <a
        href="/account"
        title="账号与房间管理"
        className="inline-flex h-9 max-w-[240px] items-center gap-2 rounded-pill border border-border-2 bg-surface-2 pl-1 pr-3 text-[13.5px] font-medium text-ink transition-colors hover:bg-surface-3"
      >
        <span className="grid size-7 place-items-center rounded-full bg-linear-160 from-accent to-accent-2 text-[13px] font-bold text-accent-ink">
          {user.username.slice(0, 1).toUpperCase()}
        </span>
        <span className="truncate">{user.username}</span>
        {user.role === 'admin' ? (
          <span className="rounded-pill bg-surface-4 px-1.5 py-px text-[11px] text-muted-2">管理员</span>
        ) : null}
      </a>
      <button
        type="button"
        onClick={() => void handleLogout()}
        disabled={busy}
        title="退出登录"
        aria-label="退出登录"
        className="grid size-9 place-items-center rounded-full border border-border-2 bg-surface-2 text-muted transition-colors hover:bg-surface-3 hover:text-ink disabled:opacity-50"
      >
        <LogOut className="size-4" />
      </button>
    </div>
  );
}

/** 页面顶栏：品牌 + 当前页 + 账号 */
export function AppBar({ tag, right }: { tag?: string; right?: React.ReactNode }) {
  return (
    <header className="sticky top-0 z-40 flex items-center gap-2.5 border-b border-border bg-bg/82 px-4 py-2.5 backdrop-blur-xl">
      <a href="/" className="inline-flex items-center gap-2 text-base font-semibold tracking-tight text-ink-strong hover:no-underline">
        <span className="size-2.5 rounded-full bg-accent shadow-[0_0_12px_var(--color-accent)]" />
        looklook
      </a>
      {tag ? (
        <span className="rounded-pill border border-border px-2.5 py-0.5 text-xs text-muted-2">{tag}</span>
      ) : null}
      <span className="flex-1" />
      {right}
      <AccountBar />
    </header>
  );
}