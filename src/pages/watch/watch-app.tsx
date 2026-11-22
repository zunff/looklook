import {
  Info,
  Maximize2,
  MonitorPlay,
  MessageCircle,
  Mic,
  MicOff,
  Minimize2,
  Pause,
  Play,
  RotateCw,
  Volume2,
  Video,
  VideoOff,
  X,
} from 'lucide-react';
import * as React from 'react';
import { CameraPip } from '@/components/camera-pip';
import type { CameraSource } from '@/components/camera-pip';
import { ChatPanel } from '@/components/chat/chat-panel';
import { RemoteVoices } from '@/components/remote-voices';
import type { RemoteVoicesHandle, VoiceSource } from '@/components/remote-voices';
import { DanmakuLayer } from '@/components/danmaku-layer';
import type { DanmakuHandle } from '@/components/danmaku-layer';
import { MicMeter } from '@/components/mic-meter';
import { StatusPill } from '@/components/status-pill';
import { canControlElementVolume } from '@/client/media-capabilities';
import { SpeechDuck } from '@/client/speech-duck';
import { useWebAudio } from '@/ui/use-web-audio';
import { VolumeGain } from '@/client/volume-gain';
import { composerPlacement } from '@/client/message-composer';
import { parseRoomId } from '@/shared/protocol';
import { ViewerSession } from '@/session/viewer-session';
import type { ViewerSnapshot } from '@/session/viewer-session';
import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import { Slider } from '@/ui/slider';
import { Switch } from '@/ui/switch';
import { Toaster, toast } from '@/ui/toast';
import { useIdleTimer } from '@/ui/use-idle';
import { cn } from '@/ui/lib/utils';

function loadDuckOn(): boolean {
  try {
    return localStorage.getItem('looklook.duck') !== '0';
  } catch {
    return true;
  }
}

export function WatchApp() {
  const roomId = React.useMemo(() => parseRoomId(location.pathname, location.search), []);
  const [session] = React.useState(() => new ViewerSession(roomId));
  const state = React.useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);

  const videoRef = React.useRef<HTMLVideoElement>(null);
  const danmakuRef = React.useRef<DanmakuHandle>(null);

  const [danmakuOn, setDanmakuOn] = React.useState(true);
  const [chatOpen, setChatOpen] = React.useState(false);
  const [statsOpen, setStatsOpen] = React.useState(false);
  const [volumeOpen, setVolumeOpen] = React.useState(false);
  const [composerOpen, setComposerOpen] = React.useState(false);
  const [pipHidden, setPipHidden] = React.useState(false);
  const [immersive, setImmersive] = React.useState(false);
  const [landscape, setLandscape] = React.useState(false);
  // iOS 上媒体元素音量只读，远端流的声音还得绕开元素本身：改走 Web Audio 增益图
  const volumeControllable = React.useMemo(() => canControlElementVolume(), []);
  const [gain] = React.useState(() => new VolumeGain(!volumeControllable));
  // routed：声音走增益图（iOS）；ready：图真的在跑，音量确实能调
  const { routed: webAudio, ready: gainReady, unlock } = useWebAudio(gain);
  // 对方一说话就把视频压下去，省得字幕/台词听不清
  const [duckOn, setDuckOn] = React.useState(loadDuckOn);
  const [peerSpeaking, setPeerSpeaking] = React.useState(false);
  const [duck] = React.useState(() => new SpeechDuck(setPeerSpeaking));
  const duckFactor = React.useRef(1);
  const { idle, bump, hideNow, setPinned } = useIdleTimer(3200);
  const voicesRef = React.useRef<RemoteVoicesHandle>(null);
  const markVoicePlayable = React.useCallback(() => session.markVoicePlayable(), [session]);
  const markVoiceBlocked = React.useCallback(() => session.markVoiceBlocked(), [session]);
  const voiceSources = React.useMemo<VoiceSource[]>(
    () =>
      state.voicePeers
        .map((id) => ({ id, stream: session.voiceStreamOf(id) }))
        .filter((source): source is VoiceSource => !!source.stream),
    [session, state.voicePeers],
  );

  React.useEffect(() => {
    void session.init();
    return () => session.dispose();
  }, [session]);

  React.useEffect(() => {
    session.chatOpen = chatOpen;
    if (chatOpen) session.markChatRead();
  }, [chatOpen, session]);

  // 对方发来的弹幕走这里飘，不经过 React 状态
  React.useEffect(() => {
    session.onDanmaku = (text) => danmakuRef.current?.spawn(text);
    return () => {
      session.onDanmaku = null;
    };
  }, [session]);

  React.useEffect(() => {
    setPinned(chatOpen || statsOpen || volumeOpen || composerOpen || !!state.overlay);
  }, [chatOpen, statsOpen, volumeOpen, composerOpen, state.overlay, setPinned]);

  // ---- 媒体流 ----
  // 只负责挂流。音量单独一个 effect —— 否则拖一下音量条就会重新赋值 srcObject，
  // 正在播的流被打断（手机上尤其明显）。
  React.useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!state.hasMedia) {
      video.srcObject = null;
      gain.retain('media', []);
      return;
    }
    video.srcObject = session.mediaStream;
    // iOS：声音从增益图出，元素本身静音只当屏幕用
    gain.attach(session.mediaStream, 'media');
    gain.setStreamFactor(session.mediaStream, duckFactor.current);
    video.volume = Math.min(1, session.getSnapshot().volume * duckFactor.current);
    video.play().then(
      () => session.hideOverlay(),
      // 移动端 Safari 必然走到这里：手势早已过期。给一个真按钮，别留黑屏。
      () => session.markTapToPlay(),
    );
  }, [gain, session, state.hasMedia]);

  const applyOutputVolume = React.useCallback(() => {
    const base = session.getSnapshot().volume;
    const video = videoRef.current;
    if (webAudio) {
      // 语音跟总音量走，画面再乘上「对方说话」的压低系数
      gain.setVolume(base);
      gain.setStreamFactor(session.mediaStream, duckFactor.current);
      return;
    }
    const ducked = Math.min(1, Math.max(0, base * duckFactor.current));
    if (video) video.volume = ducked;
  }, [gain, session, webAudio]);

  React.useEffect(() => {
    applyOutputVolume();
  }, [applyOutputVolume, state.volume]);

  // 压低/恢复都走 240ms 的斜坡，别让音量啪地跳一下
  React.useEffect(() => {
    const to = duckOn && peerSpeaking ? 0.22 : 1;
    const from = duckFactor.current;
    if (from === to) return;
    let raf = 0;
    const start = performance.now();
    const step = (): void => {
      const t = Math.min(1, (performance.now() - start) / 240);
      duckFactor.current = from + (to - from) * t;
      applyOutputVolume();
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [applyOutputVolume, duckOn, peerSpeaking]);

  // 有语音流才谈得上「谁在说话」
  React.useEffect(() => {
    duck.attach(duckOn ? voiceSources.map((source) => source.stream) : []);
    return () => duck.attach([]);
  }, [duck, duckOn, voiceSources]);

  React.useEffect(() => () => duck.dispose(), [duck]);

  React.useEffect(() => {
    try {
      localStorage.setItem('looklook.duck', duckOn ? '1' : '0');
    } catch {
      /* 存不下不影响功能 */
    }
  }, [duckOn]);


  // ---- 全屏 / 横屏 ----
  React.useEffect(() => {
    const onChange = (): void => setImmersive(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggleFullscreen = async (): Promise<void> => {
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
      return;
    }
    try {
      await document.documentElement.requestFullscreen();
    } catch {
      toast('使用网页沉浸模式，保留弹幕和互动');
    }
  };

  const toggleLandscape = async (): Promise<void> => {
    const next = !landscape;
    setLandscape(next);
    if (!next) {
      screen.orientation?.unlock?.();
      return;
    }
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
      const orientation = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
      await orientation?.lock?.('landscape');
    } catch {
      toast('这个浏览器不支持锁定屏幕方向，请手动横屏');
    }
  };

  const closePanels = (): void => {
    setChatOpen(false);
    setStatsOpen(false);
    setVolumeOpen(false);
    setComposerOpen(false);
  };

  const send = (text: string, asDanmaku: boolean): boolean => {
    const ok = session.sendChat(text, asDanmaku);
    if (ok && asDanmaku && danmakuOn) danmakuRef.current?.spawn(text);
    // 手机上的抽屉是全屏的，不收起来就看不见刚发出去的弹幕
    if (ok && window.matchMedia('(max-width: 640px)').matches) {
      setChatOpen(false);
      setComposerOpen(false);
    }
    return ok;
  };

  const busyPanels = chatOpen || statsOpen || volumeOpen || composerOpen;


  // 摄像头关了就是 null，小窗不再留空框
  const remoteSources = state.remoteCameras
    .map((cam) => ({ ...cam, stream: session.remoteCameraStreamOf(cam.id) }))
    .filter((cam): cam is CameraSource => !!cam.stream);
  const selfSource = state.cameraEnabled ? session.localCameraStream : null;

  // ---- 手机手势：左半边上下滑调亮度，右半边调音量 ----
  const [brightness, setBrightness] = React.useState(1);
  const [hud, setHud] = React.useState<{ kind: 'brightness' | 'volume' | 'system'; value: number } | null>(null);
  const hudTimer = React.useRef(0);
  const gesture = React.useRef<{
    side: 'left' | 'right';
    startY: number;
    startValue: number;
    moved: boolean;
    id: number;
  } | null>(null);
  // 滑动结束后紧跟的 click 不能再去切换控制条
  const suppressTap = React.useRef(0);

  const showHud = React.useCallback((kind: 'brightness' | 'volume' | 'system', value: number) => {
    setHud({ kind, value });
    window.clearTimeout(hudTimer.current);
    hudTimer.current = window.setTimeout(() => setHud(null), 900);
  }, []);
  React.useEffect(() => () => window.clearTimeout(hudTimer.current), []);

  const onVideoPointerDown = (event: React.PointerEvent<HTMLVideoElement>): void => {
    if (event.pointerType !== 'touch' || state.overlay || busyPanels) return;
    // iOS：借这次手势把增益图拉起来，后面滑动才有意义
    unlock();
    duck.resume();
    const rect = event.currentTarget.getBoundingClientRect();
    const side = event.clientX - rect.left < rect.width / 2 ? 'left' : 'right';
    gesture.current = {
      side,
      startY: event.clientY,
      startValue: side === 'left' ? brightness : state.volume,
      moved: false,
      id: event.pointerId,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* 合成事件/部分浏览器没有可捕获的指针，忽略即可 */
    }
  };

  const onVideoPointerMove = (event: React.PointerEvent<HTMLVideoElement>): void => {
    if (event.pointerType === 'mouse') {
      bump();
      return;
    }
    const active = gesture.current;
    if (!active || active.id !== event.pointerId) return;
    const dy = active.startY - event.clientY;
    if (!active.moved && Math.abs(dy) < 10) return; // 手指没怎么动，还当成点击
    active.moved = true;
    const span = Math.max(160, window.innerHeight * 0.6);
    const next = active.startValue + dy / span;
    if (active.side === 'left') {
      const value = Math.min(1, Math.max(0.2, next));
      setBrightness(value);
      showHud('brightness', value);
    } else {
      const value = Math.min(1, Math.max(0, next));
      session.setVolume(value);
      // 增益图没起来就别假装调了
      showHud(volumeControllable || gainReady ? 'volume' : 'system', value);
    }
  };

  const onVideoPointerUp = (event: React.PointerEvent<HTMLVideoElement>): void => {
    const active = gesture.current;
    if (!active || active.id !== event.pointerId) return;
    if (active.moved) suppressTap.current = performance.now() + 350;
    gesture.current = null;
  };

  const onVideoClick = (): void => {
    if (performance.now() < suppressTap.current) return;
    if (busyPanels) {
      closePanels();
      return;
    }
    // 控制条正显示着就立刻收起，已经收起了再点就唤回来
    if (idle) bump();
    else hideNow();
  };

  return (
    <div className="fixed inset-0 overflow-hidden bg-black">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        disablePictureInPicture
        // 声音走 Web Audio 图时元素必须静音，否则会听到两份
        muted={webAudio}
        onPointerDown={onVideoPointerDown}
        onPointerMove={onVideoPointerMove}
        onPointerUp={onVideoPointerUp}
        onPointerCancel={onVideoPointerUp}
        onClick={onVideoClick}
        onDoubleClick={() => void toggleFullscreen()}
        onPlaying={() => session.hideOverlay()}
        style={brightness < 0.995 ? { filter: `brightness(${brightness})` } : undefined}
        className={cn(
          'block size-full touch-none bg-black object-contain',
          // 没画面的时候别留一块黑框，交给下面的占位卡片
          !state.hasMedia && 'opacity-0',
        )}
      />

      {/* 等对方开始共享时的占位：不给一块纯黑的空框 */}
      {!state.hasMedia && !state.overlay ? (
        <div
          role="status"
          className="absolute inset-0 z-[3] flex flex-col items-center justify-center gap-2 px-8 text-center"
          onClick={onVideoClick}
        >
          <span className="grid size-12 place-items-center rounded-pill border border-border-2 bg-surface-2/70 text-muted-2">
            <MonitorPlay className="size-5" />
          </span>
          <p className="m-0 mt-1.5 text-[15px] text-ink/85">对方还没开始共享</p>
          <p className="m-0 max-w-[300px] text-[12.5px] leading-relaxed text-muted-2">
            等对方点「共享标签页」，画面和声音会自动过来。
          </p>
          {state.roomId ? (
            <span className="mt-1.5 rounded-pill border border-border bg-surface-2/70 px-3 py-1 font-mono text-[11.5px] text-muted-2">
              房间 {state.roomId}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* 给顶部按钮和底部控制条让出安全区，弹幕只在画面中间飞 */}
      <div className="pointer-events-none absolute inset-x-0 top-[64px] bottom-[92px] z-[4]">
        <DanmakuLayer ref={danmakuRef} enabled={danmakuOn} />
      </div>
      <RemoteVoices
        ref={voicesRef}
        sources={voiceSources}
        volume={state.volume}
        gain={gain}
        webAudio={webAudio}
        onPlayable={markVoicePlayable}
        onBlocked={markVoiceBlocked}
      />

      <CameraPip
        className="bottom-[calc(90px+var(--safe-bottom))] left-3 z-[5] w-[22%] min-w-[92px] max-w-[200px]"
        self={selfSource}
        remotes={remoteSources}
        hidden={pipHidden}
        onHiddenChange={setPipHidden}
        storageKey="looklook.pipSize.viewer"
      />

      {/* 顶部状态 */}
      <div
        onPointerMove={() => bump()}
        className={cn(
          'pointer-events-none absolute inset-x-0 top-0 z-[20] flex flex-wrap items-center justify-end gap-1.5 px-3 pb-6 pt-[max(10px,var(--safe-top))] transition-opacity duration-200',
          idle && 'opacity-0',
        )}
      >
        {state.voiceBlocked ? (
          <Button
            variant="player-warn"
            size="player-icon"
            className="pointer-events-auto"
            title="浏览器拦住了自动播放，点一下恢复对方语音"
            onClick={() => {
              voicesRef.current?.playAll();
              session.markVoicePlayable();
            }}
          >
            <Volume2 />
          </Button>
        ) : null}
        <Button
          variant={state.micOpen && !state.micMuted ? 'player-on' : 'player'}
          size="player-icon"
          className="pointer-events-auto"
          onClick={() => void session.toggleMic()}
          title={state.micOpen ? '静音' : '开麦'}
        >
          {state.micOpen && !state.micMuted ? <Mic /> : <MicOff />}
        </Button>
        <MicMeter sample={() => (state.micOpen && !state.micMuted ? 0.4 : 0)} className="hidden sm:inline-flex" />
        <Button
          variant={state.cameraOpen && state.cameraEnabled ? 'player-on' : 'player'}
          size="player-icon"
          className="pointer-events-auto"
          onClick={() => void session.toggleCamera()}
          title="摄像头"
        >
          {state.cameraOpen && state.cameraEnabled ? <Video /> : <VideoOff />}
        </Button>
        <Button
          variant="player"
          size="player-icon"
          className="pointer-events-auto"
          onClick={() => {
            setVolumeOpen((open) => !open);
            setStatsOpen(false);
            duck.resume();
          }}
          title="对方音量"
        >
          <Volume2 />
        </Button>
        <Button
          variant="player"
          size="player-icon"
          className="pointer-events-auto"
          onClick={() => {
            setChatOpen((open) => !open);
            setVolumeOpen(false);
          }}
          title="聊天"
        >
          <MessageCircle />
        </Button>
        <StatusPill text={state.statsText} className="pointer-events-auto hidden sm:inline-flex" />
      </div>

      {/* 手势 HUD：滑动时告诉你在调什么 */}
      {hud ? (
        <div className="pointer-events-none absolute left-1/2 top-1/2 z-[28] -translate-x-1/2 -translate-y-1/2 rounded-pill border border-white/12 bg-black/72 px-4 py-2 text-[13px] text-ink backdrop-blur-md">
          {hud.kind === 'brightness'
            ? `亮度 ${Math.round(hud.value * 100)}%`
            : hud.kind === 'volume'
              ? `音量 ${Math.round(hud.value * 100)}%`
              : '音量请用手机侧面的音量键'}
        </div>
      ) : null}

      {/* 音量浮层：上面是听到的，下面是我说话的 */}
      {volumeOpen ? (
        <div
          data-panel
          className="absolute right-3 top-[calc(56px+var(--safe-top))] z-[26] flex w-[min(280px,calc(100%-24px))] flex-col gap-3 rounded-md border border-border-2 bg-surface/96 p-3.5 shadow-float backdrop-blur-xl"
        >
          {volumeControllable || gainReady ? (
            <div className="flex items-center gap-2.5">
              <span className="w-[68px] shrink-0 whitespace-nowrap text-[12px] text-muted">对方音量</span>
              <Slider
                value={[state.volume]}
                min={0}
                max={1}
                step={0.05}
                onValueChange={([value]) => {
                  // 每次拖都再试一下：iOS 上要手势才肯给音频会话，拖滑条本身就是手势
                  unlock();
                  session.setVolume(value ?? 0);
                }}
              />
              <span className="w-9 shrink-0 whitespace-nowrap text-right font-mono text-[12px] text-muted">
                {Math.round(state.volume * 100)}%
              </span>
            </div>
          ) : (
            <>
              <span className="text-[12.5px] leading-relaxed text-muted-2">
                这个浏览器不允许网页改音量，请用手机侧面的音量键。
              </span>
              <Button size="sm" variant="ghost" onClick={unlock} className="self-start">
                点这里重试网页音量
              </Button>
            </>
          )}
          <div className="flex items-center gap-2.5 border-t border-border pt-3">
            <span className="w-[68px] shrink-0 whitespace-nowrap text-[12px] text-muted">我的麦克风</span>
            <Slider
              value={[state.micGain]}
              min={0}
              max={2}
              step={0.1}
              onValueChange={([value]) => session.setMicGain(value ?? 1)}
            />
            <span className="w-9 shrink-0 whitespace-nowrap text-right font-mono text-[12px] text-muted">
              {Math.round(state.micGain * 100)}%
            </span>
          </div>
          <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-border pt-3 text-[12px] text-muted">
            <span className="whitespace-nowrap">人声增强</span>
            <Switch
              checked={state.micDsp}
              onCheckedChange={(next) => session.setMicDsp(next)}
              aria-label="人声增强"
            />
          </label>
          <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-border pt-3 text-[12px] text-muted">
            <span className="whitespace-nowrap">对方说话时压低视频</span>
            <Switch
              checked={duckOn}
              onCheckedChange={(next) => {
                unlock();
                setDuckOn(next);
              }}
              aria-label="对方说话时压低视频"
            />
          </label>
          {/* 调音量时就在眼前放一行状态：哪条路在用、图起没起来 */}
          <p className="m-0 border-t border-border pt-2 font-mono text-[11px] leading-relaxed text-muted-2">
            {gain.describe()}
          </p>
        </div>
      ) : null}

      {/* 底部控制条 */}
      <div
        onPointerMove={() => bump()}
        className={cn(
          'absolute left-1/2 z-[22] flex w-[min(720px,calc(100%-16px))] -translate-x-1/2 items-center gap-1 rounded-md border border-white/10 bg-[#17171b]/78 px-1.5 py-1.5 shadow-float backdrop-blur-xl transition-all duration-200',
          'bottom-[calc(clamp(16px,4dvh,40px)+var(--safe-bottom))]',
          idle && 'pointer-events-none translate-y-3 opacity-0',
        )}
      >
        <button
          type="button"
          onClick={() => setComposerOpen(true)}
          className="h-9 min-w-0 flex-1 rounded-pill border border-white/16 bg-white/6 px-3.5 text-left text-[13px] text-ink/70 transition-colors hover:bg-white/12 hover:text-ink"
        >
          发弹幕…
        </button>

        <Button
          variant="player"
          size="player-icon"
          onClick={() => session.requestSourcePlayback()}
          disabled={!state.playback.available || state.playback.pending}
          aria-pressed={state.playback.paused === true}
          title={state.playback.available ? (state.playback.paused ? '继续源视频' : '暂停源视频') : state.playback.message}
          className={cn(
            !state.playback.available && 'text-bad/80',
            state.playback.paused && 'bg-warn/18 text-warn',
            state.playback.pending && 'opacity-60',
          )}
        >
          {state.playback.paused ? <Play /> : <Pause />}
        </Button>

        <Button
          variant="player"
          size="player-icon"
          onClick={() => void session.catchUpToLive(videoRef.current)}
          title="追上最新画面"
        >
          <RotateCw />
        </Button>

        <label className="flex cursor-pointer select-none items-center gap-1 px-1 text-[12.5px] text-ink/80">
          <Switch checked={danmakuOn} onCheckedChange={setDanmakuOn} aria-label="显示弹幕" />
          <span className="hidden sm:inline">弹幕</span>
        </label>

        <Button
          variant="player"
          size="player-icon"
          onClick={() => setStatsOpen((open) => !open)}
          title="连接详情"
        >
          <Info />
        </Button>

        <Button variant="player" size="player-icon" onClick={() => void toggleLandscape()} title="横屏">
          <RotateCw className="rotate-90" />
        </Button>

        <Button variant="player" size="player-icon" onClick={() => void toggleFullscreen()} title="全屏">
          {immersive ? <Minimize2 /> : <Maximize2 />}
        </Button>
      </div>

      {/* 聊天抽屉 */}
      <aside
        className={cn(
          'absolute inset-y-0 right-0 z-[25] flex w-full flex-col border-l border-border-2 bg-surface/95 backdrop-blur-xl transition-transform duration-[260ms] ease-[var(--ease-out-soft)] sm:w-[min(340px,100%)]',
          chatOpen ? 'translate-x-0' : 'translate-x-full',
        )}
      >
        {session.chat ? (
          <ChatPanel
            store={session.chat}
            danmakuShown={danmakuOn}
            onDanmakuShownChange={setDanmakuOn}
            onClose={() => setChatOpen(false)}
            onSend={send}
          />
        ) : null}
      </aside>

      {/* 连接详情 */}
      {statsOpen ? (
        <div className="absolute right-3 top-[calc(56px+var(--safe-top))] z-[26] w-[min(380px,calc(100%-24px))] rounded-md border border-border-2 bg-surface/96 p-4 shadow-float backdrop-blur-xl">
          <div className="mb-2 flex items-center gap-2 text-[13px] font-semibold text-muted">
            画质与连接
            <span className="flex-1" />
            <button
              type="button"
              onClick={() => setStatsOpen(false)}
              aria-label="关闭连接详情"
              className="grid size-6 place-items-center rounded-xs text-muted-2 hover:bg-surface-3 hover:text-ink"
            >
              <X className="size-3.5" />
            </button>
          </div>
          <p className="m-0 font-mono text-[12.5px] text-ink/85">{state.statsText}</p>
          <p className="m-0 mt-2 whitespace-pre-line text-[13px] text-ink/85">{state.qualityInfo}</p>
          <p className="m-0 mt-2 font-mono text-[12.5px] text-muted">{state.sourceStatus}</p>
          {/* 三行诊断：流收到没有 / 轨道活没活 / 音频图跑没跑，一眼看出卡在哪一段 */}
          <div className="mt-2 space-y-0.5 font-mono text-[11.5px] leading-relaxed text-muted-2">
            <p className="m-0">{session.mediaReport()}</p>
            <p className="m-0">
              {session.voiceReport()} · 电平 {Math.round(duck.level() * 100)}%
            </p>
            <p className="m-0">{gain.describe()}</p>
          </div>
          <p className="m-0 mt-2 text-[12px] text-muted-2">
            分辨率与码率由房主控制。目标不等于实际分辨率，不会把低清画面标成高清。
          </p>
          <Button
            size="sm"
            variant="ghost"
            className="mt-3"
            onClick={() => session.toggleBuffer()}
          >
            {state.stableBuffer ? '切回实时播放' : '启用约 1 秒稳定缓冲'}
          </Button>
        </div>
      ) : null}

      {/* 输入层 */}
      {composerOpen ? <Composer session={session} onClose={() => setComposerOpen(false)} onSend={send} /> : null}

      {/* 遮罩 */}
      {state.overlay ? (
        <Overlay
          state={state}
          session={session}
          onEnter={() => void session.enter()}
          onPlay={() => void videoRef.current?.play().then(() => session.hideOverlay()).catch(() => {})}
        />
      ) : null}

      <Toaster className="z-[70]" />
    </div>
  );
}

// ---------------------------------------------------------------- 遮罩

function Overlay({
  state,
  session,
  onEnter,
  onPlay,
}: {
  state: ViewerSnapshot;
  session: ViewerSession;
  onEnter: () => void;
  onPlay: () => void;
}) {
  const overlay = state.overlay!;
  const [password, setPassword] = React.useState('');
  const [remember, setRemember] = React.useState(true);
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);

  const submit = async (): Promise<void> => {
    if (!password || busy) return;
    setBusy(true);
    setError('');
    try {
      const ok = await session.submitPassword(password, remember);
      if (!ok) {
        setError('密码不对，再试一次');
        setPassword('');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="absolute inset-0 z-[30] flex flex-col items-center justify-center gap-3.5 bg-[#0a0a0c]/90 px-6 text-center backdrop-blur-md">
      <h2 className="m-0 text-[21px] font-semibold text-ink-strong">{overlay.title}</h2>
      <p className="m-0 max-w-[440px] text-muted">
        {overlay.text}
        {overlay.kind === 'connecting' && state.roomId ? (
          <span className="ml-1 font-mono">{state.roomId}</span>
        ) : null}
      </p>
      {overlay.hint ? <p className="m-0 max-w-[440px] text-[13px] text-muted-2">{overlay.hint}</p> : null}

      {overlay.kind === 'password' ? (
        <form
          className="flex w-[min(320px,100%)] flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="房间密码"
            autoComplete="current-password"
            autoFocus
            className="text-center tracking-widest"
          />
          <label className="flex cursor-pointer items-center justify-center gap-2 text-[13.5px] text-muted">
            <input
              type="checkbox"
              checked={remember}
              onChange={(event) => setRemember(event.target.checked)}
              className="accent-accent"
            />
            记住，下次自动进入
          </label>
          {error ? <p className="m-0 text-[13px] text-bad">{error}</p> : null}
          <Button type="submit" variant="primary" size="lg" disabled={busy}>
            {busy ? '进入中…' : '进入房间'}
          </Button>
        </form>
      ) : overlay.action === 'enter' ? (
        <Button variant="primary" size="lg" onClick={onEnter}>
          进入观看
        </Button>
      ) : overlay.action === 'play' ? (
        <Button variant="primary" size="lg" onClick={onPlay}>
          播放
        </Button>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- 输入层

function Composer({
  session,
  onClose,
  onSend,
}: {
  session: ViewerSession;
  onClose: () => void;
  onSend: (text: string, asDanmaku: boolean) => boolean;
}) {
  const [text, setText] = React.useState('');
  const [asDanmaku, setAsDanmaku] = React.useState(true);
  const ref = React.useRef<HTMLFormElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [box, setBox] = React.useState({ left: 8, top: 0, width: 320 });

  // 键盘弹出时用可视视口定位，别被输入法盖住
  React.useEffect(() => {
    const place = (): void => {
      const v = window.visualViewport;
      const view = {
        left: v?.offsetLeft ?? 0,
        top: v?.offsetTop ?? 0,
        width: v?.width ?? window.innerWidth,
        height: v?.height ?? window.innerHeight,
      };
      setBox(composerPlacement(view, ref.current?.offsetHeight ?? 96));
    };
    place();
    const raf = requestAnimationFrame(place);
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);
    window.addEventListener('resize', place);
    inputRef.current?.focus({ preventScroll: true });
    return () => {
      cancelAnimationFrame(raf);
      window.visualViewport?.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('scroll', place);
      window.removeEventListener('resize', place);
    };
  }, []);

  const submit = (): void => {
    const value = text.trim();
    if (!value) return;
    if (!onSend(value, asDanmaku)) return;
    setText('');
    onClose();
  };

  return (
    <form
      ref={ref}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      style={{ left: box.left, top: box.top, width: box.width }}
      className="fixed z-[35] rounded-md border border-border-2 bg-surface p-2 shadow-float"
    >
      <div className="mb-1.5 flex items-center gap-2 text-[12px] text-muted">
        <label className="flex cursor-pointer items-center gap-1.5">
          <input
            type="checkbox"
            checked={asDanmaku}
            onChange={(event) => setAsDanmaku(event.target.checked)}
            className="accent-accent"
          />
          发送为弹幕
        </label>
        <span className="flex-1" />
        <button type="button" onClick={onClose} className="text-[12px] text-muted-2 hover:text-ink">
          收起
        </button>
      </div>
      <div className="flex gap-1.5">
        <Input
          ref={inputRef}
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="说点什么…"
          maxLength={300}
          autoComplete="off"
          enterKeyHint="send"
          className="h-11 flex-1 text-base"
        />
        <Button type="submit" variant="primary" className="h-11">
          发送
        </Button>
      </div>
    </form>
  );
}