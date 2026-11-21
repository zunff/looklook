/**
 * 源控制扩展内部共用的纯函数。
 *
 * 这个文件刻意不碰任何 chrome.* API：后台 service worker、弹窗和 Node 测试
 * 可以共用同一套校验逻辑，权限边界才测得到。
 */

/** looklook 房主页的路径。扩展只认这一个页面发来的指令。 */
export const HOST_PATH = '/host';

export const BRIDGE_PORT_NAME = 'looklook-source-bridge';

export const BRIDGE_CHANNEL = 'looklook-source-control';

export const PLAYBACK_ACTIONS = ['pause', 'play', 'toggle'];

export const PLAYBACK_REASONS = [
  'ok',
  'unavailable',
  'unsupported',
  'error',
  'pending',
  'rate-limited',
];

const POPUP_PREFIX = 'looklook/popup/';

export function isPlaybackAction(value) {
  return typeof value === 'string' && PLAYBACK_ACTIONS.includes(value);
}

export function isPlaybackReason(value) {
  return typeof value === 'string' && PLAYBACK_REASONS.includes(value);
}

/** 只要 http(s) 页面；chrome://、file://、扩展页面一律不碰。 */
export function parseHttpUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return { ok: false, reason: 'bad-url' };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: 'bad-url' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'not-http' };
  }
  if (url.username || url.password) return { ok: false, reason: 'credentials' };
  return { ok: true, origin: url.origin, pathname: url.pathname, pattern: `${url.origin}/*` };
}

/**
 * 房主页必须是**精确配置的 origin + /host**。
 * 同一个 origin 下的 /w/<房间码>（观众页）不能被当成房主页来配对。
 */
export function parseHostUrl(value) {
  const parsed = parseHttpUrl(value);
  if (!parsed.ok) return parsed;
  if (parsed.pathname !== HOST_PATH) return { ok: false, reason: 'not-host-page' };
  return parsed;
}

/**
 * 校验从 storage.session 读回来的配对记录。
 * 放宽到 sourceTabId/sourceOrigin 可以为 null —— 源标签页关掉后房主绑定还在，
 * 用户只需要重新选一个源标签页。
 */
export function isValidPairing(value) {
  if (!value || typeof value !== 'object') return false;
  const hostTabId = value.hostTabId;
  const hostOrigin = value.hostOrigin;
  if (!Number.isInteger(hostTabId) || hostTabId < 0) return false;
  const host = parseHostUrl(`${hostOrigin}/host`);
  if (!host.ok || host.origin !== hostOrigin) return false;
  if (value.sourceTabId === null) {
    return value.sourceOrigin === null;
  }
  if (!Number.isInteger(value.sourceTabId) || value.sourceTabId < 0) return false;
  if (value.sourceTabId === hostTabId) return false;
  const source = parseHttpUrl(value.sourceOrigin ?? '');
  return source.ok && source.origin === value.sourceOrigin;
}

/**
 * 桥接脚本的权限边界：
 * - 必须来自配对的那一个房主标签页（tab id 完全相等）
 * - 必须是顶层 frame（frameId 0），子 frame 不能冒充
 * - URL 必须是精确的 looklook origin + /host
 */
export function isAuthorizedBridgeSender(sender, pairing) {
  if (!pairing || !sender || typeof sender !== 'object') return false;
  const tab = sender.tab;
  if (!tab || !Number.isInteger(tab.id) || tab.id !== pairing.hostTabId) return false;
  if (sender.frameId !== undefined && sender.frameId !== 0) return false;
  const parsed = parseHostUrl(sender.url ?? '');
  return parsed.ok && parsed.origin === pairing.hostOrigin;
}

/** 弹窗发来的消息只接受扩展自己的页面（内容脚本 / 网页没有这个前缀） */
export function isPopupMessage(value) {
  return !!value && typeof value === 'object' && typeof value.kind === 'string'
    && value.kind.startsWith(POPUP_PREFIX);
}

export function popupKind(value) {
  return isPopupMessage(value) ? value.kind.slice(POPUP_PREFIX.length) : '';
}

/** 桥接脚本 → 后台：只有 hello / poll / command 三种 */
export function parseBridgeMessage(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.type === 'hello' || value.type === 'poll') return { type: value.type };
  if (value.type === 'command') {
    if (!isPlaybackAction(value.action)) return null;
    const requestId = typeof value.requestId === 'string' && value.requestId.length <= 64
      ? value.requestId
      : '';
    return { type: 'command', action: value.action, requestId };
  }
  return null;
}

/** 后台 → 桥接脚本的状态对象：任何一项不合法都丢掉，不做“尽量修” */
export function normalizePlaybackState(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.available !== 'boolean') return null;
  if (value.paused !== null && typeof value.paused !== 'boolean') return null;
  if (!isPlaybackReason(value.reason)) return null;
  if (typeof value.at !== 'number' || !Number.isFinite(value.at)) return null;
  const message = typeof value.message === 'string'
    ? value.message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200)
    : undefined;
  return {
    available: value.available,
    paused: value.available ? value.paused : null,
    reason: value.reason,
    ...(message ? { message } : {}),
    at: value.at,
  };
}

/**
 * 指令限流。房主端的按钮和任意观众都会被同一道闸门约束：
 * 两次指令至少间隔 minIntervalMs，窗口期内最多 maxInWindow 次。
 */
export function createCommandLimiter({ minIntervalMs = 500, windowMs = 10_000, maxInWindow = 12 } = {}) {
  let lastAt = Number.NEGATIVE_INFINITY;
  let windowStart = 0;
  let count = 0;
  return {
    take(now = Date.now()) {
      if (now - lastAt < minIntervalMs) return false;
      if (now - windowStart >= windowMs) {
        windowStart = now;
        count = 0;
      }
      if (count >= maxInWindow) return false;
      count += 1;
      lastAt = now;
      return true;
    },
    reset() {
      lastAt = Number.NEGATIVE_INFINITY;
      windowStart = 0;
      count = 0;
    },
  };
}

/** 主机名 + 路径的短标签，给弹窗列表用；足够区分同名标签页 */
export function tabLabel(value) {
  const parsed = parseHttpUrl(value);
  if (!parsed.ok) return '不支持的页面';
  return `${parsed.origin}${parsed.pathname}`;
}