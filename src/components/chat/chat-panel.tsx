import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import { Switch } from '@/ui/switch';
import { toast } from '@/ui/toast';
import { cn } from '@/ui/lib/utils';
import { Pin, Smile, X } from 'lucide-react';
import * as React from 'react';
import { useChat } from '@/session/chat-store';
import type { ChatMessage, ChatStore } from '@/session/chat-store';
import { EMOJIS, formatTime, isEmojiOnly } from './emojis';

const MAX_LENGTH = 300;

function MessageList({ store, emptyText }: { store: ChatStore; emptyText: string }) {
  const messages = useChat(store);
  const listRef = React.useRef<HTMLDivElement>(null);
  const stickToBottom = React.useRef(true);

  React.useEffect(() => {
    const el = listRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  return (
    <div
      ref={listRef}
      onScroll={() => {
        const el = listRef.current;
        if (!el) return;
        stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      }}
      className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-3 py-3"
    >
      {messages.length === 0 ? (
        <p className="py-6 text-center text-[13px] text-muted-2">{emptyText}</p>
      ) : (
        messages.map((message: ChatMessage, index) => (
          <div
            key={`${message.at}-${index}`}
            className={cn('flex max-w-full items-end gap-1.5', message.mine && 'flex-row-reverse')}
          >
            <div className={cn('flex max-w-[80%] flex-col gap-0.5', message.mine && 'items-end')}>
              {message.mine ? null : (
                <span className="max-w-full truncate px-1 text-[10.5px] text-muted-2">{message.name}</span>
              )}
              <div
                className={cn(
                  'whitespace-pre-wrap break-words rounded-md px-2.5 py-[7px] text-sm leading-relaxed',
                  message.mine ? 'bg-accent text-accent-ink' : 'bg-surface-3 text-ink',
                  isEmojiOnly(message.text) && 'bg-transparent px-2 py-1 text-[27px] leading-tight',
                )}
              >
                {message.text}
              </div>
            </div>
            <span className="shrink-0 pb-1 font-mono text-[10.5px] text-muted-2">
              {formatTime(message.at)}
            </span>
          </div>
        ))
      )}
    </div>
  );
}

export interface ChatPanelProps {
  store: ChatStore;
  /** 这条消息会不会同时飘成弹幕 */
  sendAsDanmaku?: boolean;
  onSendAsDanmakuChange?: (next: boolean) => void;
  danmakuShown?: boolean;
  onDanmakuShownChange?: (next: boolean) => void;
  showDanmakuSwitch?: boolean;
  /** 钉住后不会因为失焦自动收起；不传就没有这个按钮 */
  pinned?: boolean;
  onPinnedChange?: (next: boolean) => void;
  onSend: (text: string, useDanmaku: boolean) => boolean;
  onClose?: () => void;
  closeLabel?: string;
  emptyText?: string;
  title?: string;
  className?: string;
  inputRef?: React.RefObject<HTMLInputElement | null>;
}

export function ChatPanel({
  store,
  sendAsDanmaku = true,
  onSendAsDanmakuChange,
  danmakuShown = true,
  onDanmakuShownChange,
  showDanmakuSwitch = true,
  pinned = false,
  onPinnedChange,
  onSend,
  onClose,
  closeLabel = '收起聊天',
  emptyText = '还没有消息，说点什么吧',
  title = '聊天',
  className,
  inputRef,
}: ChatPanelProps) {
  const [text, setText] = React.useState('');
  const [emojiOpen, setEmojiOpen] = React.useState(false);
  const emojiWrapRef = React.useRef<HTMLDivElement>(null);
  const composing = React.useRef(false);
  const compositionEndedAt = React.useRef(-Infinity);
  const localInput = React.useRef<HTMLInputElement>(null);
  const input = inputRef ?? localInput;

  // 表情面板是画在控制条上方的普通浮层：不用 Portal，全屏时也能看见
  React.useEffect(() => {
    if (!emojiOpen) return;
    const onDown = (event: PointerEvent): void => {
      if (!emojiWrapRef.current?.contains(event.target as Node)) setEmojiOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [emojiOpen]);

  const submit = (): void => {
    if (composing.current) return;
    const value = text.trim().slice(0, MAX_LENGTH);
    if (!value) return;
    if (!onSend(value, sendAsDanmaku)) return; // 发送失败时保留输入
    setText('');
    setEmojiOpen(false);
  };

  return (
    <div className={cn('flex h-full min-h-0 flex-col', className)}>
      <div className="flex min-h-[46px] shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <span className="text-[12.5px] font-semibold tracking-wide text-muted">{title}</span>
        <span className="flex-1" />
        {showDanmakuSwitch ? (
          <label className="flex cursor-pointer select-none items-center gap-1.5 text-[12.5px] text-muted">
            <Switch
              checked={danmakuShown}
              onCheckedChange={(next) => onDanmakuShownChange?.(next)}
              aria-label="是否在画面上显示弹幕"
            />
            <span>弹幕</span>
          </label>
        ) : null}
        {onPinnedChange ? (
          <button
            type="button"
            onClick={() => onPinnedChange(!pinned)}
            aria-pressed={pinned}
            aria-label={pinned ? '取消钉住，失焦后自动收起' : '钉住聊天，失焦也不收起'}
            title={pinned ? '已钉住：点一下改回失焦自动收起' : '未钉住：失焦后自动收起'}
            className={cn(
              'grid size-7 place-items-center rounded-xs transition-colors',
              pinned
                ? 'bg-accent/15 text-accent'
                : 'text-muted-2 hover:bg-surface-3 hover:text-ink',
            )}
          >
            <Pin className={cn('size-[15px]', pinned && 'fill-current')} />
          </button>
        ) : null}
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            aria-label={closeLabel}
            title={closeLabel}
            className="grid size-7 place-items-center rounded-xs text-muted-2 transition-colors hover:bg-surface-3 hover:text-ink"
          >
            <X className="size-4" />
          </button>
        ) : null}
      </div>

      <MessageList store={store} emptyText={emptyText} />

      <form
        className="flex shrink-0 items-center gap-1.5 border-t border-border px-3 py-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div ref={emojiWrapRef} className="relative shrink-0">
          <button
            type="button"
            aria-label="选择表情"
            title="选择表情"
            aria-expanded={emojiOpen}
            onClick={() => setEmojiOpen((open) => !open)}
            className="grid size-9 place-items-center rounded-full border border-border-2 bg-surface-2 text-ink transition-colors hover:bg-surface-3"
          >
            <Smile className="size-[17px]" />
          </button>
          {emojiOpen ? (
            <div className="absolute bottom-[calc(100%+10px)] left-0 z-30 w-[268px] rounded-md border border-border-2 bg-surface-3 p-2 shadow-float">
              <div className="grid max-h-[190px] grid-cols-7 gap-0.5 overflow-y-auto">
                {EMOJIS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      const el = input.current;
                      if (!el) return;
                      const start = el.selectionStart ?? el.value.length;
                      const end = el.selectionEnd ?? start;
                      if (el.value.length - (end - start) + emoji.length > MAX_LENGTH) return;
                      setText(el.value.slice(0, start) + emoji + el.value.slice(end));
                      el.focus();
                      requestAnimationFrame(() => {
                        const caret = start + emoji.length;
                        el.setSelectionRange(caret, caret);
                      });
                    }}
                    className="grid h-8 place-items-center rounded-xs text-[19px] leading-none transition-colors hover:bg-white/10"
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        <Input
          ref={input}
          value={text}
          maxLength={MAX_LENGTH}
          placeholder="说点什么…"
          autoComplete="off"
          enterKeyHint="send"
          aria-label="输入消息"
          className="h-9 flex-1 rounded-pill px-3 text-base"
          onChange={(event) => setText(event.target.value)}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
            compositionEndedAt.current = performance.now();
          }}
          onKeyDown={(event) => {
            // Safari 有时先 compositionend 再发确认候选词的 Enter
            if (
              event.key === 'Enter' &&
              (event.nativeEvent.isComposing ||
                event.keyCode === 229 ||
                composing.current ||
                performance.now() - compositionEndedAt.current < 50)
            ) {
              event.preventDefault();
            }
          }}
        />

        {onSendAsDanmakuChange ? (
          <label
            className="hidden shrink-0 cursor-pointer select-none items-center gap-1 text-[12px] text-muted sm:flex"
            title="勾选后这条消息也会飘过画面"
          >
            <input
              type="checkbox"
              className="accent-accent"
              checked={sendAsDanmaku}
              onChange={(event) => onSendAsDanmakuChange(event.target.checked)}
            />
            发弹幕
          </label>
        ) : null}

        <Button type="submit" variant="primary" size="sm" className="h-9 rounded-pill px-3.5">
          发送
        </Button>
      </form>
    </div>
  );
}

/** 发送失败时给用户的统一提示（比如对方不在线） */
export function warnOffline(): void {
  toast('对方不在线，消息没发出去，输入已保留');
}