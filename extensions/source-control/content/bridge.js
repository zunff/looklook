/**
 * 只注入到「用户明确选中的 looklook 房主页」这一个标签页。
 *
 * 它是一条窄桥：
 *   页面 /host  ──postMessage（同源、固定 channel、动作白名单）──▶ 本脚本
 *   本脚本 ──runtime port──▶ 后台 ──scripting.executeScript──▶ 源标签页里的 <video>
 *   后台的权威状态 ──本脚本──▶ 页面
 *
 * 网页本身拿不到任何 chrome.* API，也传不了任意代码 / 选择器 / URL。
 * 这个文件刻意不 import：MV3 的 content script 不能直接当 ES module 用。
 */
(() => {
  const CHANNEL = 'looklook-source-control';
  const PORT_NAME = 'looklook-source-bridge';
  const HOST_PATH = '/host';
  const ACTIONS = ['pause', 'play', 'toggle'];
  const REASONS = ['ok', 'unavailable', 'unsupported', 'error', 'pending', 'rate-limited'];
  const RECONNECT_MIN_MS = 1000;
  const RECONNECT_MAX_MS = 10_000;

  // 重复注入（配对后用户又点了一次配对）时不要叠加监听器
  if (window.__looklookSourceBridge) return;
  window.__looklookSourceBridge = true;

  let port = null;
  let lastState = null;
  let retryTimer = 0;
  let failures = 0;

  function isHostPage() {
    return location.pathname === HOST_PATH;
  }

  function normalizeState(value) {
    if (!value || typeof value !== 'object') return null;
    if (typeof value.available !== 'boolean') return null;
    if (value.paused !== null && typeof value.paused !== 'boolean') return null;
    if (!REASONS.includes(value.reason)) return null;
    if (typeof value.at !== 'number' || !Number.isFinite(value.at)) return null;
    return {
      available: value.available,
      paused: value.available ? value.paused : null,
      reason: value.reason,
      ...(typeof value.message === 'string' ? { message: value.message.slice(0, 200) } : {}),
      at: value.at,
    };
  }

  function toPage(payload) {
    // 固定 targetOrigin：同源页面才收得到
    window.postMessage(
      { channel: CHANNEL, direction: 'extension', ...payload },
      location.origin,
    );
  }

  function publishState(state) {
    const normalized = normalizeState(state);
    if (!normalized) return;
    lastState = normalized;
    toPage({ type: 'state', state: normalized });
  }

  function scheduleReconnect() {
    if (retryTimer) return;
    const delay = Math.min(RECONNECT_MIN_MS * 2 ** Math.min(failures, 3), RECONNECT_MAX_MS);
    retryTimer = window.setTimeout(() => {
      retryTimer = 0;
      connect();
    }, delay);
  }

  function connect() {
    if (port) return;
    // 手动触发（页面发指令）时不要被退避定时器挡住
    if (retryTimer) {
      window.clearTimeout(retryTimer);
      retryTimer = 0;
    }
    try {
      port = chrome.runtime.connect({ name: PORT_NAME });
    } catch {
      port = null;
      failures += 1;
      scheduleReconnect();
      return;
    }

    port.onMessage.addListener((raw) => {
      // 收到任何后台消息就说明这条连接是活的，重置退避
      failures = 0;
      if (!raw || typeof raw !== 'object') return;
      if (raw.type === 'state') {
        publishState(raw.state);
        return;
      }
      if (raw.type === 'result') {
        const state = normalizeState(raw.state);
        if (state) publishState(state);
        toPage({
          type: 'result',
          requestId: typeof raw.requestId === 'string' ? raw.requestId : '',
          ok: raw.ok === true,
          ...(typeof raw.error === 'string' ? { error: raw.error.slice(0, 200) } : {}),
        });
      }
    });

    port.onDisconnect.addListener(() => {
      port = null;
      failures += 1;
      // 不要在这里推「不可用」：service worker 闲置被回收、页面在后台被节流
      // 都会触发 disconnect，但扩展其实还在。页面自己的看门狗会处理真正失联。
      scheduleReconnect();
    });

    post({ type: 'hello' });
  }

  function post(message) {
    if (!port) connect();
    if (!port) return false;
    try {
      port.postMessage(message);
      return true;
    } catch {
      port = null;
      failures += 1;
      scheduleReconnect();
      return false;
    }
  }

  window.addEventListener('message', (event) => {
    // 页面自己的消息也必须同源、同窗口；iframe 不能借道转发指令
    if (event.source !== window) return;
    if (event.origin !== location.origin) return;

    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.channel !== CHANNEL || data.direction !== 'page') return;

    if (data.type === 'hello') {
      if (lastState) publishState(lastState);
      post({ type: 'hello' });
      return;
    }

    if (data.type === 'command') {
      // 动作白名单：页面永远传不进任意代码
      if (!ACTIONS.includes(data.action)) return;
      if (!isHostPage()) return;
      const requestId = typeof data.requestId === 'string' && data.requestId.length <= 64
        ? data.requestId
        : '';
      post({ type: 'command', action: data.action, requestId });
    }
  });

  // 页面加载时后台可能还没注入本脚本，页面那边会重试 hello；
  // 这里连上后也主动 hello，双保险。
  connect();

  // 配对期间每 2 秒读一次源视频的真实状态（暂停可能是源站自己/用户手动改的）。
  // 只在桥接连接期间发；后台也会限制最小读取间隔。
  window.setInterval(() => {
    if (port) post({ type: 'poll' });
  }, 2000);
})();