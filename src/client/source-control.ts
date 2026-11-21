/**
 * 房主页 ↔ 源控制扩展桥接脚本的页面侧客户端。
 *
 * 只有 `/host` 页面会加载这个模块；扩展的 content script 也只会注入到
 * 用户明确配对的那一个 /host 标签页。两者之间只走同源 window.postMessage，
 * 网页永远拿不到 chrome.* API，也不能传任意代码。
 */

import type { PlaybackAction, PlaybackStateFields } from '../shared/protocol.js';

export interface SourceControlState extends PlaybackStateFields {
  /** 最近 6 秒内收到过扩展状态（心跳每 2 秒一次） */
  connected: boolean;
}

export interface SourceControlResult {
  requestId: string;
  ok: boolean;
  error?: string;
}

export interface SourceControlClientOptions {
  onState?: (state: SourceControlState) => void;
  onResult?: (result: SourceControlResult) => void;
}

const CHANNEL = 'looklook-source-control';
/** 桥接脚本每 2 秒推一次状态；超过这个时间没消息就认为扩展不在了 */
const STALE_MS = 6500;
const INITIAL_GRACE_MS = 4000;

const REASONS: ReadonlySet<string> = new Set([
  'ok',
  'unavailable',
  'unsupported',
  'error',
  'pending',
  'rate-limited',
]);

function normalizeState(value: unknown): PlaybackStateFields | null {
  if (typeof value !== 'object' || value === null) return null;
  const state = value as Record<string, unknown>;
  if (typeof state.available !== 'boolean') return null;
  if (state.paused !== null && typeof state.paused !== 'boolean') return null;
  if (typeof state.reason !== 'string' || !REASONS.has(state.reason)) return null;
  if (typeof state.at !== 'number' || !Number.isFinite(state.at)) return null;
  const message = typeof state.message === 'string' ? state.message.slice(0, 200) : undefined;
  return {
    available: state.available,
    paused: state.available ? (state.paused as boolean | null) : null,
    reason: state.reason as PlaybackStateFields['reason'],
    ...(message ? { message } : {}),
    at: state.at,
  };
}

function sameVisibleState(a: SourceControlState, b: SourceControlState): boolean {
  return a.available === b.available
    && a.paused === b.paused
    && a.reason === b.reason
    && (a.message ?? '') === (b.message ?? '')
    && a.connected === b.connected;
}

export class SourceControlClient {
  private state: SourceControlState = {
    available: false,
    paused: null,
    reason: 'unavailable',
    message: '正在检测源控制扩展…',
    at: Date.now(),
    connected: false,
  };

  private lastMessageAt = 0;
  private readonly createdAt = Date.now();
  private helloRetry: number | undefined;
  private watchdog: number | undefined;
  private announcedMissing = false;
  private requestSeq = 0;

  constructor(private readonly opts: SourceControlClientOptions = {}) {
    window.addEventListener('message', this.onMessage);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.sayHello();
    // 页面可能先于 content script 加载完，前几秒多问几次 hello
    this.helloRetry = window.setInterval(() => {
      if (!this.lastMessageAt) this.sayHello();
    }, 1500);
    window.setTimeout(() => window.clearInterval(this.helloRetry), 30_000);
    this.watchdog = window.setInterval(() => this.checkAlive(), 3000);
  }

  get current(): SourceControlState {
    return this.state;
  }

  /**
   * 发一条暂停/继续请求。
   * 返回 false 表示页面里根本没有桥接脚本（没装扩展 / 没配对）——
   * 调用方必须如实告诉用户，并且**不能**改用暂停本地 MediaStream 来假装成功。
   */
  request(action: PlaybackAction): { sent: boolean; requestId: string } {
    const requestId = `sc-${Date.now().toString(36)}-${(this.requestSeq += 1)}`;
    // postMessage 本身不会失败，真正能说明「桥接还在」的是最近的心跳
    const sent = this.state.connected;
    if (sent) this.post({ type: 'command', action, requestId });
    return { sent, requestId };
  }

  dispose(): void {
    window.removeEventListener('message', this.onMessage);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    window.clearInterval(this.helloRetry);
    window.clearInterval(this.watchdog);
  }

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState !== 'visible') return;
    // 后台标签页里的定时器会被浏览器节流，不能把「没收到心跳」当成扩展消失。
    // 回到前台时先给一个宽限期，再发 hello 让桥接立刻推状态。
    if (this.lastMessageAt) this.lastMessageAt = Date.now();
    this.sayHello();
  };

  private readonly onMessage = (event: MessageEvent): void => {
    // 只接受同窗口、同源的桥接消息
    if (event.source !== window) return;
    if (event.origin !== location.origin) return;

    const data = event.data as { channel?: unknown; direction?: unknown; type?: unknown } | null;
    if (!data || typeof data !== 'object') return;
    if (data.channel !== CHANNEL || data.direction !== 'extension') return;

    if (data.type === 'state') {
      const state = normalizeState((data as { state?: unknown }).state);
      if (!state) return;
      this.lastMessageAt = Date.now();
      this.announcedMissing = false;
      this.set({ ...state, connected: true });
      return;
    }

    if (data.type === 'result') {
      this.lastMessageAt = Date.now();
      const payload = data as { requestId?: unknown; ok?: unknown; error?: unknown };
      const result: SourceControlResult = {
        requestId: typeof payload.requestId === 'string' ? payload.requestId : '',
        ok: payload.ok === true,
        ...(typeof payload.error === 'string' ? { error: payload.error.slice(0, 200) } : {}),
      };
      this.opts.onResult?.(result);
    }
  };

  private sayHello(): void {
    this.post({ type: 'hello' });
  }

  private post(payload: Record<string, unknown>): boolean {
    try {
      window.postMessage({ channel: CHANNEL, direction: 'page', ...payload }, location.origin);
      return true;
    } catch {
      return false;
    }
  }

  private checkAlive(): void {
    // 页面在后台时浏览器会节流定时器，桥接的心跳也会变慢；此时不做「失联」判断
    if (document.visibilityState !== 'visible') return;
    const now = Date.now();

    if (this.lastMessageAt === 0) {
      if (!this.announcedMissing && now - this.createdAt > INITIAL_GRACE_MS) {
        this.announcedMissing = true;
        this.set({
          available: false,
          paused: null,
          reason: 'unavailable',
          message: '没有检测到 looklook 源控制扩展（安装并在扩展弹窗里配对后才能暂停源视频）',
          at: now,
          connected: false,
        });
      }
      return;
    }

    if (now - this.lastMessageAt > STALE_MS && this.state.connected) {
      this.set({
        available: false,
        paused: null,
        reason: 'unavailable',
        message: '源控制扩展停止更新，请确认扩展仍启用、房主页仍打开',
        at: now,
        connected: false,
      });
    }
  }

  private set(next: SourceControlState): void {
    if (sameVisibleState(this.state, next)) return;
    this.state = next;
    this.opts.onState?.(this.state);
  }
}