import {
  Maximize2,
  MessageCircle,
  Mic,
  MicOff,
  Minimize2,
  Pause,
  PictureInPicture2,
  Play,
  SlidersHorizontal,
  Users,
  Video,
  VideoOff,
  X,
} from 'lucide-react';
import * as React from 'react';
import { ChatPanel } from '@/components/chat/chat-panel';
import { CameraPip } from '@/components/camera-pip';
import { RemoteVoices } from '@/components/remote-voices';
import type { RemoteVoicesHandle, VoiceSource } from '@/components/remote-voices';
import type { CameraSource } from '@/components/camera-pip';
import { DanmakuLayer } from '@/components/danmaku-layer';
import type { DanmakuHandle } from '@/components/danmaku-layer';
import { MicMeter } from '@/components/mic-meter';
import { StatusPill } from '@/components/status-pill';
import { isDocPipSupported, openDocPip } from '@/client/docpip';
import { isDanmakuPipSupported, openDanmakuPip } from '@/client/danmaku-pip';
import type { DanmakuPipHandle } from '@/client/danmaku-pip';
import { canControlElementVolume } from '@/client/media-capabilities';
import { VolumeGain } from '@/client/volume-gain';
import { useWebAudio } from '@/ui/use-web-audio';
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
  const danmakuRef = React.useRef<DanmakuHandle>(null);

  const [immersive, setImmersive] = React.useState(false);
  const [showSettings, setShowSettings] = React.useState(false);
  const [showViewers, setShowViewers] = React.useState(false);
  const [pipHidden, setPipHidden] = React.useState(false);
  const [danmakuOn, setDanmakuOn] = React.useState(true);
  const [sendAsDanmaku, setSendAsDanmaku] = React.useState(true);
  /** 弹幕浮窗：房主在别的窗口看片时，弹幕浮在上面 */
  const danmakuPipRef = React.useRef<DanmakuPipHandle | null>(null);
  const [danmakuPipOn, setDanmakuPipOn] = React.useState(false);
  const danmakuPipSupported = React.useMemo(() => isDanmakuPipSupported(), []);

  const { idle, bump, setPinned } = useIdleTimer();
  // 房主端本来就是靠点按钮进来的，播放几乎不会被拦；这里只留空实现占位
  const markVoicePlayable = React.useCallback(() => {}, []);
  const markVoiceBlocked = React.useCallback(() => {}, []);
  const voicesRef = React.useRef<RemoteVoicesHandle>(null);
  const voiceSources = React.useMemo<VoiceSource[]>(
    () =>
      state.voicePeers
        .map((id) => ({ id, stream: session.voiceStreamOf(id) }))
        .filter((source): source is VoiceSource => !!source.stream),
    [session, state.voicePeers],
  );

  // iOS 上 <audio>.volume 写不动、媒体元素里的远端流还出不了声，只能走 Web Audio；桌面端照旧
  const volumeControllable = React.useMemo(() => canControlElementVolume(), []);
  const [gain] = React.useState(() => new VolumeGain(!volumeControllable));
  const { routed: webAudio, ready: gainReady, unlock } = useWebAudio(gain);

  // 观众发来的弹幕走这里飘
  // 弹幕统一从这里出去：画面上的那一层 + （可选）独立浮窗
  const spawnDanmaku = React.useCallback(
    (text: string) => {
      danmakuRef.current?.spawn(text);
      // 关掉「弹幕」开关时两边一起停，别出现画面里没有、浮窗里有的怪状态
      if (danmakuOn) danmakuPipRef.current?.spawn(text);
    },
    [danmakuOn],
  );

  React.useEffect(() => {
    session.onDanmaku = spawnDanmaku;
    return () => {
      session.onDanmaku = null;
    };
  }, [session, spawnDanmaku]);

  const toggleDanmakuPip = React.useCallback(async () => {
    const current = danmakuPipRef.current;
    if (current?.isOpen()) {
      current.close();
      danmakuPipRef.current = null;
      setDanmakuPipOn(false);
      return;
    }
    const handle = await openDanmakuPip('弹幕', () => {
      danmakuPipRef.current = null;
      setDanmakuPipOn(false);
    });
    if (!handle) {
      toast('这个浏览器不支持弹幕浮窗，请用桌面版 Chrome / Edge');
      return;
    }
    danmakuPipRef.current = handle;
    setDanmakuPipOn(true);
  }, []);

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

  // 音量单独一处，免得拖动滑块把正在播的语音重绑一遍（语音元素在 RemoteVoices 里）
  React.useEffect(() => {
    gain.setVolume(state.volume);
  }, [gain, state.volume]);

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

  // 摄像头关了就是 null，小窗整个不渲染（不再留「摄像头已关」的空框）
  const remoteSources = state.remoteCameras
    .map((cam) => ({ ...cam, stream: session.remoteCameraStreamOf(cam.id) }))
    .filter((cam): cam is CameraSource => !!cam.stream);
  const selfSource = state.cameraEnabled ? session.cameraStream : null;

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

        <CameraPip
          className="bottom-[60px] left-3 w-[22%] min-w-[92px] max-w-[200px]"
          self={selfSource}
          remotes={remoteSources}
          hidden={pipHidden}
          onHiddenChange={setPipHidden}
          storageKey="looklook.pipSize.host"
          {...(isDocPipSupported()
            ? {
                onPopOut: (video: HTMLVideoElement) => {
                  void openDocPip(video, { title: '对方摄像头' }).then((opened) => {
                    if (!opened) toast('这个浏览器不支持独立窗口，请用桌面版 Chrome');
                  });
                },
              }
            : {})}
        />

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
        onDanmaku={spawnDanmaku}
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
          // 借这次点击把增益图拉起来，iOS 只认手势
          unlock();
          setShowSettings((v) => !v);
          setShowViewers(false);
          bump();
        }}
        danmakuOn={danmakuOn}
        onDanmakuChange={setDanmakuOn}
        danmakuPipSupported={danmakuPipSupported}
        danmakuPipOn={danmakuPipOn}
        onToggleDanmakuPip={() => void toggleDanmakuPip()}
      />

      {showViewers ? (
        <ViewersPanel state={state} onClose={() => setShowViewers(false)} onKick={(id) => session.kickViewer(id)} />
      ) : null}

      {showSettings ? (
        <SettingsPanel
          session={session}
          state={state}
          volumeControllable={volumeControllable || gainReady}
          audioReport={gain.describe()}
          onUnlock={unlock}
          onClose={() => setShowSettings(false)}
        />
      ) : null}

      <RemoteVoices
        ref={voicesRef}
        sources={voiceSources}
        volume={state.volume}
        gain={gain}
        webAudio={webAudio}
        onPlayable={markVoicePlayable}
        onBlocked={markVoiceBlocked}
      />
    </section>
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
  onDanmaku,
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
  onDanmaku: (text: string) => void;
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
            if (ok && useDanmaku && danmakuOn) onDanmaku(text);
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
  danmakuOn,
  onDanmakuChange,
  danmakuPipSupported,
  danmakuPipOn,
  onToggleDanmakuPip,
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
  danmakuOn: boolean;
  onDanmakuChange: (next: boolean) => void;
  danmakuPipSupported: boolean;
  danmakuPipOn: boolean;
  onToggleDanmakuPip: () => void;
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

      {danmakuPipSupported ? (
        <Button
          variant={danmakuPipOn ? 'player-on' : 'player'}
          size="player-icon"
          onClick={onToggleDanmakuPip}
          title="弹幕浮窗：浏览器挂后台 / 在看别的窗口时也能看到弹幕"
          aria-pressed={danmakuPipOn}
        >
          <PictureInPicture2 />
        </Button>
      ) : null}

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
  volumeControllable,
  audioReport,
  onUnlock,
  onClose,
}: {
  session: HostSession;
  state: HostSnapshot;
  /** 对方语音这条链路到底能不能调（iOS 要看增益图有没有起来） */
  volumeControllable: boolean;
  /** 音频图状态（诊断用，直接显示在面板底下） */
  audioReport: string;
  /** 再试一次把增益图拉起来（拖滑条 / 点按钮时调用） */
  onUnlock: () => void;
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
            {volumeControllable ? `${Math.round(state.volume * 100)}%` : '请用手机音量键'}
          </span>
        </div>
        <Slider
          value={[state.volume]}
          min={0}
          max={1}
          step={0.05}
          onValueChange={([value]) => {
            // 拖滑条本身就是用户手势：顺手再试一次把增益图拉起来
            onUnlock();
            session.setVolume(value ?? 0);
          }}
        />
      </div>

      <div className="mb-3 flex flex-col gap-2">
        <div className="flex items-center justify-between text-[12.5px] text-muted-2">
          <span>我的麦克风</span>
          <span className="font-mono text-[12.5px] text-muted">
            {Math.round(state.micGain * 100)}%
          </span>
        </div>
        <Slider
          value={[state.micGain]}
          min={0}
          max={2}
          step={0.1}
          onValueChange={([value]) => session.setMicGain(value ?? 1)}
        />
        <span className="text-[11.5px] leading-relaxed text-muted-2">
          超过 100% 会放大你说话的声音，观众那边听得更清楚。下次进来还是这个值。
        </span>
      </div>

      <label className="mb-3 flex cursor-pointer items-center justify-between gap-3 text-[12.5px] text-muted-2">
        <span>
          人声增强
          <span className="ml-1 text-[11.5px] text-muted-2">（高通 + 清晰度 + 噪声门 + 限幅）</span>
        </span>
        <Switch
          checked={state.micDsp}
          onCheckedChange={(next) => session.setMicDsp(next)}
          aria-label="人声增强"
        />
      </label>

      <div className="flex items-center gap-2.5 rounded-sm border border-border bg-surface-2 px-2.5 py-2">
        <span className="shrink-0 text-[11.5px] tracking-wide text-muted-2">共享音量</span>
        <MicMeter sample={() => session.sampleSharedLevel()} />
      </div>

      {/* 诊断：本地电平表只能说明「采到了」，说明不了「发出去了没有」 */}
      <div className="mt-2 space-y-0.5 font-mono text-[11.5px] leading-relaxed text-muted-2">
        <p className="m-0">{session.micReport()}</p>
        <p className="m-0">{session.voiceReport()}</p>
        <p className="m-0">{audioReport}</p>
      </div>
    </div>
  );
}