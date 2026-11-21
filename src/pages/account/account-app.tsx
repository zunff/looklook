import { ArrowRight, ExternalLink } from 'lucide-react';
import * as React from 'react';
import { AppBar } from '@/components/account-bar';
import {
  claimRoom,
  deleteRoom,
  hostKeyFor,
  listRooms,
  login,
  logout,
  register,
} from '@/session/account';
import type { ManagedRoom } from '@/session/account';
import { refreshAccount, useAccount } from '@/session/account-store';
import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import { Toaster, toast } from '@/ui/toast';
import { cn } from '@/ui/lib/utils';

export function AccountApp() {
  const account = useAccount();
  const [username, setUsername] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [status, setStatus] = React.useState('');
  const [rooms, setRooms] = React.useState<ManagedRoom[]>([]);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [query, setQuery] = React.useState('');

  const user = account?.user ?? null;

  const loadRooms = React.useCallback(async () => {
    try {
      setRooms(await listRooms());
    } catch (err) {
      setStatus((err as Error).message);
    }
  }, []);

  React.useEffect(() => {
    if (user) void loadRooms();
    if (!user) {
      setRooms([]);
      setSelected(new Set());
    }
  }, [user, loadRooms]);

  const run = async (action: () => Promise<string | void>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setStatus('处理中…');
    try {
      const message = await action();
      setStatus(typeof message === 'string' ? message : '');
    } catch (err) {
      setStatus((err as Error).message || '网络错误');
    } finally {
      setBusy(false);
    }
  };

  const submitLogin = (): void =>
    void run(async () => {
      await login(username.trim(), password);
      setPassword('');
      await refreshAccount();
      return `已登录为 ${username.trim()}`;
    });

  const submitRegister = (): void =>
    void run(async () => {
      await register(username.trim(), password);
      setPassword('');
      await refreshAccount();
      return `账号 ${username.trim()} 已创建，并已登录`;
    });

  const doLogout = (): void =>
    void run(async () => {
      await logout();
      sessionStorage.removeItem('looklook.accountRoom');
      await refreshAccount();
      return '已退出登录';
    });

  const claim = (): void =>
    void run(async () => {
      type Stored = { roomId?: string; hostKey?: string } | null;
      let stored: Stored = null;
      try {
        stored = JSON.parse(localStorage.getItem('looklook.host') || 'null') as Stored;
      } catch {
        stored = null;
      }
      if (!stored?.roomId || !stored.hostKey) {
        throw new Error('本浏览器没有旧的房主凭证，请在原来创建房间的浏览器登录后认领');
      }
      if (!window.confirm(`将 ${stored.roomId} 绑定到账号 ${user?.username}？`)) return;
      await claimRoom(stored.roomId, stored.hostKey);
      await loadRooms();
      return `已将 ${stored.roomId} 绑定到你的账号`;
    });

  const openHost = (room: ManagedRoom): void =>
    void run(async () => {
      const credentials = await hostKeyFor(room.id);
      sessionStorage.setItem('looklook.accountRoom', JSON.stringify(credentials));
      localStorage.setItem('looklook.host', JSON.stringify(credentials));
      location.href = '/host';
    });

  const removeRoom = (room: ManagedRoom): void =>
    void run(async () => {
      const answer = window.prompt(
        `删除「${room.name}」不可撤销，将断开房主和 ${room.viewerCount} 位观众。\n请输入房间码 ${room.id} 确认：`,
      );
      if (answer !== room.id) return;
      await deleteRoom(room.id, answer);
      await loadRooms();
      return `已删除 ${room.id}`;
    });

  const removeSelected = (): void =>
    void run(async () => {
      const ids = [...selected];
      if (!ids.length) throw new Error('请先选择房间');
      const online = rooms.filter((r) => selected.has(r.id) && (r.hostOnline || r.viewerCount)).length;
      const answer = window.prompt(
        `永久删除 ${ids.length} 个房间，其中 ${online} 个正在使用。此操作会断开所有连接！\n请输入 DELETE 确认：`,
      );
      if (answer !== 'DELETE') return;
      for (const id of ids) await deleteRoom(id, id);
      setSelected(new Set());
      await loadRooms();
      return `已删除 ${ids.length} 个房间`;
    });

  const filtered = rooms.filter((room) => {
    const q = query.trim().toLowerCase();
    return !q || room.id.includes(q) || room.name.toLowerCase().includes(q);
  });

  const enabled = account?.enabled ?? false;

  return (
    <div className="min-h-full">
      <AppBar tag="账号" />

      <main className="mx-auto w-full max-w-[1040px] px-4 py-7 sm:px-5">
        <h1 className="mb-1.5 text-[25px] font-semibold tracking-tight text-ink-strong">账号与房间</h1>
        <p className="mb-1 max-w-[62ch] text-[15px] text-muted">
          登录状态保持 {account?.sessionDays || 30} 天。房间归属绑定账号，换台电脑登录也能管理自己的房间。
        </p>
        {status ? <p className="mb-4 text-[13.5px] text-warn">{status}</p> : <div className="mb-4" />}

        {!enabled ? (
          <section className="rounded-lg border border-warn/32 bg-warn/8 px-5 py-4">
            <h2 className="m-0 mb-1.5 text-[15px] font-semibold text-warn">账号系统还没启用</h2>
            <p className="m-0 text-[13.5px] text-warn/80">
              服务端没有配置数据库（DB_HOST 等环境变量），现在只能用本机凭证当房主。
            </p>
          </section>
        ) : !user ? (
          <section className="rounded-lg border border-border bg-surface px-5 py-4 shadow-soft">
            <h2 className="m-0 mb-3 text-[15px] font-semibold">登录 / 注册</h2>
            <form
              className="flex max-w-[440px] flex-col gap-3.5"
              onSubmit={(event) => {
                event.preventDefault();
                submitLogin();
              }}
            >
              <label className="flex flex-col gap-1.5">
                <span className="text-[12.5px] text-muted-2">用户名</span>
                <Input
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  placeholder="3–32 位字母、数字、_ 或 -"
                  autoComplete="username"
                  minLength={3}
                  maxLength={32}
                  required
                />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-[12.5px] text-muted-2">密码</span>
                <Input
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="至少 8 位"
                  autoComplete="current-password"
                  minLength={8}
                  maxLength={128}
                  required
                />
              </label>
              <div className="flex gap-2.5">
                <Button type="submit" variant="primary" disabled={busy}>
                  登录
                </Button>
                <Button type="button" onClick={submitRegister} disabled={busy}>
                  注册新账号
                </Button>
              </div>
            </form>
          </section>
        ) : (
          <>
            <section className="mb-3.5 rounded-lg border border-border bg-surface px-5 py-4 shadow-soft">
              <div className="flex flex-wrap items-center gap-3.5">
                <div className="grid size-12 shrink-0 place-items-center rounded-full bg-[linear-gradient(160deg,var(--color-accent),var(--color-accent-2))] text-[19px] font-bold text-accent-ink">
                  {user.username.slice(0, 1).toUpperCase()}
                </div>
                <div className="min-w-[180px] flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="text-[17px] font-semibold text-ink-strong">{user.username}</strong>
                    <span className="rounded-pill bg-surface-3 px-2 py-0.5 text-[12px] text-muted">
                      {user.role === 'admin' ? '管理员' : '普通用户'}
                    </span>
                  </div>
                  <p className="m-0 mt-0.5 text-[13px] text-muted">
                    登录状态保持 {account?.sessionDays || 30} 天，随时可以退出。
                  </p>
                </div>
                <Button size="sm" onClick={doLogout} disabled={busy}>
                  退出登录
                </Button>
              </div>

              <div className="mt-4 flex flex-wrap items-center gap-2.5">
                <Button variant="primary" asChild>
                  <a href="/host">
                    打开房主端
                    <ArrowRight className="size-4" />
                  </a>
                </Button>
                <Button variant="outline" onClick={claim} disabled={busy}>
                  认领本浏览器原有的房间
                </Button>
              </div>
              <p className="mt-2.5 text-[13px] text-muted-2">
                认领需要原来的房主凭证（存在创建房间的那台浏览器里），只有观众密码认领不了。
              </p>
            </section>

            <section className="rounded-lg border border-border bg-surface px-5 py-4 shadow-soft">
              <div className="mb-3 flex flex-wrap items-center gap-2.5">
                <h2 className="m-0 text-[15px] font-semibold">
                  {user.role === 'admin' ? '全部房间' : '我的房间'}
                </h2>
                <span className="flex-1" />
                <Button size="sm" variant="ghost" onClick={() => void loadRooms()}>
                  刷新
                </Button>
              </div>

              <Input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="房间名称或房间码"
                className="mb-3"
              />

              <div className="mb-3 flex flex-wrap gap-2.5">
                <Button
                  size="sm"
                  onClick={() => setSelected(new Set(filtered.map((room) => room.id)))}
                >
                  选择当前结果
                </Button>
                <Button size="sm" variant="danger" onClick={removeSelected} disabled={busy}>
                  删除选中房间
                </Button>
              </div>
              <p className="m-0 mb-3 text-[13px] text-muted-2">
                删除不可撤销，并会立即断开房间内所有人的连接。
              </p>

              {filtered.length === 0 ? (
                <p className="m-0 py-4 text-[13px] text-muted-2">
                  {rooms.length ? '没有匹配的房间。' : '还没有房间，去房主端建一个吧。'}
                </p>
              ) : (
                <div>
                  {filtered.map((room) => (
                    <article
                      key={room.id}
                      className="flex flex-wrap items-center gap-3 border-b border-border py-3 last:border-0 last:pb-0"
                    >
                      <input
                        type="checkbox"
                        aria-label={`选择 ${room.name}`}
                        checked={selected.has(room.id)}
                        onChange={(event) => {
                          const next = new Set(selected);
                          if (event.target.checked) next.add(room.id);
                          else next.delete(room.id);
                          setSelected(next);
                        }}
                        className="size-5 accent-accent"
                      />
                      <div className="min-w-[170px] flex-1">
                        <strong className="text-[14.5px] font-medium">{room.name}</strong>
                        <small className="mt-0.5 block text-[12.5px] text-muted">
                          {room.id} · 房主：{room.owner || '尚未绑定账号'} ·{' '}
                          {room.hostOnline ? '房主在线' : '房主离线'} · {room.viewerCount} 位观众
                        </small>
                      </div>
                      <Button size="sm" onClick={() => openHost(room)} disabled={busy}>
                        进入房主端
                        <ExternalLink className="size-3.5" />
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => removeRoom(room)}
                        disabled={busy}
                      >
                        删除
                      </Button>
                    </article>
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </main>

      <Toaster className={cn('')} />
    </div>
  );
}