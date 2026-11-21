import { ArrowRight, Lock, Radio, Search } from 'lucide-react';
import * as React from 'react';
import { AppBar } from '@/components/account-bar';
import { Button } from '@/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/ui/dialog';
import { Input } from '@/ui/input';
import { Toaster } from '@/ui/toast';
import { cn } from '@/ui/lib/utils';

interface RoomSummary {
  id: string;
  name?: string;
  needsPassword?: boolean;
  hostOnline?: boolean;
  viewerOnline?: boolean;
  viewerCount?: number;
}

const TOKEN_KEY = 'looklook.token.';
/** 和 server 的 ROOM_ID_SHAPE 一致（下限放宽，不存在时由服务端说） */
const ROOM_ID_SHAPE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function goToRoom(id: string): void {
  location.assign(`/w/${encodeURIComponent(id)}`);
}

export function HomeApp() {
  const [rooms, setRooms] = React.useState<RoomSummary[]>([]);
  const [status, setStatus] = React.useState('正在加载房间…');
  const [failed, setFailed] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [gateRoom, setGateRoom] = React.useState<RoomSummary | null>(null);
  const [gatePassword, setGatePassword] = React.useState('');
  const [gateError, setGateError] = React.useState('');
  const [gateBusy, setGateBusy] = React.useState(false);
  const [code, setCode] = React.useState('');
  const [joinError, setJoinError] = React.useState('');

  const loadRooms = React.useCallback(async () => {
    setStatus('正在加载房间…');
    setFailed(false);
    try {
      const res = await fetch('/api/rooms');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { rooms?: unknown };
      if (!data || !Array.isArray(data.rooms)) throw new Error('返回格式不对');
      const list = (data.rooms as RoomSummary[]).filter((room) => room && typeof room.id === 'string' && room.id);
      setRooms(list);
      setStatus(list.length ? `共 ${list.length} 个房间` : '');
    } catch (err) {
      setRooms([]);
      setStatus(`房间列表加载失败：${err instanceof Error ? err.message : String(err)}`);
      setFailed(true);
    }
  }, []);

  React.useEffect(() => {
    void loadRooms();
  }, [loadRooms]);

  const matched = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rooms;
    return rooms.filter(
      (room) =>
        room.id.toLowerCase().includes(q) || String(room.name ?? '').toLowerCase().includes(q),
    );
  }, [query, rooms]);

  const openGate = (room: RoomSummary): void => {
    setGateRoom(room);
    setGatePassword('');
    setGateError('');
  };

  const submitGate = async (): Promise<void> => {
    if (!gateRoom || gateBusy) return;
    if (!gatePassword) {
      setGateError('先输入密码');
      return;
    }
    setGateBusy(true);
    setGateError('');
    try {
      const res = await fetch(`/api/room/${encodeURIComponent(gateRoom.id)}/unlock`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: gatePassword }),
      });
      const data = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
      if (!res.ok || typeof data.token !== 'string') {
        setGateError(data.error ?? `进入失败（HTTP ${res.status}）`);
        return;
      }
      // 同一个标签页内跳转，sessionStorage 不会丢
      sessionStorage.setItem(TOKEN_KEY + gateRoom.id, data.token);
      goToRoom(gateRoom.id);
    } catch (err) {
      setGateError(`网络异常：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setGateBusy(false);
    }
  };

  const joinByCode = async (): Promise<void> => {
    const raw = code.trim().toLowerCase();
    setJoinError('');
    if (!ROOM_ID_SHAPE.test(raw)) {
      setJoinError('房间码只会包含小写字母、数字和短横线');
      return;
    }
    try {
      const res = await fetch(`/api/room/${encodeURIComponent(raw)}`);
      if (res.status === 404) {
        setJoinError('这个房间码不存在');
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const info = (await res.json()) as { needsPassword?: boolean; name?: string };
      if (info.needsPassword) {
        openGate({ id: raw, name: typeof info.name === 'string' ? info.name : raw });
        return;
      }
      goToRoom(raw);
    } catch (err) {
      setJoinError(`查询房间失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div className="min-h-full">
      <AppBar />

      <main className="mx-auto w-full max-w-[760px] px-4 py-7 sm:px-5">
        <h1 className="mb-1.5 text-[25px] font-semibold tracking-tight text-ink-strong">一起看</h1>
        <p className="mb-6 max-w-[62ch] text-[15px] text-muted">
          房主在自己电脑上播放，画面和声音点对点直连到对方浏览器。对方不用登录任何视频平台。
        </p>

        <section className="mb-3.5 rounded-lg border border-border bg-surface px-5 py-4 shadow-soft">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="m-0 text-[15px] font-semibold">我是房主</h2>
            <span className="flex-1" />
            <Button variant="primary" asChild>
              <a href="/host">
                打开房主端
                <ArrowRight className="size-4" />
              </a>
            </Button>
          </div>
          <p className="mt-2.5 text-[13px] text-muted">
            需要桌面浏览器。房间长期有效，房间码、密码和链接都不会过期。
          </p>
        </section>

        <section className="mb-3.5 rounded-lg border border-border bg-surface px-5 py-4 shadow-soft">
          <div className="mb-3 flex flex-wrap items-center gap-2.5">
            <h2 className="m-0 text-[15px] font-semibold">房间列表</h2>
            <span className="flex-1" />
            <span className="text-[13px] text-muted">{status}</span>
            {failed ? (
              <Button size="sm" variant="ghost" onClick={() => void loadRooms()}>
                重试
              </Button>
            ) : null}
          </div>

          <div className="relative mb-3">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-2" />
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索房间名或房间码"
              aria-label="搜索房间"
              maxLength={40}
              className="h-11 pl-9"
            />
          </div>

          {matched.length === 0 ? (
            <p className="m-0 py-6 text-center text-[13px] text-muted-2">
              {rooms.length === 0 ? '还没有任何房间，去 /host 建一个吧' : '没有匹配的房间'}
            </p>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {matched.map((room) => (
                <li
                  key={room.id}
                  className="flex items-center gap-3 rounded-md border border-border bg-surface-2 px-3.5 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[14.5px] font-medium text-ink">
                      {room.name || room.id}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-muted-2">
                      <span className="font-mono">{room.id}</span>
                      {room.needsPassword ? (
                        <span className="inline-flex items-center gap-1 rounded-pill bg-surface-3 px-2 py-px">
                          <Lock className="size-3" />
                          需要密码
                        </span>
                      ) : null}
                      {room.hostOnline ? (
                        <span className="inline-flex items-center gap-1 rounded-pill bg-ok/12 px-2 py-px text-ok">
                          <Radio className="size-3" />
                          房主在线
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => (room.needsPassword ? openGate(room) : goToRoom(room.id))}
                  >
                    进入
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="mb-3.5 rounded-lg border border-border bg-surface px-5 py-4 shadow-soft">
          <h2 className="m-0 mb-3 text-[15px] font-semibold">直接输入房间码</h2>
          <form
            className="flex flex-wrap items-center gap-2.5"
            onSubmit={(event) => {
              event.preventDefault();
              void joinByCode();
            }}
          >
            <Input
              value={code}
              onChange={(event) => setCode(event.target.value)}
              placeholder="房间码，例如 our-room"
              maxLength={32}
              autoCapitalize="off"
              spellCheck={false}
              inputMode="text"
              className="min-w-[200px] flex-1"
            />
            <Button type="submit" size="lg">
              进入
              <ArrowRight className="size-4" />
            </Button>
          </form>
          {joinError ? <p className={cn('mt-2.5 mb-0 text-[13px] text-bad')}>{joinError}</p> : null}
        </section>

        <details className="group rounded-lg border border-border bg-surface px-5 py-4">
          <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium text-muted marker:hidden group-open:text-ink">
            <span className="size-1.5 rotate-[-45deg] border-b-[1.6px] border-r-[1.6px] border-current transition-transform group-open:rotate-45" />
            动手前先确认一件事
          </summary>
          <p className="mt-3 text-[13.5px] text-muted">
            用你的会员账号在 Chrome 里播一段正片，按 <code className="rounded-xs bg-surface-2 px-1.5 py-px font-mono text-[0.88em]">⌘⇧4</code> 截图，
            看视频区域是<b className="text-ink">有画面</b>还是<b className="text-ink">一片黑</b>。
          </p>
          <p className="mt-2 text-[13.5px] text-muted">
            如果是黑的，说明平台的 DRM 禁止了截录屏，这套方案采集不到画面 —— 这个坑要在开始前验证。
          </p>
        </details>
      </main>

      <Dialog open={!!gateRoom} onOpenChange={(open) => !open && setGateRoom(null)}>
        <DialogContent>
          <DialogTitle>进入「{gateRoom?.name || gateRoom?.id}」</DialogTitle>
          <DialogDescription>
            {gateRoom?.name && gateRoom.name !== gateRoom.id
              ? `房间码 ${gateRoom.id}`
              : '这个房间需要密码'}
          </DialogDescription>
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void submitGate();
            }}
          >
            <Input
              type="password"
              value={gatePassword}
              onChange={(event) => setGatePassword(event.target.value)}
              placeholder="房间密码"
              autoComplete="current-password"
              autoFocus
              className="text-center tracking-widest"
            />
            {gateError ? <p className="m-0 text-center text-[13px] text-bad">{gateError}</p> : null}
            <div className="flex gap-2.5">
              <Button type="submit" variant="primary" disabled={gateBusy} className="flex-1">
                {gateBusy ? '进入中…' : '进入'}
              </Button>
              <Button variant="ghost" onClick={() => setGateRoom(null)}>
                取消
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Toaster />
    </div>
  );
}