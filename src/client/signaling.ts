import type { AnyMessage, ClientMessage, Role, SignalMessage } from '../shared/protocol.js';
import { isSignalMessage } from '../shared/protocol.js';
import type { PillKind } from './ui.js';

/**
 * 服务端主动断开时用的 close code。
 *
 * 4002（被同一角色的另一个连接顶掉）尤其不能重连 —— 否则两个设备会互相抢占
 * 观众位，无限踢来踢去。4006（被房主踢了）/ 4007（房间已满）同理：
 * 自动重连只会立刻再被拒一次。
 */
const FATAL_CODES: Record<number, string> = {
  4000: '请求参数不对',
  4002: '已在另一个页面打开',
  4003: '房间凭证失效',
  4004: '房间不存在或已过期',
  4005: '需要房间密码',
  4006: '你已被房主移出房间',
  4007: '房间人数已满',
};

export interface SignalingOptions {
  roomId: string;
  role: Role;
  hostKey?: string;
  /** 固定房间的解锁凭证（观众用） */
  token?: string;
  /** 服务端分配过的观众 id，重连时带上可以复用自己上一次的座位 */
  viewerId?: string;
  onMessage: (msg: AnyMessage) => void;
  onOpen?: () => void;
  onClose?: (code: number) => void;
  onStatus?: (text: string, kind: PillKind) => void;
}

export class Signaling {
  private readonly opts: SignalingOptions;
  private ws: WebSocket | null = null;
  private retry = 0;
  private closedByUs = false;
  private reconnectTimer: number | undefined;

  constructor(opts: SignalingOptions) {
    this.opts = opts;
  }

  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** hello 里拿到服务端分配的 viewerId 后同步进来，断线重连才能复用同一个座位 */
  setViewerId(viewerId: string): void {
    this.opts.viewerId = viewerId;
  }

  connect(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const params = new URLSearchParams({ room: this.opts.roomId, role: this.opts.role });
    if (this.opts.hostKey) params.set('key', this.opts.hostKey);
    if (this.opts.token) params.set('token', this.opts.token);
    if (this.opts.viewerId) params.set('viewerId', this.opts.viewerId);

    this.opts.onStatus?.('信令连接中', 'warn');

    const ws = new WebSocket(`${proto}://${location.host}/signal?${params.toString()}`);
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      this.opts.onStatus?.('信令已连接', 'ok');
      this.opts.onOpen?.();
    };

    ws.onmessage = (event: MessageEvent<string>) => {
      let msg: unknown;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (typeof msg !== 'object' || msg === null) return;
      this.opts.onMessage(msg as AnyMessage);
    };

    ws.onclose = (event: CloseEvent) => {
      this.ws = null;
      // 先无条件通知上层，再决定要不要重连 —— 顺序反了的话
      // 4003/4004 的清理逻辑就永远执行不到
      this.opts.onClose?.(event.code);

      const fatal = FATAL_CODES[event.code];
      if (fatal) {
        this.opts.onStatus?.(fatal, 'bad');
        return;
      }
      if (this.closedByUs) return;

      this.opts.onStatus?.('信令断开，重连中', 'bad');
      this.retry = Math.min(this.retry + 1, 6);
      const delay = Math.min(1000 * 2 ** this.retry, 20_000);
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = window.setTimeout(() => this.connect(), delay);
    };

    ws.onerror = () => {
      // onclose 会跟着触发，这里不重复处理
    };
  }

  send(msg: ClientMessage): void {
    if (this.isOpen) this.ws?.send(JSON.stringify(msg));
  }

  /** 供上层判断消息是不是端到端信令（而非服务端通知） */
  static isSignal(msg: AnyMessage): msg is SignalMessage {
    return isSignalMessage(msg);
  }

  close(): void {
    this.closedByUs = true;
    window.clearTimeout(this.reconnectTimer);
    this.ws?.close();
    this.ws = null;
  }
}
