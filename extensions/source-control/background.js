/**
 * looklook 源控制扩展的后台。
 *
 * 职责只有三件事：
 *   1. 保存「一个房主页标签页 + 一个源标签页」的配对；
 *   2. 用 scripting.executeScript 在**选中的那个源标签页**里找到最大的可见
 *      <video>，执行 pause() / play()，把真实结果读回来；
 *   3. 把权威状态推给房主页里的桥接脚本（再由它转给页面）。
 *
 * 刻意不做的事：不注册全站 content_scripts、不注入网页脚本到任意站点、
 * 不接受任意 JS / 选择器 / URL、不读取媒体数据。所有指令都来自
 * 精确配对的那个 /host 标签页，且只允许 pause / play / toggle。
 */

import {
  BRIDGE_PORT_NAME,
  HOST_PATH,
  createCommandLimiter,
  isAuthorizedBridgeSender,
  isPopupMessage,
  isValidPairing,
  normalizePlaybackState,
  parseBridgeMessage,
  parseHostUrl,
  parseHttpUrl,
  popupKind,
  tabLabel,
} from './lib/protocol.js';

const PAIRING_KEY = 'pairing';
const STATE_KEY = 'lastState';
/**
 * 「上次配的是哪两个站点」——放在 local 里（session 一重启浏览器就没了），
 * 这样第二天打开同样两个页面就能自动接上，不用每次重新配对。
 * 只记 origin，不记 tabId（tabId 每次开新标签页都会变）。
 */
const REMEMBER_KEY = 'remembered';
/** 两次主动读状态之间至少隔这么久，桥接脚本每 2 秒问一次也不会打爆源标签页 */
const MIN_POLL_INTERVAL_MS = 1500;

/** @type {{hostTabId:number,hostOrigin:string,sourceTabId:number|null,sourceOrigin:string|null,pairedAt:number}|null} */
let pairing = null;
/** @type {{hostOrigin:string,sourceOrigin:string,hostUrl?:string,sourceUrl?:string,at:number}|null} */
let remembered = null;
/** 自动恢复配对正在进行，避免 onUpdated 连续触发时打架 */
let restoring = false;
/** @type {{available:boolean,paused:boolean|null,reason:string,message?:string,at:number}} */
let state = { available: false, paused: null, reason: 'unavailable', message: '扩展还没有绑定标签页', at: Date.now() };
let ports = new Set();
let limiter = createCommandLimiter({ minIntervalMs: 500, windowMs: 10_000, maxInWindow: 12 });
let loaded = false;
let loading = null;
let lastPollAt = 0;
/** executeScript 串行执行，避免连点造成两次 pause/play 交错 */
let actionQueue = Promise.resolve();

// ---------------------------------------------------------------- 状态持久化

async function ensureLoaded() {
  if (loaded) return;
  if (!loading) {
    loading = (async () => {
      try {
        const stored = await chrome.storage.session.get([PAIRING_KEY, STATE_KEY]);
        pairing = isValidPairing(stored?.[PAIRING_KEY]) ? stored[PAIRING_KEY] : null;
        state = normalizePlaybackState(stored?.[STATE_KEY]) ?? state;
      } catch {
        pairing = null;
      }
      try {
        const local = await chrome.storage.local.get(REMEMBER_KEY);
        const saved = local?.[REMEMBER_KEY];
        remembered =
          saved && typeof saved.hostOrigin === 'string' && typeof saved.sourceOrigin === 'string'
            ? saved
            : null;
      } catch {
        remembered = null;
      }
      loaded = true;
    })();
  }
  await loading;
}

async function persistPairing() {
  try {
    if (pairing) await chrome.storage.session.set({ [PAIRING_KEY]: pairing });
    else await chrome.storage.session.remove(PAIRING_KEY);
  } catch {
    /* 会话存储不可用时仍能工作，只是 service worker 重启后要重新配对 */
  }
}

async function persistState() {
  try {
    await chrome.storage.session.set({ [STATE_KEY]: state });
  } catch {
    /* 同上 */
  }
}

/** 记下「上次配的是哪两个站点」（只记 origin，tabId 每次开新标签页都会变） */
async function persistRemembered() {
  if (!pairing || pairing.sourceOrigin === null) return;
  remembered = {
    hostOrigin: pairing.hostOrigin,
    sourceOrigin: pairing.sourceOrigin,
    at: Date.now(),
  };
  try {
    await chrome.storage.local.set({ [REMEMBER_KEY]: remembered });
  } catch {
    /* 记不住不影响当下使用 */
  }
}

/** 用户主动解除配对：把「记住」也一起清掉，下次不要再自动接上 */
async function forgetRemembered() {
  remembered = null;
  try {
    await chrome.storage.local.remove(REMEMBER_KEY);
  } catch {
    /* 清不掉也不影响当下 */
  }
}

/** 网页地址去掉查询和哈希，剩下的用来认「是不是同一个页面」 */
function pageKey(url) {
  try {
    const parsed = new URL(url);
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

/**
 * 自动恢复配对。
 *
 * Chrome 的 service worker 重启、浏览器关掉再开，`storage.session` 里的配对都会没
 * ——以前每次都要重新去扩展弹窗里选两个标签页。现在把「哪两个站点」记在
 * `storage.local`，只要同时开着一个 /host 页和上次那个源站点，
 * 就按原来的规则自动重建配对（仍然会检查站点访问权限，没有权限就老老实实等用户配对）。
 */
async function tryRestore() {
  await ensureLoaded();
  if (restoring || pairing || !remembered) return;
  restoring = true;
  try {
    const tabs = await chrome.tabs.query({});
    const hostTab = tabs.find((tab) => {
      if (typeof tab.id !== 'number' || !tab.url) return false;
      const parsed = parseHostUrl(tab.url);
      return parsed.ok && parsed.origin === remembered.hostOrigin;
    });
    const sourceTab = tabs.find((tab) => {
      if (typeof tab.id !== 'number' || !tab.url) return false;
      if (tab.id === hostTab?.id) return false;
      const parsed = parseHttpUrl(tab.url);
      return parsed.ok && parsed.origin === remembered.sourceOrigin;
    });
    if (!hostTab || !sourceTab) return;

    const granted = await chrome.permissions.contains({
      origins: [`${remembered.hostOrigin}/*`, `${remembered.sourceOrigin}/*`],
    }).catch(() => false);
    if (!granted) return;

    const result = await pairTabs(hostTab.id, sourceTab.id);
    if (result.ok) {
      setState(
        { available: false, paused: null, reason: 'pending', message: '已按上次的配置自动接上', at: Date.now() },
        { force: true },
      );
      // 通知所有房主页：刷新一下就能拿到新状态（不用用户刷新整页）
      void pushToHostPages();
    }
  } catch {
    /* 自动恢复失败就算了，用户还可以手动配对 */
  } finally {
    restoring = false;
  }
}

/** 让已经打开的 /host 页面重新握一次手（桥接脚本收到 hello 会立刻推状态） */
async function pushToHostPages() {
  if (!pairing) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: pairing.hostTabId },
      func: () => window.dispatchEvent(new Event('looklook-bridge-resync')),
    });
  } catch {
    /* 页面可能还没加载好，等它自己 hello 就行 */
  }
}

// ---------------------------------------------------------------- 页面内注入的纯函数

/**
 * 这段函数会被序列化后注入源标签页，**不能引用外面的任何变量**。
 * 只读：找画面面积最大的可见 <video>，报告它的真实暂停状态。
 */
function sourceProbeInPage() {
  try {
    const videos = Array.from(document.querySelectorAll('video'));
    let best = null;
    let bestArea = 0;
    for (const video of videos) {
      const rect = video.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 45) continue;
      const style = window.getComputedStyle(video);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      if (style.opacity !== '' && Number(style.opacity) === 0) continue;
      const area = rect.width * rect.height;
      if (area > bestArea) {
        best = video;
        bestArea = area;
      }
    }
    return {
      frame: true,
      found: !!best,
      paused: best ? best.paused : null,
      currentTime: best ? best.currentTime : 0,
      width: best ? best.videoWidth : 0,
      height: best ? best.videoHeight : 0,
      area: bestArea,
      videoCount: videos.length,
      iframeCount: document.querySelectorAll('iframe').length,
    };
  } catch (error) {
    return {
      frame: true,
      found: false,
      error: 'probe-failed',
      message: String((error && error.message) || error),
    };
  }
}

/**
 * 也必须是自包含函数。只调用 DOM 的 pause()/play()，处理 play() 被拒绝的情况，
 * 返回执行后的**真实** paused 值 —— 页面不会在收到它之前改按钮。
 */
async function sourceCommandInPage(action) {
  const pick = () => {
    const videos = Array.from(document.querySelectorAll('video'));
    let best = null;
    let bestArea = 0;
    for (const video of videos) {
      const rect = video.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 45) continue;
      const style = window.getComputedStyle(video);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      if (style.opacity !== '' && Number(style.opacity) === 0) continue;
      const area = rect.width * rect.height;
      if (area > bestArea) {
        best = video;
        bestArea = area;
      }
    }
    return { best, bestArea, count: videos.length };
  };

  const { best, bestArea, count } = pick();
  const iframeCount = document.querySelectorAll('iframe').length;
  if (!best) {
    return { frame: true, found: false, paused: null, area: 0, videoCount: count, iframeCount };
  }

  let error;
  let message;
  try {
    if (action === 'pause') best.pause();
    else if (action === 'play') await best.play();
    else if (action === 'toggle') {
      if (best.paused) await best.play();
      else best.pause();
    }
  } catch (err) {
    // 自动播放策略 / DRM / 页面脚本都可能拒绝 play()，如实报错，不假装成功
    error = 'play-rejected';
    message = String((err && err.name) || (err && err.message) || err);
  }

  return {
    frame: true,
    found: true,
    paused: best.paused,
    currentTime: best.currentTime,
    width: best.videoWidth,
    height: best.videoHeight,
    area: bestArea,
    videoCount: count,
    iframeCount,
    ...(error ? { error, message } : {}),
  };
}

// ---------------------------------------------------------------- 注入与读取

function describeScriptingError(error) {
  const text = String((error && error.message) || error || '');
  if (/cannot access|permission|not allowed|missing host permission/i.test(text)) {
    return {
      reason: 'unavailable',
      message: '没有源标签页的站点访问权限，请在扩展弹窗里重新配对并允许访问',
    };
  }
  if (/no tab with id|tab was closed|tab not found/i.test(text)) {
    return { reason: 'unavailable', message: '源标签页已经关闭，请重新选择' };
  }
  if (/cannot be scripted|chrome:\/\/|extensions gallery/i.test(text)) {
    return { reason: 'unsupported', message: '这个页面不允许扩展注入脚本（浏览器内部页面或扩展商店）' };
  }
  return { reason: 'error', message: `读取源标签页失败：${text.slice(0, 120)}` };
}

/** 取注入结果里画面面积最大的那个视频；顶层 frame 有视频时优先顶层 */
function pickBestFrame(results) {
  let best = null;
  let top = null;
  let iframeCount = 0;
  let frames = 0;
  if (!Array.isArray(results)) return { best, iframeCount, frames };
  for (const item of results) {
    const result = item && item.result;
    if (!result || typeof result !== 'object') continue;
    frames += 1;
    if (Number.isFinite(result.iframeCount)) iframeCount = Math.max(iframeCount, result.iframeCount);
    if (!result.found) continue;
    if (item.frameId === 0) top = result;
    if (!best || (result.area || 0) > (best.area || 0)) best = result;
  }
  // 广告常常藏在跨域 iframe 里；主文档里有视频时不要被它抢走
  return { best: top ?? best, iframeCount, frames };
}

function stateFromResults(results) {
  const { best, iframeCount, frames } = pickBestFrame(results);
  const at = Date.now();

  if (best) {
    if (best.error) {
      const message = best.error === 'play-rejected'
        ? `源站拒绝了播放（${best.message || '可能被自动播放策略拦截'}），请先在源标签页里点一下播放`
        : `读取源视频失败：${best.message || best.error}`;
      return {
        available: true,
        paused: best.paused === true,
        reason: 'error',
        message,
        at,
      };
    }
    return {
      available: true,
      paused: best.paused === true,
      reason: 'ok',
      ...(best.videoCount > 1
        ? { message: `源标签页有 ${best.videoCount} 个视频，正在控制画面最大的那个` }
        : {}),
      at,
    };
  }

  if (frames === 0) {
    return {
      available: false,
      paused: null,
      reason: 'unavailable',
      message: '没有拿到源标签页的访问权限，请在扩展弹窗里重新配对',
      at,
    };
  }
  if (iframeCount > 0) {
    return {
      available: false,
      paused: null,
      reason: 'unsupported',
      message: '没有找到可直接控制的视频，它可能在跨域 iframe 里；需要给嵌入站点单独授权后再配对',
      at,
    };
  }
  return {
    available: false,
    paused: null,
    reason: 'unsupported',
    message: '源标签页里没有找到可见的 <video>（可能还没开始播放，或播放器不是 HTML5 视频）',
    at,
  };
}

async function readSourceState() {
  await ensureLoaded();
  if (!pairing) {
    return {
      available: false,
      paused: null,
      reason: 'unavailable',
      message: '扩展还没有配对房主页和源标签页',
      at: Date.now(),
    };
  }
  if (pairing.sourceTabId === null) {
    return {
      available: false,
      paused: null,
      reason: 'unavailable',
      message: '源标签页已关闭，请重新选择源标签页',
      at: Date.now(),
    };
  }
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: pairing.sourceTabId, allFrames: true },
      func: sourceProbeInPage,
    });
    return stateFromResults(results);
  } catch (error) {
    const described = describeScriptingError(error);
    return { available: false, paused: null, ...described, at: Date.now() };
  }
}

async function injectBridge() {
  if (!pairing) return;
  await chrome.scripting.executeScript({
    target: { tabId: pairing.hostTabId },
    files: ['content/bridge.js'],
  });
}

// ---------------------------------------------------------------- 状态推送

function sameState(a, b) {
  return a.available === b.available
    && a.paused === b.paused
    && a.reason === b.reason
    && (a.message ?? '') === (b.message ?? '');
}

function pushState(port) {
  try {
    port.postMessage({ type: 'state', state });
  } catch {
    ports.delete(port);
  }
}

function pushStateToAll() {
  for (const port of [...ports]) pushState(port);
}

function setState(next, { force = false } = {}) {
  const normalized = normalizePlaybackState(next);
  if (!normalized) return;
  if (!force && sameState(state, normalized)) return;
  state = normalized;
  void persistState();
  pushStateToAll();
}

// ---------------------------------------------------------------- 指令

function runQueued(task) {
  const run = actionQueue.then(task, task);
  actionQueue = run.catch(() => {});
  return run;
}

function runSourceAction(action) {
  return runQueued(async () => {
    await ensureLoaded();
    if (!pairing || pairing.sourceTabId === null) {
      const next = {
        available: false,
        paused: null,
        reason: 'unavailable',
        message: '扩展还没有配对可用的源标签页',
        at: Date.now(),
      };
      setState(next, { force: true });
      return { ok: false, error: 'unavailable', state };
    }
    if (!limiter.take()) {
      return { ok: false, error: 'rate-limited', state };
    }

    let results;
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId: pairing.sourceTabId, allFrames: true },
        func: sourceCommandInPage,
        args: [action],
      });
    } catch (error) {
      const described = describeScriptingError(error);
      setState({ available: false, paused: null, ...described, at: Date.now() }, { force: true });
      return { ok: false, error: described.message, state };
    }

    const next = stateFromResults(results);
    setState(next, { force: true });
    return {
      ok: next.reason === 'ok',
      error: next.reason === 'ok' ? undefined : next.message,
      state,
    };
  });
}

async function pollAndPush(force = false) {
  await ensureLoaded();
  const now = Date.now();
  if (!force && now - lastPollAt < MIN_POLL_INTERVAL_MS) return;
  lastPollAt = now;
  // 和指令共用一条队列：否则一次轮询可能读到指令执行前的旧状态，
  // 先把「处理中」清掉再收到真正结果，按钮会闪。
  return runQueued(async () => {
    const next = normalizePlaybackState(await readSourceState());
    if (!next) return;
    const changed = !sameState(state, next);
    state = next;
    if (changed) void persistState();
    // 即使状态没变也推一条：房主页靠这个心跳判断桥接还活着（每 2 秒一次）
    pushStateToAll();
  });
}

// ---------------------------------------------------------------- 配对

async function safeTab(tabId) {
  if (!Number.isInteger(tabId)) return null;
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

function disconnectPorts() {
  for (const port of [...ports]) {
    try {
      port.disconnect();
    } catch {
      /* 已经断了 */
    }
  }
  ports = new Set();
}

let disconnectTimer = 0;

async function unpair(message = '扩展已经解除配对') {
  setState({ available: false, paused: null, reason: 'unavailable', message, at: Date.now() }, { force: true });
  pairing = null;
  limiter.reset();
  lastPollAt = 0;
  await persistPairing();
  // 让最终状态先发出去，再断开长连接
  clearTimeout(disconnectTimer);
  disconnectTimer = setTimeout(disconnectPorts, 100);
}

async function pairTabs(hostTabId, sourceTabId) {
  await ensureLoaded();
  const hostTab = await safeTab(hostTabId);
  const sourceTab = await safeTab(sourceTabId);
  if (!hostTab) return { ok: false, error: '找不到房主页标签页' };
  if (!sourceTab) return { ok: false, error: '找不到源标签页' };
  if (hostTabId === sourceTabId) return { ok: false, error: '房主页和源标签页不能是同一个' };

  const host = parseHostUrl(hostTab.url ?? '');
  if (!host.ok) return { ok: false, error: '房主页必须是 looklook 的 /host 页面' };
  const source = parseHttpUrl(sourceTab.url ?? '');
  if (!source.ok) return { ok: false, error: '源标签页必须是普通 http(s) 网页' };
  if (source.origin === host.origin) {
    return { ok: false, error: '源标签页不能是 looklook 自己，请选择正在播放视频的标签页' };
  }

  const granted = await chrome.permissions.contains({ origins: [host.pattern, source.pattern] });
  if (!granted) {
    return { ok: false, error: '还没有授权访问这两个站点，请重新点配对并在提示里允许' };
  }

  disconnectPorts();
  clearTimeout(disconnectTimer);
  pairing = {
    hostTabId,
    hostOrigin: host.origin,
    sourceTabId,
    sourceOrigin: source.origin,
    pairedAt: Date.now(),
  };
  limiter = createCommandLimiter({ minIntervalMs: 500, windowMs: 10_000, maxInWindow: 12 });
  lastPollAt = 0;
  await persistPairing();
  await persistRemembered();
  setState({ available: false, paused: null, reason: 'pending', message: '正在读取源标签页…', at: Date.now() }, { force: true });

  try {
    await injectBridge();
  } catch (error) {
    pairing = null;
    await persistPairing();
    const described = describeScriptingError(error);
    return { ok: false, error: `无法连接房主页：${described.message}` };
  }

  const next = await readSourceState();
  setState(next);
  return { ok: true };
}

async function buildStatus() {
  await ensureLoaded();
  const hostTab = pairing ? await safeTab(pairing.hostTabId) : null;
  const sourceTab = pairing && pairing.sourceTabId !== null ? await safeTab(pairing.sourceTabId) : null;
  return {
    ok: true,
    pairing: pairing && {
      ...pairing,
      hostLabel: hostTab ? tabLabel(hostTab.url ?? '') : '房主页已关闭',
      hostTitle: hostTab?.title ?? '',
      sourceLabel: sourceTab ? tabLabel(sourceTab.url ?? '') : (pairing.sourceTabId === null ? '源标签页已关闭' : ''),
      sourceTitle: sourceTab?.title ?? '',
    },
    bridgeConnected: ports.size > 0,
    state,
    // 弹窗在未配对时用它告诉用户「开好页面就会自动接上」
    remembered: remembered
      ? { hostOrigin: remembered.hostOrigin, sourceOrigin: remembered.sourceOrigin, at: remembered.at }
      : null,
  };
}

// ---------------------------------------------------------------- 桥接长连接

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== BRIDGE_PORT_NAME) return;

  const accepted = (async () => {
    await ensureLoaded();
    if (!pairing || !isAuthorizedBridgeSender(port.sender, pairing)) return false;
    return true;
  })();

  void accepted.then((ok) => {
    if (!ok) {
      try {
        port.disconnect();
      } catch {
        /* 已经断了 */
      }
      return;
    }
    ports.add(port);
    port.onDisconnect.addListener(() => ports.delete(port));
    // 浏览器重启 / 第二天再打开：能按上次的配置自动接上就别让用户再配一次
    void tryRestore();
    port.onMessage.addListener((raw) => {
      const message = parseBridgeMessage(raw);
      if (!message) return;
      void (async () => {
        // 每条消息都重新校验一遍发送者：配对可能在连接期间被替换
        await ensureLoaded();
        if (!pairing || !isAuthorizedBridgeSender(port.sender, pairing)) return;
        if (message.type === 'hello') {
          pushState(port);
          await pollAndPush(true);
          return;
        }
        if (message.type === 'poll') {
          await pollAndPush(false);
          return;
        }
        const result = await runSourceAction(message.action);
        try {
          port.postMessage({
            type: 'result',
            requestId: message.requestId,
            ok: result.ok,
            error: result.error ?? null,
            state,
          });
        } catch {
          ports.delete(port);
        }
      })();
    });
    pushState(port);
    void pollAndPush(true);
  });
});

// ---------------------------------------------------------------- 弹窗消息

chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
  if (!isPopupMessage(raw)) return false;
  // 只接受扩展自己的页面（弹窗），内容脚本和网页没有这个 kind 前缀
  if (sender?.id !== chrome.runtime.id) return false;

  const kind = popupKind(raw);
  void (async () => {
    if (kind === 'status') {
      await pollAndPush(true);
      sendResponse(await buildStatus());
      return;
    }
    if (kind === 'refresh') {
      await pollAndPush(true);
      sendResponse(await buildStatus());
      return;
    }
    if (kind === 'pair') {
      const hostTabId = Number(raw.hostTabId);
      const sourceTabId = Number(raw.sourceTabId);
      const result = await pairTabs(hostTabId, sourceTabId);
      if (!result.ok) {
        sendResponse(result);
        return;
      }
      // 桥接脚本连上来还要一瞬间，给状态一点时间再回给弹窗
      setTimeout(() => {
        void buildStatus().then((status) => sendResponse(status));
      }, 300);
      return;
    }
    if (kind === 'unpair') {
      await unpair();
      await forgetRemembered();
      sendResponse(await buildStatus());
      return;
    }
    sendResponse({ ok: false, error: 'unknown-command' });
  })();

  return true;
});

// ---------------------------------------------------------------- 标签页 / 权限清理

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    await ensureLoaded();
    if (!pairing) return;
    if (tabId === pairing.hostTabId) {
      await unpair('房主页已关闭，扩展已解除配对');
      // 记住的站点还在：用户重新打开 /host 就自动接上
      return;
    }
    if (tabId === pairing.sourceTabId) {
      pairing = { ...pairing, sourceTabId: null, sourceOrigin: null };
      await persistPairing();
      setState(
        {
          available: false,
          paused: null,
          reason: 'unavailable',
          message: '源标签页已关闭，请在扩展弹窗里重新选择',
          at: Date.now(),
        },
        { force: true },
      );
    }
  })();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  void (async () => {
    await ensureLoaded();
    if (!pairing) return;

    if (tabId === pairing.hostTabId) {
      const url = changeInfo.url ?? tab.url;
      if (url) {
        const parsed = parseHostUrl(url);
        if (!parsed.ok || parsed.origin !== pairing.hostOrigin) {
          await unpair('房主页已经离开 ' + HOST_PATH + '，扩展已解除配对');
          return;
        }
      }
      if (changeInfo.status === 'complete') {
        try {
          await injectBridge();
        } catch (error) {
          const described = describeScriptingError(error);
          setState(
            { available: false, paused: null, reason: 'unavailable', message: described.message, at: Date.now() },
            { force: true },
          );
        }
      }
      return;
    }

    if (tabId === pairing.sourceTabId && changeInfo.url) {
      const parsed = parseHttpUrl(changeInfo.url);
      if (!parsed.ok) {
        setState(
          { available: false, paused: null, reason: 'unsupported', message: '源标签页已经跳转到不支持的页面', at: Date.now() },
          { force: true },
        );
        return;
      }
      pairing = { ...pairing, sourceOrigin: parsed.origin };
      await persistPairing();
    }
    if (tabId === pairing.sourceTabId && changeInfo.status === 'complete') {
      await pollAndPush(true);
    }
  })();
});

chrome.permissions.onRemoved.addListener((removed) => {
  void (async () => {
    await ensureLoaded();
    if (!pairing) return;
    const origins = Array.isArray(removed?.origins) ? removed.origins : [];
    const affected = origins.some((origin) => origin === `${pairing.hostOrigin}/*`
      || (pairing.sourceOrigin !== null && origin === `${pairing.sourceOrigin}/*`));
    if (!affected) return;
    setState(
      {
        available: false,
        paused: null,
        reason: 'unavailable',
        message: '站点访问权限被撤销，请重新配对并允许访问',
        at: Date.now(),
      },
      { force: true },
    );
  })();
});

// ---------------------------------------------------------------- 自动恢复

// 浏览器刚启动：等到有标签页了再试
chrome.runtime.onStartup.addListener(() => {
  void tryRestore();
});
// 标签页打开/切回来时也试一次（不需要额外的站点权限：只在已授权时才动手）
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'complete') return;
  void tryRestore();
});
// service worker 被回收后重新拉起来时也会走一遍
void ensureLoaded().then(() => tryRestore());
