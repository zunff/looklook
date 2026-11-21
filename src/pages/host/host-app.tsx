import { Copy, ExternalLink } from 'lucide-react';
import * as React from 'react';
import { AppBar } from '@/components/account-bar';
import { useAccount } from '@/session/account-store';
import { HostSession } from '@/session/host-session';
import type { HostSnapshot } from '@/session/host-session';
import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import { Toaster, toast } from '@/ui/toast';
import { HostStage } from './stage';

export function HostApp() {
  const [session] = React.useState(() => new HostSession());
  const state = React.useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const [chatOpen, setChatOpenState] = React.useState(false);
  const account = useAccount();

  React.useEffect(() => {
    void session.init();
    return () => session.dispose();
  }, [session]);

  React.useEffect(() => {
    session.chatOpen = chatOpen;
    if (chatOpen) session.markChatRead();
  }, [chatOpen, session]);

  const setChatOpen = React.useCallback((open: boolean) => setChatOpenState(open), []);

  const loginRequired = !!account?.enabled && !account.user;

  return (
    <div className="min-h-full pb-12">
      <AppBar tag="房主端" />

      <main className="mx-auto w-full max-w-[1040px] px-4 py-5 sm:px-5">
        {state.captureBlocked ? (
          <div className="mb-3.5 rounded-lg border border-bad/32 bg-bad/8 px-5 py-4">
            <h3 className="m-0 mb-1.5 text-[14.5px] font-semibold text-bad">
              {state.captureBlocked.title}
            </h3>
            <p className="m-0 text-[13.5px] text-bad/80">{state.captureBlocked.body}</p>
          </div>
        ) : null}

        <HostStage session={session} state={state} chatOpen={chatOpen} onChatOpen={setChatOpen} />

        <RoomPanel session={session} state={state} loginRequired={loginRequired} />
        <Diagnostics state={state} />
      </main>

      <Toaster />
    </div>
  );
}

function RoomPanel({
  session,
  state,
  loginRequired,
}: {
  session: HostSession;
  state: HostSnapshot;
  loginRequired: boolean;
}) {
  const [id, setId] = React.useState('');
  const [name, setName] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [busy, setBusy] = React.useState(false);

  const create = async (): Promise<void> => {
    const roomId = id.trim().toLowerCase();
    if (!roomId) {
      toast('先给房间起个名字（会出现在链接里）');
      return;
    }
    if (password.length < 4) {
      toast('密码至少 4 位');
      return;
    }
    setBusy(true);
    try {
      await session.createRoom(roomId, name.trim(), password);
      setPassword('');
    } catch (err) {
      toast((err as Error).message, 6000);
    } finally {
      setBusy(false);
    }
  };

  const copy = async (): Promise<void> => {
    if (!state.watchUrl) return;
    try {
      await navigator.clipboard.writeText(state.watchUrl);
      toast('链接已复制');
    } catch {
      toast('复制失败，请手动选中链接', 5000);
    }
  };

  return (
    <section className="mb-3.5 rounded-lg border border-border bg-surface px-5 py-4 shadow-soft">
      <div className="mb-3 flex flex-wrap items-center gap-2.5">
        <h2 className="m-0 text-[15px] font-semibold">房间</h2>
        <span className="flex-1" />
        <span className="text-[13px] text-muted">
          {state.roomId ? `房间码 ${state.roomId}` : '还没有房间'}
        </span>
      </div>

      {state.roomId && state.watchUrl ? (
        <>
          <div className="flex flex-wrap items-center gap-2.5 rounded-md border border-border bg-surface-2 py-2 pl-3.5 pr-2.5">
            <span className="shrink-0 text-[11px] uppercase tracking-widest text-muted-2">发给对方</span>
            <a href={state.watchUrl} className="min-w-0 flex-1 break-all font-mono text-[13px] text-accent">
              {state.watchUrl}
            </a>
            <Button variant="ghost" size="sm" onClick={() => void copy()}>
              <Copy className="size-3.5" />
              复制
            </Button>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2.5">
            {state.capturing ? (
              <Button
                size="sm"
                variant="danger"
                onClick={() => {
                  // 放在这里而不是播放条上：误触代价太大，先确认
                  if (!window.confirm('停止共享？对方会立刻失去画面，可以再点「共享标签页」恢复。')) return;
                  session.stopCapture();
                }}
              >
                停止共享
              </Button>
            ) : null}
            <Button
              size="sm"
              onClick={() => {
                if (!window.confirm('换房间会断开当前房间的所有连接，确定吗？')) return;
                session.clearRoom();
                location.reload();
              }}
            >
              换个房间
            </Button>
            <span className="text-[13px] text-muted-2">房间长期有效，链接固定不变。</span>
          </div>
        </>
      ) : (
        <>
          <div className="mb-3 grid gap-3 sm:grid-cols-3">
            <label className="flex flex-col gap-1.5">
              <span className="text-[12.5px] text-muted-2">房间名（会出现在链接里）</span>
              <Input
                value={id}
                onChange={(event) => setId(event.target.value)}
                placeholder="our-room"
                maxLength={32}
                autoCapitalize="off"
                spellCheck={false}
                className="h-[42px] text-sm"
              />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="text-[12.5px] text-muted-2">显示名称（可选）</span>
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="我们的小客厅"
                maxLength={40}
                className="h-[42px] text-sm"
              />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="text-[12.5px] text-muted-2">密码（至少 4 位）</span>
              <Input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="••••••"
                autoComplete="new-password"
                className="h-[42px] text-sm"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <Button variant="primary" onClick={() => void create()} disabled={busy || loginRequired}>
              创建房间
            </Button>
            <span className="text-[13px] text-muted-2">房间长期有效，链接固定不变。</span>
          </div>

          {loginRequired ? (
            <p className="mt-3 text-[13px] text-warn">
              创建房间需要先登录账号。
              <a className="ml-1 inline-flex items-center gap-1 text-accent" href="/account">
                去登录 <ExternalLink className="size-3" />
              </a>
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

function Diagnostics({ state }: { state: HostSnapshot }) {
  const rows: Array<{ k: string; v: string }> = [
    { k: '连接状态', v: state.stats.state },
    { k: '发送码率', v: state.stats.bitrate },
    { k: '分辨率', v: state.stats.resolution },
    { k: '帧率', v: state.stats.fps },
    { k: 'RTT', v: state.stats.rtt },
    { k: '丢包', v: state.stats.loss },
  ];

  return (
    <details className="group rounded-lg border border-border bg-surface px-5 py-4">
      <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium text-muted marker:hidden group-open:text-ink">
        <span className="size-1.5 rotate-[-45deg] border-b-[1.6px] border-r-[1.6px] border-current transition-transform group-open:rotate-45" />
        连接详情与排查
      </summary>

      <div className="mt-3.5 grid grid-cols-2 gap-2 sm:grid-cols-6">
        {rows.map((row) => (
          <div key={row.k} className="rounded-sm border border-border bg-surface-2 px-2.5 py-2">
            <div className="text-[10.5px] tracking-wide text-muted-2">{row.k}</div>
            <div className="mt-0.5 font-mono text-sm">{row.v}</div>
          </div>
        ))}
      </div>

      <p className="mt-3.5 text-[13px] text-muted-2">
        必须共享<b className="text-ink">浏览器标签页</b>并勾选「同时分享标签页音频」，共享窗口或整个屏幕在 macOS
        上拿不到网页声音。
      </p>
      <p className="mt-2 text-[13px] text-muted-2">
        想让房主和观众都能真正暂停源站视频，需要安装并配对
        <a className="mx-1" href="/downloads/source-control.zip" download>
          源视频控制扩展
        </a>
        （<a href="/downloads/source-control-README.txt" target="_blank" rel="noopener">安装说明</a>）。
        没装扩展时按钮会显示不可用，不会用暂停本地画面来假装成功。
      </p>
      <p className="mt-2 text-[13px] text-muted-2">
        画面是黑的？多半是平台的 DRM 拦截了捕捉，先试免费/预告内容判断链路是否正常。
      </p>
      {state.watchUrl ? (
        <p className="mt-2 text-[13px] text-muted-2">
          对方看到的将会是：<span className="font-mono">{state.watchUrl}</span>
        </p>
      ) : null}
    </details>
  );
}