/**
 * 三端（服务端 / 房主端 / 观众端）共用的信令协议。
 *
 * 这个文件故意只放类型 —— 编译后会被完全擦除，不产生任何运行时代码，
 * 所以服务端和浏览器端可以放心共用。
 *
 * 改动这里请同时想一遍另外两端：协议字段对不齐是这类应用最常见的静默故障。
 */

export type Role = 'host' | 'viewer';

/**
 * 一个通道对应一条独立的 RTCPeerConnection。
 *
 * 拆开的理由：语音和画面互不干扰。语音重协商失败不该把画面搞黑，
 * 反过来也一样；而且麦克风是双向的，画面是单向的，混在一条连接里方向管理很别扭。
 */
export type Channel = 'media' | 'voice' | 'camera';

/** 结构上兼容 RTCIceServer，避免服务端为了一个类型引入 DOM lib */
export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** 结构上兼容 RTCSessionDescriptionInit */
export interface SessionDescription {
  type: 'offer' | 'answer' | 'pranswer' | 'rollback';
  sdp?: string;
}

/** 结构上兼容 RTCIceCandidateInit（candidate 在规范里就是可选的） */
export interface IceCandidate {
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

// ---------------------------------------------------------------- 服务端 → 客户端

/** 服务端自己生成的消息 */
export type ServerMessage =
  | { type: 'hello'; role: Role; roomId: string; peerOnline: boolean }
  | { type: 'host-online' }
  | { type: 'host-offline' }
  | { type: 'viewer-online' }
  | { type: 'viewer-offline' }
  | { type: 'pong'; t?: number }
  | { type: 'error'; reason: string };

// ---------------------------------------------------------------- 端到端（服务端原样转发）

/** 这些消息服务端只做转发，不解析内容 */
export type SignalMessage =
  | { type: 'offer'; channel: Channel; sdp: SessionDescription }
  | { type: 'answer'; channel: Channel; sdp: SessionDescription }
  | { type: 'ice'; channel: Channel; candidate: IceCandidate }
  | { type: 'renegotiate'; channel: Channel }
  | { type: 'bye'; channel?: Channel }
  | { type: 'voice-state'; on: boolean }
  | { type: 'camera-state'; on: boolean }
  | { type: 'chat'; text: string; at: number; danmaku?: boolean }
  | { type: 'ping'; t?: number };

export type AnyMessage = ServerMessage | SignalMessage;

// ---------------------------------------------------------------- 窄化辅助

const SIGNAL_TYPES = new Set<SignalMessage['type']>([
  'offer',
  'answer',
  'ice',
  'renegotiate',
  'bye',
  'voice-state',
  'camera-state',
  'chat',
  'ping',
]);

export function isSignalMessage(value: unknown): value is SignalMessage {
  if (typeof value !== 'object' || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return typeof type === 'string' && SIGNAL_TYPES.has(type as SignalMessage['type']);
}

/** 房间码：去掉了容易看错的 0/1/i/l/o */
export const ROOM_ID_PATTERN = /^[a-z0-9]{6}$/;

/**
 * 从 /w/<id> 或 ?r=<id> 里取出房间码。
 *
 * 注意要允许连字符 —— 固定房间的 id 是人起的（如 `our-room`），
 * 只匹配 [a-z0-9]+ 会把 `our-room` 截成 `our`，然后报「房间不存在」。
 */
export function parseRoomId(pathname: string, search: string): string | null {
  const fromPath = /^\/w\/([a-z0-9-]{3,32})/i.exec(pathname);
  if (fromPath?.[1]) return fromPath[1].toLowerCase();
  const fromQuery = new URLSearchParams(search).get('r');
  return fromQuery ? fromQuery.toLowerCase() : null;
}
