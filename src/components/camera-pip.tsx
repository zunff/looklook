import { MonitorPlay, X } from 'lucide-react';
import * as React from 'react';
import { makeDraggable, makeResizable } from '@/client/draggable';
import { cn } from '@/ui/lib/utils';

export type PipMode = 'remote' | 'self';

/**
 * 摄像头小窗。
 *
 * 规则（和聊天抽屉对齐）：
 *   - 同一时间只显示一路：默认看对方，双方都开时可以一键切回自己；
 *   - 哪一路关了就直接收掉小窗，不留「摄像头已关」的空框；
 *   - 可以拖动、右下角缩放、点 × 隐藏——隐藏只影响自己这边，不会去关对方的摄像头。
 */
export function CameraPip({
  remote,
  local,
  hidden,
  onHiddenChange,
  storageKey = 'looklook.pipSize',
  className,
  onPopOut,
}: {
  /** 对方的摄像头流；对方关了摄像头就传 null */
  remote: MediaStream | null;
  /** 自己的摄像头流；自己关了摄像头就传 null */
  local: MediaStream | null;
  hidden: boolean;
  onHiddenChange: (hidden: boolean) => void;
  storageKey?: string;
  className?: string;
  /** 只对「对方」生效：弹出独立窗口（跨标签页可见） */
  onPopOut?: (video: HTMLVideoElement) => void;
}) {
  const [preferred, setPreferred] = React.useState<PipMode>('remote');
  const videoRef = React.useRef<HTMLVideoElement>(null);

  const remoteOn = !!remote;
  const selfOn = !!local;
  const both = remoteOn && selfOn;

  // 想看的那一路没了，就自动切到还开着的那路；两路都没了就是 null（整个不渲染）
  const active: PipMode | null =
    preferred === 'remote'
      ? remoteOn
        ? 'remote'
        : selfOn
          ? 'self'
          : null
      : selfOn
        ? 'self'
        : remoteOn
          ? 'remote'
          : null;

  const stream = (active === 'remote' ? remote : local) ?? null;

  React.useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!stream) {
      video.srcObject = null;
      return;
    }
    video.srcObject = stream;
    void video.play().catch(() => {});
  }, [stream]);

  // 用回调 ref 接线：小窗是条件渲染的，普通 effect 在挂载时拿到的还是 null
  const wire = React.useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      makeDraggable(node);
      makeResizable(node, { storageKey });
    },
    [storageKey],
  );

  if (hidden || !active) return null;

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
        muted={active === 'self'}
        className={cn('size-full object-cover', active === 'self' && '-scale-x-100')}
      />

      <div className="absolute inset-x-1 top-1 flex items-start gap-1 opacity-60 transition-opacity hover:opacity-100 focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100 [.pip-slot:hover_&]:opacity-100">
        {both ? (
          <div className="flex rounded-pill border border-white/12 bg-black/60 p-0.5 text-[11px] backdrop-blur-sm">
            {(['remote', 'self'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setPreferred(mode)}
                aria-pressed={active === mode}
                title={mode === 'remote' ? '看对方' : '看我自己的画面'}
                className={cn(
                  'rounded-pill px-2 py-0.5 transition-colors',
                  active === mode ? 'bg-white/20 text-ink' : 'text-ink/55 hover:text-ink',
                )}
              >
                {mode === 'remote' ? '对方' : '我'}
              </button>
            ))}
          </div>
        ) : (
          <span className="rounded-pill bg-black/55 px-2 py-0.5 text-[11px] text-ink/70 backdrop-blur-sm">
            {active === 'remote' ? '对方' : '我'}
          </span>
        )}

        <span className="flex-1" />

        {onPopOut && active === 'remote' ? (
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
          title="隐藏小窗（不会关掉对方的摄像头）"
          aria-label="隐藏摄像头小窗"
          onClick={() => onHiddenChange(true)}
          className="grid size-6 place-items-center rounded-xs bg-black/60 text-ink/85 backdrop-blur-sm hover:bg-black/80"
        >
          <X className="size-3.5" />
        </button>
      </div>
    </div>
  );
}