import {
  Eye,
  Maximize2,
  MessageCircle,
  Mic,
  MicOff,
  Minimize2,
  MonitorPlay,
  Pause,
  Play,
  SlidersHorizontal,
  Users,
  Video,
  VideoOff,
  X,
} from 'lucide-react';
import * as React from 'react';
import { ChatPanel } from '@/components/chat/chat-panel';
import { DanmakuLayer } from '@/components/danmaku-layer';
import type { DanmakuHandle } from '@/components/danmaku-layer';
import { MicMeter } from '@/components/mic-meter';
import { StatusPill } from '@/components/status-pill';
import { makeDraggable, makeResizable } from '@/client/draggable';
import { isDocPipSupported, openDocPip } from '@/client/docpip';
import type { HostSession, HostSnapshot } from '@/session/host-session';
import { Button } from '@/ui/button';
import { Select } from '@/ui/input';
import { Slider } from '@/ui/slider';
import { Switch } from '@/ui/switch';
import { toast } from '@/ui/toast';
import { useIdleTimer } from '@/ui/use-idle';
import { cn } from '@/ui/lib/utils';

interface StageProps {
  session: HostSession;
  state: HostSnapshot;
  chatOpen: boolean;
  onChatOpen: (open: boolean) => void;
}

export function HostStage({ session, state, chatOpen, onChatOpen }: StageProps) {
  const stageRef = React.useRef<HTMLElement>(null);
  const localVideoRef = React.useRef<HTMLVideoElement>(null);
  const pipLocalRef = React.useRef<HTMLVideoElement>(null);
  const pipRemoteRef = React.useRef<HTMLVideoElement>(null);
  const remoteAudioRef = React.useRef<HTMLAudioElement>(null);
  const danmakuRef = React.useRef<DanmakuHandle>(null);

  const [immersive, setImmersive] = React.useState(false);
  const [showSettings, setShowSettings] = React.useState(false);
  const [showViewers, setShowViewers] = React.useState(false);
  const [showRemotePip, setShowRemotePip] = React.useState(true);
  const [danmakuOn, setDanmakuOn] = React.useState(true);
  const [sendAsDanmaku, setSendAsDanmaku] = React.useState(true);

  const { idle, bump, setPinned } = useIdleTimer();

  // 观众发来的弹幕走这里飘
  React.useEffect(() => {
    session.onDanmaku = (text) => danmakuRef.current?.spawn(text);
    return () => {
      session.onDanmaku = null;
    };
  }, [session]);

  // 聊天是否钉住：钉住就常开，不钉住点别处就缩回右边
  const [chatPinned, setChatPinned] = React.useState(() => {
    try {
      return localStorage.getItem('looklook.chatPinned') === '1';
    } catch {
      return false;
    }
  });
  React.useEffect(() => {
    try {
      localStorage.setItem('looklook.chatPinned', chatPinned ? '1' : '0');
    } catch {
      /* 隐私模式写不进去就算了 */
    }
  }, [chatPinned]);

  React.useEffect(() => {
    if (!chatOpen || chatPinned) return;
    const onDown = (event: PointerEvent): void => {
      const target = event.target as Element | null;
      if (!target) return;
      // 抽屉内部、浮层、以及开关按钮本身都不算失焦
      if (target.closest('.chat-dock') || target.closest('[data-panel]') || target.closest('[data-chat-toggle]')) return;
      onChatOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [chatOpen, chatPinned, onChatOpen]);

  // 弹层打开或正在输入时，控制条保持可见
  React.useEffect(() => {
    setPinned(showSettings || showViewers || chatOpen);
  }, [showSettings, showViewers, chatOpen, setPinned]);

  // ---- 媒体流挂载 ----
  React.useEffect(() => {
    const video = localVideoRef.current;
    if (video) video.srcObject = state.capturing ? session.captureStream : null;
  }, [session, state.capturing]);

  React.useEffect(() => {
    const video = pipLocalRef.current;
    if (!video) return;
    video.srcObject = session.cameraStream;
    void video.play().catch(() => {});
  }, [session, state.cameraOpen]);

  React.useEffect(() => {
    const video = pipRemoteRef.current;
    if (!video) return;
    if (!state.remoteCameraOn || !showRemotePip) {
      video.srcObject = null;
      return;
    }
    video.srcObject = session.remoteCameraStream;
    void video.play().catch(() => {});
  }, [session, state.remoteCameraOn, showRemotePip]);

  React.useEffect(() => {
    const audio = remoteAudioRef.current;
    if (!audio) return;
    if (!state.remoteVoiceReady) {
      audio.srcObject = null;
      return;
    }
    audio.srcObject = session.remoteVoiceStream;
    audio.volume = session.getSnapshot().volume;
    void audio.play().catch(() => {});
  }, [session, state.remoteVoiceReady]);

  // 音量单独一处，免得拖动滑块把正在播的语音重绑一遍
  React.useEffect(() => {
    const audio = remoteAudioRef.current;
    if (audio) audio.volume = state.volume;
  }, [state.volume]);

  // 判定「画面在走但一直没声音」这类软问题
  React.useEffect(() => {
    if (!state.capturing) return;
    let raf = 0;
    const tick = (): void => {
      session.tickDiagnostics(localVideoRef.current?.currentTime ?? 0);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [session, state.capturing]);

  // ---- 画中画窗：可拖、可缩放 ----
  const localSlotRef = React.useRef<HTMLDivElement>(null);
  const remoteSlotRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    const remote = remoteSlotRef.current;
    const local = localSlotRef.current;
    if (remote) {
      makeDraggable(remote);
      makeResizable(remote, { storageKey: 'looklook.pipSize.remote' });
    }
    if (local) makeResizable(local, { storageKey: 'looklook.pipSize.local' });
  }, []);

  // ---- 沉浸模式 ----
  React.useEffect(() => {
    const onChange = (): void => setImmersive(document.fullscreenElement === stageRef.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggleImmersive = React.useCallback(async () => {
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
      return;
    }
    if (immersive) {
      setImmersive(false);
      return;
    }
    setImmersive(true);
    try {
      if (stageRef.current?.requestFullscreen) await stageRef.current.requestFullscreen();
      else toast('已放大网页画面，聊天和互动都还在');
    } catch {
      toast('使用网页沉浸模式，聊天和互动都还在');
    }
  }, [immersive]);

  // ---- 快捷键 ----
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      const typing =
        !!target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (event.key === 'Escape') {
        if (showSettings || showViewers) {
          setShowSettings(false);
          setShowViewers(false);
        } else if (chatOpen) onChatOpen(false);
        else if (!document.fullscreenElement) setImmersive(false);
        return;
      }
      if (typing || event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === 'f' || event.key === 'F') {
        event.preventDefault();
        void toggleImmersive();
      } else if (event.key === 'c' || event.key === 'C') {
        event.preventDefault();
        onChatOpen(!chatOpen);
      } else if (event.key === ' ' && (target === document.body || target === document.documentElement)) {
        event.preventDefault();
        session.toggleSourcePlayback();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [chatOpen, immersive, onChatOpen, session, showSettings, showViewers, toggleImmersive]);

  const remoteCameraVisible = state.remoteCameraOn && showRemotePip;

  return (
    <section
      ref={stageRef}
      onPointerMove={bump}
      onPointerDown={bump}
      onClick={(event) => {
        const target = event.target as HTMLElement;
        if (target.closest('[data-panel]') || target.closest('.stage-bar') || target.closest('.chat-dock')) return;
        setShowSettings(false);
        setShowViewers(false);
      }}
      className={cn(
        'relative isolate w-full overflow-hidden rounded-lg border border-border bg-[#050506] shadow-lift',
        'aspect-video',
        immersive && 'fixed inset-0 z-[100] aspect-auto h-[100dvh] w-screen rounded-none border-0',
        idle && 'cursor-none',
      )}
    >
      <div className="absolute inset-0 flex items-center justify-center bg-[radial-gradient(120%_100%_at_50%_0%,#121214_0%,#050506_70%)]">
        <video
          ref={localVideoRef}
          muted
          autoPlay
          playsInline
          className={cn('block size-full bg-black object-contain', !state.capturing && 'invisible')}
        />

        {!state.capturing ? (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 px-6 text-center max-sm:-translate-y-9">
            <span className="mb-1 text-[26px] text-muted-2/70">▷</span>
            <p className="m-0 text-sm text-muted">还没有开始共享</p>
            <p className="m-0 hidden text-[13px] text-muted-2 sm:block">
              点下面的「共享标签页」，选中正在播放的那个标签页。
            </p>
          </div>
        ) : null}

        {/* 上下留出状态条和控制条的位置 */}
        <div className="pointer-events-none absolute inset-x-0 top-[56px] bottom-[72px] z-[4]">
          <DanmakuLayer ref={danmakuRef} enabled={danmakuOn} />
        </div>

        {state.cameraOpen || remoteCameraVisible ? (
          <div className="pointer-events-none absolute inset-0 z-[5]">
            <div
              ref={remoteSlotRef}
              className={cn(
                'pip-slot absolute bottom-[60px] left-3 w-[22%] min-w-[92px] max-w-[200px] touch-none overflow-hidden rounded-md border border-white/15 bg-[#0a0a0d] shadow-lift',
                !remoteCameraVisible && 'hidden',
              )}
            >
              <video ref={pipRemoteRef} autoPlay playsInline className="size-full object-cover" />
              {state.remoteCameraMuted ? <CameraOffMask /> : null}
              <div className="absolute right-1 top-1 flex gap-1 opacity-0 transition-opacity hover:opacity-100 [.pip-slot:hover_&]:opacity-100">
                {isDocPipSupported() ? (
                  <button
                    type="button"
                    title="浮窗：切到别的标签页也不会消失"
                    onClick={() => {
                      void openDocPip(pipRemoteRef.current!, { title: '对方摄像头' }).then((opened) => {
                        if (!opened) toast('这个浏览器不支持独立窗口，请用桌面版 Chrome');
                      });
                    }}
                    className="grid size-[26px] place-items-center rounded-xs bg-black/70 text-ink backdrop-blur-sm"
                  >
                    <MonitorPlay className="size-3.5" />
                  </button>
                ) : null}
                <button
                  type="button"
                  title="隐藏摄像头小窗"
                  onClick={() => setShowRemotePip(false)}
                  className="grid size-[26px] place-items-center rounded-xs bg-black/70 text-ink backdrop-blur-sm"
                >
                  <X className="size-3.5" />
                </button>
              </div>
              <span className="pip-resize absolute bottom-0 right-0 size-5" />
            </div>

            {state.cameraOpen ? (
              <div
                ref={localSlotRef}
                className="pip-slot absolute bottom-[60px] right-3 w-[22%] min-w-[92px] max-w-[200px] touch-none overflow-hidden rounded-md border border-white/15 bg-[#0a0a0d] shadow-lift"
              >
                <video
                  ref={pipLocalRef}
                  autoPlay
                  playsInline
                  muted
                  className={cn('size-full -scale-x-100 object-cover', !state.cameraEnabled && 'invisible')}
                />
                {!state.cameraEnabled ? <CameraOffMask /> : null}
                <span className="pip-resize absolute bottom-0 right-0 size-5" />
              </div>
            ) : null}
          </div>
        ) : null}

        {/* 顶部状态条：和底部控制条一起自动隐藏 */}
        <div
          className={cn(
            'pointer-events-none absolute inset-x-0 top-0 z-[7] flex flex-wrap items-center gap-1.5 bg-gradient-to-b from-black/60 to-transparent px-3 pb-7 pt-2.5 transition-opacity duration-200',
            idle && 'opacity-0',
          )}
        >
          <StatusPill text={state.ws.text} kind={state.ws.kind} />
          <StatusPill text={state.peer.text} kind={state.peer.kind} />
          <StatusPill text={state.voice.text} kind={state.voice.kind} />
          <StatusPill
            text={state.source.text}
            kind={state.source.kind}
            className="max-sm:hidden"
          />
          <span className="flex-1" />
          {state.roomId ? (
            <span className="rounded-pill border border-border bg-surface-2/85 px-2.5 py-0.5 font-mono text-[12px] text-muted backdrop-blur-md">
              {state.roomId}
            </span>
          ) : null}
        </div>

        {state.warning ? (
          <div className="absolute inset-x-3 bottom-[76px] z-[8] rounded-md border border-warn/40 bg-warn/12 px-3 py-2 text-[13px] text-warn backdrop-blur-md">
            <strong className="mr-1 font-semibold">{state.warning.title}</strong>
            {state.warning.body}
          </div>
        ) : null}

        </div>

      <ChatDock
        session={session}
        state={state}
        open={chatOpen}
        onOpen={onChatOpen}
        danmakuOn={danmakuOn}
        onDanmakuChange={setDanmakuOn}
        sendAsDanmaku={sendAsDanmaku}
        onSendAsDanmakuChange={setSendAsDanmaku}
        danmakuRef={danmakuRef}
        idle={idle}
        pinned={chatPinned}
        onPinnedChange={setChatPinned}
      />

      <PlayerBar
        session={session}
        state={state}
        idle={idle}
        chatOpen={chatOpen}
        immersive={immersive}
        onToggleChat={() => onChatOpen(!chatOpen)}
        onToggleImmersive={() => void toggleImmersive()}
        onShowViewers={() => {
          setShowViewers((v) => !v);
          setShowSettings(false);
          bump();
        }}
        onShowSettings={() => {
          setShowSettings((v) => !v);
          setShowViewers(false);
          bump();
        }}
        showRemotePipButton={!!session.remoteCameraStream && !showRemotePip}
        onShowRemotePip={() => setShowRemotePip(true)}
        danmakuOn={danmakuOn}
        onDanmakuChange={setDanmakuOn}
      />

      {showViewers ? (
        <ViewersPanel state={state} onClose={() => setShowViewers(false)} onKick={(id) => session.kickViewer(id)} />
      ) : null}

      {showSettings ? (
        <SettingsPanel
          session={session}
          state={state}
          onClose={() => setShowSettings(false)}
        />
      ) : null}

      <audio ref={remoteAudioRef} autoPlay className="pointer-events-none absolute size-px opacity-0" />
    </section>
  );
}

function CameraOffMask() {
  return (
    <span className="absolute inset-0 grid place-items-center bg-[#0f0f12] text-[11px] text-muted-2">
      摄像头已关
    </span>
  );
}

// ---------------------------------------------------------------- 聊天抽屉

function ChatDock({
  session,
  state,
  open,
  onOpen,
  danmakuOn,
  onDanmakuChange,
  sendAsDanmaku,
  onSendAsDanmakuChange,
  danmakuRef,
  idle,
  pinned,
  onPinnedChange,
}: {
  session: HostSession;
  state: HostSnapshot;
  open: boolean;
  onOpen: (open: boolean) => void;
  danmakuOn: boolean;
  onDanmakuChange: (next: boolean) => void;
  sendAsDanmaku: boolean;
  onSendAsDanmakuChange: (next: boolean) => void;
  danmakuRef: React.RefObject<DanmakuHandle | null>;
  idle: boolean;
  pinned: boolean;
  onPinnedChange: (next: boolean) => void;
}) {
  const inputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (open) inputRef.current?.focus({ preventScroll: true });
  }, [open]);

  // 还没有房间就没有聊天，别给一个点了没反应的把手
  if (!session.chat) return null;

  return (
    <aside className="chat-dock pointer-events-none absolute inset-0 z-[10]">
      <button
        type="button"
        onClick={() => onOpen(true)}
        aria-expanded={open}
        title="展开聊天与弹幕 (C)"
        className={cn(
          'pointer-events-auto absolute right-0 top-1/2 flex -translate-y-1/2 flex-col items-center gap-2',
          'rounded-l-md border border-r-0 border-white/12 bg-[#17171b]/76 py-4 pl-2 pr-1.5 text-ink backdrop-blur-xl',
          'transition hover:-translate-x-0.5 hover:bg-[#26262b]/92',
          open && 'hidden',
          idle && 'opacity-40',
        )}
      >
        <MessageCircle className="size-[18px]" />
        <span className="text-[12px] leading-none tracking-[0.14em] [writing-mode:vertical-rl]">聊天</span>
        {state.chatUnread > 0 ? (
          <span className="grid min-w-[18px] place-items-center rounded-pill bg-accent px-1 text-[11px] font-bold text-accent-ink">
            {state.chatUnread}
          </span>
        ) : null}
      </button>

      <div
        className={cn(
          'pointer-events-auto absolute inset-y-0 right-0 flex w-full flex-col border-l border-border-2 bg-surface/93 backdrop-blur-xl transition-transform duration-[260ms] ease-[var(--ease-out-soft)] sm:w-[min(338px,100%)]',
          open ? 'translate-x-0' : 'translate-x-full',
        )}
      >
        <ChatPanel
          store={session.chat}
          inputRef={inputRef}
          danmakuShown={danmakuOn}
          onDanmakuShownChange={onDanmakuChange}
          sendAsDanmaku={sendAsDanmaku}
          onSendAsDanmakuChange={onSendAsDanmakuChange}
          onClose={() => onOpen(false)}
          pinned={pinned}
          onPinnedChange={onPinnedChange}
          onSend={(text, useDanmaku) => {
            const ok = session.sendChat(text, useDanmaku);
            if (ok && useDanmaku && danmakuOn) danmakuRef.current?.spawn(text);
            return ok;
          }}
        />
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------- 底部控制条

function PlayerBar({
  session,
  state,
  idle,
  chatOpen,
  immersive,
  onToggleChat,
  onToggleImmersive,
  onShowViewers,
  onShowSettings,
  showRemotePipButton,
  onShowRemotePip,
  danmakuOn,
  onDanmakuChange,
}: {
  session: HostSession;
  state: HostSnapshot;
  idle: boolean;
  chatOpen: boolean;
  immersive: boolean;
  onToggleChat: () => void;
  onToggleImmersive: () => void;
  onShowViewers: () => void;
  onShowSettings: () => void;
  showRemotePipButton: boolean;
  onShowRemotePip: () => void;
  danmakuOn: boolean;
  onDanmakuChange: (next: boolean) => void;
}) {
  const [busy, setBusy] = React.useState(false);

  const capture = async (): Promise<void> => {
    setBusy(true);
    try {
      await session.startCapture();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="toolbar"
      aria-label="共享与互动控制"
      className={cn(
        'stage-bar absolute bottom-3 left-1/2 z-[8] flex w-[min(860px,calc(100%-20px))] -translate-x-1/2 items-center gap-0.5 rounded-md border border-white/10 bg-[#17171b]/80 px-1.5 py-1.5 shadow-float backdrop-blur-xl transition-all duration-200',
        // 手机上按钮排不下：单行 + 横向滑动，而不是两行吃掉半个画面
        'max-sm:justify-start max-sm:overflow-x-auto max-sm:no-scrollbar',
        idle && 'pointer-events-none translate-y-3 opacity-0',
        // 抽屉打开时把控制条挪到剩余区域的中间
        chatOpen && 'md:left-[calc((100%-338px)/2)] md:w-[min(860px,calc(100%-358px))]',
      )}
    >
      <Button
        variant="player-accent"
        size="player-wide"
        onClick={() => void capture()}
        disabled={busy || !!state.captureBlocked}
        title="选择要共享的标签页"
      >
        {state.capturing ? '重新选择' : '共享标签页'}
      </Button>
      <Button
        variant="player"
        size="player-wide"
        onClick={() => session.toggleSourcePlayback()}
        disabled={!state.sourceAvailable || state.sourcePending}
        aria-pressed={state.sourcePaused === true}
        title={state.sourceTitle}
        className={cn(
          !state.sourceAvailable && 'text-bad/80',
          state.sourcePaused && 'bg-warn/18 text-warn',
          state.sourcePending && 'opacity-60',
        )}
      >
        {state.sourcePending ? (
          '处理中…'
        ) : state.sourcePaused ? (
          <>
            <Play className="size-3.5" />
            继续源视频
          </>
        ) : (
          <>
            <Pause className="size-3.5" />
            暂停源视频
          </>
        )}
      </Button>

      <span className="mx-1 hidden h-5 w-px shrink-0 bg-white/12 sm:block" />

      <Button
        variant={state.micOpen ? 'player-on' : 'player'}
        size="player-icon"
        onClick={() => void session.toggleMic()}
        title={state.micOpen ? (state.micMuted ? '取消静音' : '静音') : '开启麦克风'}
        aria-pressed={state.micOpen && !state.micMuted}
      >
        {state.micOpen && !state.micMuted ? <Mic /> : <MicOff />}
      </Button>
      <MicMeter sample={() => session.sampleMicLevel()} className="mx-1 hidden sm:inline-flex" />

      <Button
        variant={state.cameraOpen && state.cameraEnabled ? 'player-on' : 'player'}
        size="player-icon"
        onClick={() => void session.toggleCamera()}
        title={state.cameraOpen ? '关闭摄像头' : '开启摄像头'}
      >
        {state.cameraOpen && state.cameraEnabled ? <Video /> : <VideoOff />}
      </Button>

      {showRemotePipButton ? (
        <Button variant="player" size="player-icon" onClick={onShowRemotePip} title="显示对方摄像头">
          <Eye />
        </Button>
      ) : null}

      <span className="flex-1" />

      <label
        className={cn(
          'hidden cursor-pointer select-none items-center gap-1.5 rounded-[10px] px-2 text-[12.5px] text-ink/80 hover:bg-white/8 sm:flex',
          // 抽屉里已经有开关了，这里的让位给其它按钮
          chatOpen && 'md:hidden',
        )}
      >
        <Switch checked={danmakuOn} onCheckedChange={onDanmakuChange} aria-label="显示弹幕" />
        <span>弹幕</span>
      </label>

      <Button
        variant="player"
        size="player-icon"
        onClick={onToggleChat}
        title="聊天 (C)"
        className="relative"
        data-chat-toggle
      >
        <MessageCircle />
        {state.chatUnread > 0 ? (
          <span className="absolute -right-0.5 -top-0.5 grid min-w-[16px] place-items-center rounded-pill bg-accent px-1 text-[10px] font-bold text-accent-ink">
            {state.chatUnread}
          </span>
        ) : null}
      </Button>

      <Button variant="player" size="player-wide" onClick={onShowViewers} title="观众名单">
        <Users />
        <span className="font-mono text-[11.5px] text-muted">
          {state.viewers.length}/{state.maxViewers}
        </span>
      </Button>

      <Button variant="player" size="player-icon" onClick={onShowSettings} title="画质与音量">
        <SlidersHorizontal />
      </Button>

      <Button
        variant="player"
        size="player-icon"
        onClick={onToggleImmersive}
        title={immersive ? '退出沉浸观看 (F)' : '沉浸观看 (F)'}
        aria-pressed={immersive}
        className={cn(immersive && 'bg-white/12 text-ink')}
      >
        {immersive ? <Minimize2 /> : <Maximize2 />}
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------- 弹层

function ViewersPanel({
  state,
  onClose,
  onKick,
}: {
  state: HostSnapshot;
  onClose: () => void;
  onKick: (viewerId: string) => void;
}) {
  return (
    <div
      data-panel
      className="absolute right-3 bottom-[68px] z-[9] max-h-[60%] w-[min(320px,calc(100%-24px))] overflow-y-auto rounded-md border border-border-2 bg-surface/96 p-3.5 shadow-float backdrop-blur-xl max-sm:fixed max-sm:inset-x-2 max-sm:bottom-2 max-sm:w-auto"
    >
      <div className="mb-2.5 flex items-center gap-2 text-[13px] font-semibold text-muted">
        观众
        <span className="font-mono text-[12px] text-ink">
          {state.viewers.length} / {state.maxViewers}
        </span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭观众名单"
          className="grid size-6 place-items-center rounded-xs text-muted-2 hover:bg-surface-3 hover:text-ink"
        >
          <X className="size-3.5" />
        </button>
      </div>

      {state.viewers.length === 0 ? (
        <p className="m-0 text-[13px] text-muted-2">还没有观众。把房间链接发给对方就能进来。</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {state.viewers.map((viewer) => (
            <li
              key={viewer.viewerId}
              className="flex items-center gap-2.5 rounded-sm border border-border bg-surface-2 px-2.5 py-2"
            >
              <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-ink" title={viewer.viewerId}>
                {viewer.viewerId}
              </span>
              <span className="shrink-0 text-[12px] text-muted-2">
                {new Date(viewer.joinedAt).toLocaleTimeString('zh-CN', {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
              <Button
                variant="danger"
                size="sm"
                onClick={() => onKick(viewer.viewerId)}
                title="把这位观众移出房间"
              >
                移出
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SettingsPanel({
  session,
  state,
  onClose,
}: {
  session: HostSession;
  state: HostSnapshot;
  onClose: () => void;
}) {
  return (
    <div
      data-panel
      className="absolute right-3 bottom-[68px] z-[9] max-h-[70%] w-[min(330px,calc(100%-24px))] overflow-y-auto rounded-md border border-border-2 bg-surface/96 p-3.5 shadow-float backdrop-blur-xl max-sm:fixed max-sm:inset-x-2 max-sm:bottom-2 max-sm:w-auto"
    >
      <div className="mb-3 flex items-center gap-2 text-[13px] font-semibold text-muted">
        画质与音量
        <span className="flex-1" />
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭设置"
          className="grid size-6 place-items-center rounded-xs text-muted-2 hover:bg-surface-3 hover:text-ink"
        >
          <X className="size-3.5" />
        </button>
      </div>

      <label className="mb-3 flex flex-col gap-1.5">
        <span className="text-[12.5px] text-muted-2">发送分辨率</span>
        <Select
          value={state.quality}
          onChange={(event) => {
            const quality = event.target.value;
            if (quality === 'auto' || quality === '720p' || quality === '1080p') {
              session.setQuality(quality, state.bitrate);
            }
          }}
        >
          <option value="auto">自动</option>
          <option value="720p">720p</option>
          <option value="1080p">1080p</option>
        </Select>
      </label>

      <label className="mb-3 flex flex-col gap-1.5">
        <span className="text-[12.5px] text-muted-2">每路码率上限</span>
        <Select
          value={String(state.bitrate)}
          onChange={(event) => session.setQuality(state.quality, Number(event.target.value))}
        >
          <option value="0">自动</option>
          <option value="4">4 Mbps</option>
          <option value="6">6 Mbps</option>
          <option value="8">8 Mbps</option>
          <option value="12">12 Mbps</option>
        </Select>
      </label>

      <p className="m-0 mb-3 text-[12px] text-muted-2">{state.qualityStatus}</p>

      <div className="mb-3 flex flex-col gap-2">
        <div className="flex items-center justify-between text-[12.5px] text-muted-2">
          <span>对方语音</span>
          <span className="font-mono text-[12.5px] text-muted">
            {Math.round(state.volume * 100)}%
          </span>
        </div>
        <Slider
          value={[state.volume]}
          min={0}
          max={1}
          step={0.05}
          onValueChange={([value]) => session.setVolume(value ?? 0)}
        />
      </div>

      <div className="flex items-center gap-2.5 rounded-sm border border-border bg-surface-2 px-2.5 py-2">
        <span className="shrink-0 text-[11.5px] tracking-wide text-muted-2">共享音量</span>
        <MicMeter sample={() => session.sampleSharedLevel()} />
      </div>
    </div>
  );
}