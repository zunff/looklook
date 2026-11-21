/**
 * 三端（服务端 / 房主端 / 观众端）共用的信令协议。
 *
 * 这个文件只放类型和少量纯常量/纯函数（没有依赖、没有副作用），
 * 所以服务端和浏览器端可以放心共用。
 *
 * 改动这里请同时想一遍另外两端：协议字段对不齐是这类应用最常见的静默故障。
 */

export type Role = 'host' | 'viewer';

/**
 * 一个房间最多容纳的观众数。
 *
 * 服务端和两端 UI 用同一个常量，避免「房主界面显示还能进一个、实际被拒」。
 * 注意这里的观众数不含房主自己。
 */
export const MAX_VIEWERS_PER_ROOM = 4;

/**
 * 服务端主动断开连接时用的 close code。
 *
 * 客户端靠这些码决定要不要自动重连 —— 全都是「别急着自动重连」的情况，
 * 尤其 4006（被房主踢了）必须停下来，否则会被踢了又连、连上又被踢。
 */
export const CloseCode = {
  /** 连接参数不对（role/room 缺失等） */
  badRole: 4000,
  /** 被同角色的新连接顶掉（房主重连、观众带 viewerId 重连） */
  replaced: 4002,
  /** 房主凭证不对 */
  badHostKey: 4003,
  /** 房间不存在或已过期 */
  roomNotFound: 4004,
  /** 固定房间需要密码解锁 */
  needUnlock: 4005,
  /** 被房主移出房间 */
  kicked: 4006,
  /** 房间观众已满 */
  roomFull: 4007,
} as const;

/**
 * 观众在房间里的身份。
 *
 * viewerId 由**服务端**生成并发给观众（房主通过 viewer-list 看到的是同一套 id），
 * 客户端不要自己编 —— 房主踢人时用的就是这个 id。
 */
export interface ViewerInfo {
  viewerId: string;
  /** 进入房间的时间戳（ms），用于列表排序和显示 */
  joinedAt: number;
}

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

/**
 * 服务端自己生成的消息。
 *
 * 一个房间现在有 1 个房主 + 最多 MAX_VIEWERS_PER_ROOM 个观众，所以每个
 * 「谁进谁出」的消息都带上了 id 和当前人数：
 * - 房主收到 hello / viewer-online / viewer-offline / viewer-list，能拼出完整名单
 * - 观众只收到 host-online / host-offline，看不到别的观众（房间里有谁跟观众无关）
 */
export type ServerMessage =
  | {
      type: 'hello';
      role: 'host';
      roomId: string;
      /** 兼容旧字段：房间里是否有观众 */
      peerOnline: boolean;
      viewerCount: number;
      maxViewers: number;
      /** 当前观众名单，房主据此渲染「踢人」列表 */
      viewers: ViewerInfo[];
    }
  | {
      type: 'hello';
      role: 'viewer';
      roomId: string;
      /** 服务端分配的观众 id，重连时带回来可以顶替自己上一次的会话 */
      viewerId: string;
      /** 兼容旧字段：房主是否在线 */
      peerOnline: boolean;
      viewerCount: number;
      maxViewers: number;
      joinedAt: number;
      /** 同房间的其他观众：观众的摄像头彼此直连，需要知道跟谁建连 */
      peers?: ViewerInfo[];
    }
  | { type: 'host-online' }
  | { type: 'host-offline' }
  | {
      type: 'viewer-online';
      viewerId: string;
      viewerCount: number;
      maxViewers: number;
      joinedAt: number;
    }
  | {
      type: 'viewer-offline';
      viewerId: string;
      viewerCount: number;
      maxViewers: number;
      /** 那个观众是什么时候进来的；旧服务端没有这个字段，所以可选 */
      joinedAt?: number;
      /** 离开的原因：自己走了 / 被房主踢了 / 被自己的新连接顶掉 */
      reason?: 'left' | 'kicked' | 'replaced';
    }
  /** 观众名单变化后的完整快照（房主端用，免去自己拼增量） */
  | { type: 'viewer-list'; viewers: ViewerInfo[]; viewerCount: number; maxViewers: number }
  /** 只发给被踢的观众自己，随后连接会被以 4006 关闭 */
  | { type: 'viewer-kicked'; viewerId: string; viewerCount: number; maxViewers: number }
  | { type: 'pong'; t?: number }
  | { type: 'error'; reason: string };

// ---------------------------------------------------------------- 端到端（服务端原样转发）

/**
 * 转发信封。两个字段都是可选的，老客户端不填也能工作。
 *
 * 一个房间有多观众之后，SDP 必须点对点：房主给 A 的 answer 如果广播出去，
 * B 的 PeerConnection 会收到一个对不上自己 offer 的 answer，直接崩掉。
 * 所以房主发信令时可以用 to 指定收信观众（不填 = 广播给所有观众，即旧行为），
 * 观众发给房主的消息由服务端盖上 from，房主才知道该回给谁。
 */
export interface RoutingFields {
  /** 收信观众 id（只有房主发的消息需要填） */
  to?: string;
  /** 发信观众 id（服务端盖上，客户端填了也会被覆盖） */
  from?: string;
}

/**
 * 源视频控制：房主浏览器里那个「正在播放的标签页」可以暂停 / 继续。
 *
 * 这不是屏幕共享本身 —— MediaStream 永远不会被暂停（那样观众只会看到黑屏或卡死），
 * 暂停的是源站标签页里的 <video>。控制能力只能由房主浏览器的
 * `extensions/source-control` 扩展提供，所以所有指令都要先经过房主端确认。
 */
export type PlaybackAction = 'pause' | 'play' | 'toggle';

/** 源视频状态为什么不可用 / 这条状态是怎么来的 */
export type PlaybackStateReason =
  | 'ok'
  | 'unavailable'
  | 'unsupported'
  | 'error'
  | 'pending'
  | 'rate-limited';

/**
 * 房主端广播给观众的源视频状态。
 *
 * `paused` 是**权威状态**：只有扩展真的读到了源标签页里的 <video> 才会是布尔值。
 * 没连扩展 / 找不到视频时必须是 null，绝不能拿本地预览的 paused 冒充。
 */
export interface PlaybackStateFields {
  /** 扩展是否已连接、已配对并且读到了可控制的源视频 */
  available: boolean;
  paused: boolean | null;
  reason: PlaybackStateReason;
  /** 给用户看的简短说明（服务端会限制长度） */
  message?: string;
  /** 产生这条状态的时间戳（ms） */
  at: number;
}

/** 这些消息服务端只做转发，不解析内容 */
type SignalBody =
  | { type: 'offer'; channel: Channel; sdp: SessionDescription }
  | { type: 'answer'; channel: Channel; sdp: SessionDescription }
  | { type: 'ice'; channel: Channel; candidate: IceCandidate }
  | { type: 'renegotiate'; channel: Channel }
  | { type: 'bye'; channel?: Channel }
  | { type: 'voice-state'; on: boolean }
  | { type: 'camera-state'; on: boolean }
  /** name 由服务端按登录账号盖上，客户端自己填的会被覆盖 */
  | { type: 'chat'; text: string; at: number; danmaku?: boolean; name?: string }
  | { type: 'quality-request'; quality: 'auto' | '720p' | '1080p' }
  | { type: 'quality-state'; quality: 'auto' | '720p' | '1080p'; sourceWidth: number; sourceHeight: number; sentWidth?: number; sentHeight?: number; limitation?: string }
  /** 观众 / 房主界面发出的请求；只有房主端会真的执行 */
  | { type: 'playback-command'; action: PlaybackAction }
  /** 房主端广播的权威状态；观众发这个会被服务端丢掉 */
  | ({ type: 'playback-state' } & PlaybackStateFields)
  | { type: 'ping'; t?: number };

export type SignalMessage = SignalBody & RoutingFields;

/** 源控制扩展不在了，房主端和观众端都要用同一条文案，别各写各的 */
export const PLAYBACK_UNAVAILABLE_MESSAGE = '房主没有连接源控制扩展，无法暂停源视频';

export const PLAYBACK_ACTIONS: readonly PlaybackAction[] = ['pause', 'play', 'toggle'];

const PLAYBACK_REASONS: ReadonlySet<string> = new Set([
  'ok',
  'unavailable',
  'unsupported',
  'error',
  'pending',
  'rate-limited',
]);

export function isPlaybackAction(value: unknown): value is PlaybackAction {
  return typeof value === 'string' && (PLAYBACK_ACTIONS as readonly string[]).includes(value);
}

export type AnyMessage = ServerMessage | SignalMessage;

// ---------------------------------------------------------------- 客户端 → 服务端（房主指令）

/**
 * 房主专用的控制指令：服务端自己解析执行，不会转给任何人。
 *
 * 刻意不塞进 SignalMessage —— 那个类型的意思是「服务端原样转发」，
 * 混进一条需要服务端解析的消息，以后排查转发逻辑会很难受。
 * 身份由服务端校验：观众发过来会被拒（回一条 error，不会转给房主）。
 */
export type HostCommand = { type: 'kick-viewer'; viewerId: string };

/** 客户端可能发给服务端的全部消息 */
export type ClientMessage = SignalMessage | HostCommand;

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
  'quality-request',
  'quality-state',
  'playback-command',
  'playback-state',
]);

/**
 * 判断一条消息是不是端到端信令。
 *
 * kick-viewer 故意不在这个集合里：它不是信令，服务端要拦下来自己处理，
 * 客户端收到它也没有任何意义。
 */
export function isSignalMessage(value: unknown): value is SignalMessage {
  if (typeof value !== 'object' || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return typeof type === 'string' && SIGNAL_TYPES.has(type as SignalMessage['type']);
}

export function isHostCommand(value: unknown): value is HostCommand {
  if (typeof value !== 'object' || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return type === 'kick-viewer';
}

/**
 * 运行期校验源控制指令。
 *
 * `isSignalMessage` 只认 `type`，一条 `{type:'playback-command', action:'rm -rf'}`
 * 也能混过去；服务端和房主端都必须用这个函数再验一次动作白名单。
 */
export function isPlaybackCommand(
  value: unknown,
): value is Extract<SignalMessage, { type: 'playback-command' }> {
  if (typeof value !== 'object' || value === null) return false;
  const msg = value as { type?: unknown; action?: unknown };
  return msg.type === 'playback-command' && isPlaybackAction(msg.action);
}

/**
 * 运行期校验房主广播的源视频状态。
 *
 * 服务端靠它挡住伪造成房主状态的观众消息，房主/观众端收到广播时也再验一次 ——
 * 这是一个「状态决定按钮长什么样」的字段，不能相信任何未经检查的 JSON。
 */
export function isPlaybackState(
  value: unknown,
): value is Extract<SignalMessage, { type: 'playback-state' }> {
  if (typeof value !== 'object' || value === null) return false;
  const msg = value as Record<string, unknown>;
  if (msg.type !== 'playback-state') return false;
  if (typeof msg.available !== 'boolean') return false;
  if (msg.paused !== null && typeof msg.paused !== 'boolean') return false;
  if (typeof msg.reason !== 'string' || !PLAYBACK_REASONS.has(msg.reason)) return false;
  if (typeof msg.at !== 'number' || !Number.isFinite(msg.at)) return false;
  if (msg.message !== undefined && (typeof msg.message !== 'string' || msg.message.length > 200)) {
    return false;
  }
  return true;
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
