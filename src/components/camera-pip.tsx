import { ChevronLeft, ChevronRight, MonitorPlay, X } from 'lucide-react';
import * as React from 'react';
import { makeDraggable, makeResizable } from '@/client/draggable';
import { cn } from '@/ui/lib/utils';

export interface CameraSource {
  /** 'host' / 观众 viewerId / 'self' */
  id: string;
  label: string;
  stream: MediaStream;
}

/**
 * 摄像头小窗。
 *
 * 规则（和聊天抽屉对齐）：
 *   - 同一时间只显示一路，多路可选时右上角有一排小标签切换；
 *   - 哪一路没了就自动换到还开着的那路，全没了整个消失（不留空框）；
 *   - 可以拖动、右下角缩放、点 × 收起——收起后**在原来那一侧留一个贴边的小箭头**
 *     （和微信一样），点箭头原地展开，不占顶部按钮的位置；
 *   - 收起只影响自己这边，不会去关别人的摄像头。
 */
export function CameraPip({
  self,
  remotes,
  hidden,
  onHiddenChange,
  storageKey = 'looklook.pipSize',
  className,
  onPopOut,
}: {
  /** 自己的摄像头流；自己关了摄像头就传 null */
  self: MediaStream | null;
  /** 别人的摄像头流，已经过滤掉「关掉 / 没画面」的 */
  remotes: CameraSource[];
  hidden: boolean;
  onHiddenChange: (hidden: boolean) => void;
  storageKey?: string;
  className?: string;
  /** 只对别人的画面生效：弹出独立窗口（跨标签页可见） */
  onPopOut?: (video: HTMLVideoElement) => void;
}) {
  const videoRef = React.useRef<HTMLVideoElement>(null);
  const rootRef = React.useRef<HTMLDivElement>(null);
  /** 想看的那一路；为空或者那一路没了就退回第一个能看的 */
  const [picked, setPicked] = React.useState<string | null>(null);
  /** 收起后贴哪一边（按收起那一刻小窗的位置定） */
  const [side, setSide] = React.useState<'left' | 'right'>('left');

  const sources = React.useMemo<CameraSource[]>(
    () => [...remotes, ...(self ? [{ id: 'self', label: '我', stream: self }] : [])],
    [remotes, self],
  );

  const active = sources.find((source) => source.id === picked) ?? sources[0] ?? null;

  /** 小窗太窄，一排标签会糊成一团：点标签就切到下一位 */
  const cycle = (): void => {
    if (sources.length < 2) return;
    const index = sources.findIndex((source) => source.id === active?.id);
    const next = sources[(index + 1) % sources.length];
    if (next) setPicked(next.id);
  };

  // 只跟「流本身」走：每次渲染 sources 都是新数组，不能拿 active 对象当依赖，
  // 否则会反复给 video 重挂 srcObject，画面一卡一卡的
  const activeStream = active?.stream ?? null;
  React.useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.srcObject === activeStream) return;
    video.srcObject = activeStream;
    if (activeStream) void video.play().catch(() => {});
  }, [activeStream]);

  // 用回调 ref 接线：小窗是条件渲染的，普通 effect 在挂载时拿到的还是 null
  const wire = React.useCallback(
    (node: HTMLDivElement | null) => {
      rootRef.current = node;
      if (!node) return;
      makeDraggable(node);
      makeResizable(node, { storageKey });
    },
    [storageKey],
  );

  const hide = (): void => {
    const node = rootRef.current;
    if (node) {
      const rect = node.getBoundingClientRect();
      setSide(rect.left + rect.width / 2 < window.innerWidth / 2 ? 'left' : 'right');
    }
    onHiddenChange(true);
  };

  if (!active) return null;

  // 收起状态：原来那一侧的贴边箭头，点一下就原地展开
  if (hidden) {
    const Icon = side === 'left' ? ChevronRight : ChevronLeft;
    return (
      <button
        type="button"
        onClick={() => onHiddenChange(false)}
        title="展开摄像头小窗"
        aria-label="展开摄像头小窗"
        className={cn(
          'fixed top-1/2 z-[6] flex h-16 w-5 -translate-y-1/2 items-center justify-center border border-white/12 bg-black/55 text-ink/80 backdrop-blur-md transition-colors hover:bg-black/75 hover:text-ink',
          side === 'left' ? 'left-0 rounded-r-md border-l-0' : 'right-0 rounded-l-md border-r-0',
        )}
      >
        <Icon className="size-4" />
      </button>
    );
  }

  return (
    <div
      ref={wire}
      className={cn(
        'pip-slot absolute touch-none overflow-hidden rounded-md border border-white/15 bg-[#0a0a0d] shadow-lift',
        className,
      )}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        // 摄像头这条路只传画面；静音只是为了让 iOS/Chrome 放行自动播放
        muted
        className={cn('size-full object-cover', active.id === 'self' && '-scale-x-100')}
      />

      <div className="absolute inset-x-1 top-1 flex flex-wrap items-start gap-1 opacity-60 transition-opacity hover:opacity-100 focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100 [.pip-slot:hover_&]:opacity-100">
        {sources.length > 1 ? (
          <button
            type="button"
            data-pip-switch
            onClick={cycle}
            // 完整名单放 aria-label；title 只留一句短的，避免原生提示框糊在小窗上
            title="切换摄像头"
            aria-label={`切换摄像头，可选：${sources.map((source) => source.label).join('、')}`}
            className="max-w-[calc(100%-62px)] truncate rounded-pill border border-white/12 bg-black/85 px-2 py-0.5 text-[11px] text-ink hover:bg-black/95"
          >
            {active.label}
          </button>
        ) : (
          <span className="max-w-[calc(100%-62px)] truncate rounded-pill bg-black/85 px-2 py-0.5 text-[11px] text-ink/85">
            {active.label}
          </span>
        )}

        <span className="flex-1" />

        {onPopOut && active.id !== 'self' ? (
          <button
            type="button"
            title="弹出独立窗口：切到别的标签页也不会消失"
            onClick={() => {
              const video = videoRef.current;
              if (video) onPopOut(video);
            }}
            className="grid size-6 place-items-center rounded-xs bg-black/60 text-ink/85 backdrop-blur-sm hover:bg-black/80"
          >
            <MonitorPlay className="size-3.5" />
          </button>
        ) : null}

        <button
          type="button"
          title="收起小窗（在原位置留一个箭头，点一下展开）"
          aria-label="收起摄像头小窗"
          onClick={hide}
          className="grid size-6 place-items-center rounded-xs bg-black/60 text-ink/85 backdrop-blur-sm hover:bg-black/80"
        >
          <X className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
