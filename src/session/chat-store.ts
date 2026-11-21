import * as React from 'react';

export interface ChatMessage {
  text: string;
  mine: boolean;
  at: number;
}

const MAX_LENGTH = 300;
const MAX_HISTORY = 200;
const STORAGE_PREFIX = 'looklook.chat.';

/**
 * 聊天记录 + 持久化。跟 UI 无关：
 * 信令收到消息就 receive()，组件用 useChat() 订阅。
 */
export class ChatStore {
  private readonly roomId: string;
  private messages: ChatMessage[] = [];
  private listeners = new Set<() => void>();

  constructor(roomId: string) {
    this.roomId = roomId;
    this.load();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): ChatMessage[] => this.messages;

  /** 对端可能是被改过的客户端，字段一律不信任 */
  receive(text: unknown, at: unknown): ChatMessage | null {
    const safeText = String(text ?? '').slice(0, MAX_LENGTH);
    if (!safeText) return null;
    const safeAt = typeof at === 'number' && Number.isFinite(at) ? at : Date.now();
    const message = this.push({ text: safeText, mine: false, at: safeAt });
    return message;
  }

  add(text: string): ChatMessage | null {
    const safeText = text.trim().slice(0, MAX_LENGTH);
    if (!safeText) return null;
    return this.push({ text: safeText, mine: true, at: Date.now() });
  }

  private push(message: ChatMessage): ChatMessage {
    this.messages = [...this.messages, message];
    if (this.messages.length > MAX_HISTORY) {
      this.messages = this.messages.slice(this.messages.length - MAX_HISTORY);
    }
    this.persist();
    for (const listener of this.listeners) listener();
    return message;
  }

  private load(): void {
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + this.roomId);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      this.messages = parsed.filter(
        (m): m is ChatMessage =>
          typeof m === 'object' && m !== null && typeof (m as ChatMessage).text === 'string',
      );
    } catch {
      /* 存的东西坏了就当没有 */
    }
  }

  private persist(): void {
    try {
      localStorage.setItem(STORAGE_PREFIX + this.roomId, JSON.stringify(this.messages));
    } catch {
      /* 隐私模式下写不进去，忽略 */
    }
  }
}

export function useChat(store: ChatStore | null): ChatMessage[] {
  const subscribe = React.useCallback(
    (listener: () => void) => (store ? store.subscribe(listener) : () => {}),
    [store],
  );
  const snapshot = React.useCallback(() => (store ? store.getSnapshot() : EMPTY), [store]);
  return React.useSyncExternalStore(subscribe, snapshot, snapshot);
}

const EMPTY: ChatMessage[] = [];