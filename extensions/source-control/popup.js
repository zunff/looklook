import { HOST_PATH, tabLabel } from './lib/protocol.js';

const els = {
  hostSelect: document.getElementById('host-select'),
  sourceSelect: document.getElementById('source-select'),
  pickHint: document.getElementById('pick-hint'),
  pair: document.getElementById('pair'),
  refresh: document.getElementById('refresh'),
  unpair: document.getElementById('unpair'),
  statusTitle: document.getElementById('status-title'),
  statusDetail: document.getElementById('status-detail'),
  statusDot: document.getElementById('status-dot'),
  message: document.getElementById('message'),
};

/** @type {chrome.tabs.Tab[]} */
let tabs = [];
/** @type {any} */
let status = null;
let busy = false;

function parseUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch {
    return null;
  }
}

function clean(text) {
  return String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120);
}

function option(label, value) {
  const el = document.createElement('option');
  el.value = String(value);
  el.textContent = label;
  return el;
}

function tabChoice(tab) {
  const url = parseUrl(tab.url);
  const title = clean(tab.title) || '(无标题)';
  return `${title} — ${url ? url.origin + url.pathname : tabLabel(tab.url)}`;
}

function renderSelects(usePaired = false) {
  const previousHost = els.hostSelect.value;
  const previousSource = els.sourceSelect.value;

  els.hostSelect.textContent = '';
  els.sourceSelect.textContent = '';

  const hostTabs = tabs.filter((tab) => {
    const url = parseUrl(tab.url);
    return !!url && url.pathname === HOST_PATH;
  });

  if (hostTabs.length === 0) {
    const placeholder = option('没有找到 /host 页面', '');
    placeholder.disabled = true;
    placeholder.selected = true;
    els.hostSelect.appendChild(placeholder);
    els.pickHint.textContent = '先在浏览器里打开 looklook 房主页（例如 http://localhost:8080/host），再回来配对。';
  } else {
    for (const tab of hostTabs) els.hostSelect.appendChild(option(tabChoice(tab), tab.id));
    const wanted = usePaired ? status?.pairing?.hostTabId : undefined;
    if (wanted !== undefined && hostTabs.some((tab) => tab.id === wanted)) els.hostSelect.value = String(wanted);
    else if (previousHost && hostTabs.some((tab) => String(tab.id) === previousHost)) els.hostSelect.value = previousHost;
    els.pickHint.textContent = '';
  }

  const hostUrl = parseUrl(hostTabs.find((tab) => String(tab.id) === els.hostSelect.value)?.url);
  const sourceTabs = tabs.filter((tab) => {
    const url = parseUrl(tab.url);
    if (!url) return false;
    if (String(tab.id) === els.hostSelect.value) return false;
    // looklook 自己的观众页/其他页面不做源站，避免自己控制自己
    if (hostUrl && url.origin === hostUrl.origin) return false;
    return true;
  });

  if (sourceTabs.length === 0) {
    const placeholder = option('没有可选的源标签页', '');
    placeholder.disabled = true;
    placeholder.selected = true;
    els.sourceSelect.appendChild(placeholder);
    if (hostTabs.length > 0) els.pickHint.textContent = '再打开一个正在播视频的标签页（源站），然后回来选它。';
  } else {
    for (const tab of sourceTabs) els.sourceSelect.appendChild(option(tabChoice(tab), tab.id));
    const wanted = usePaired ? status?.pairing?.sourceTabId : undefined;
    if (wanted !== undefined && wanted !== null && sourceTabs.some((tab) => tab.id === wanted)) {
      els.sourceSelect.value = String(wanted);
    } else if (previousSource && sourceTabs.some((tab) => String(tab.id) === previousSource)) {
      els.sourceSelect.value = previousSource;
    }
  }

  els.pair.disabled = busy || hostTabs.length === 0 || sourceTabs.length === 0;
  els.unpair.disabled = busy || !status?.pairing;
}

function setDot(kind) {
  els.statusDot.className = `dot${kind ? ' ' + kind : ''}`;
}

function renderStatus() {
  if (!status) {
    els.statusTitle.textContent = '正在读取状态…';
    els.statusDetail.textContent = '';
    return;
  }

  if (!status.pairing) {
    setDot('warn');
    els.statusTitle.textContent = '未配对';
    // 记过配置的话，开好这两个页面就会自动接上，不用每次重新点配对
    els.statusDetail.textContent = status.remembered
      ? `上次配的是 ${status.remembered.hostOrigin} ↔ ${status.remembered.sourceOrigin}；同时打开这两个页面会自动接上，不想自动就重新配对或清除记忆。`
      : '选择房主页和源标签页后点「配对并授权」。';
    return;
  }

  const pairing = status.pairing;
  const lines = [];
  lines.push(`房主页：${clean(pairing.hostTitle) || pairing.hostLabel || '—'}`);
  lines.push(`源标签页：${clean(pairing.sourceTitle) || pairing.sourceLabel || '—'}`);

  if (!status.bridgeConnected) {
    setDot('warn');
    els.statusTitle.textContent = '已配对 · 房主页未连接';
    lines.push('房主页里的桥接脚本没有连上；刷新 /host 页面或重新配对。');
  } else {
    lines.push('桥接：已连接（只有这个 /host 标签页能发指令）');
  }

  const state = status.state ?? { available: false, reason: 'unavailable' };
  if (state.available) {
    setDot('ok');
    if (status.bridgeConnected) {
      els.statusTitle.textContent = state.paused ? '源视频已暂停' : '源视频播放中';
    }
    lines.push(`源视频状态：${state.paused ? '已暂停' : '播放中'}`);
  } else {
    if (status.bridgeConnected) {
      setDot(state.reason === 'unsupported' ? 'warn' : 'bad');
      els.statusTitle.textContent = '源控制暂不可用';
    }
    lines.push(`源视频状态：${state.message || state.reason || '不可用'}`);
  }

  els.statusDetail.textContent = lines.join('\n');
  els.statusDetail.style.whiteSpace = 'pre-line';
}

function showMessage(text, kind = '') {
  els.message.textContent = text;
  els.message.className = `message${kind ? ' ' + kind : ''}`;
}

function hideMessage() {
  els.message.className = 'message hidden';
  els.message.textContent = '';
}

async function send(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
}

async function refresh() {
  const [allTabs, nextStatus] = await Promise.all([
    chrome.tabs.query({}),
    send({ kind: 'looklook/popup/status' }),
  ]);
  tabs = Array.isArray(allTabs) ? allTabs : [];
  status = nextStatus && nextStatus.ok ? nextStatus : null;
  renderSelects(true);
  renderStatus();
}

async function onPair() {
  if (busy) return;
  hideMessage();

  const hostId = Number(els.hostSelect.value);
  const sourceId = Number(els.sourceSelect.value);
  const hostTab = tabs.find((tab) => tab.id === hostId);
  const sourceTab = tabs.find((tab) => tab.id === sourceId);
  const hostUrl = parseUrl(hostTab?.url);
  const sourceUrl = parseUrl(sourceTab?.url);

  if (!hostTab || !hostUrl || hostUrl.pathname !== HOST_PATH) {
    showMessage('请选择一个 looklook /host 房主页标签页。', 'bad');
    return;
  }
  if (!sourceTab || !sourceUrl) {
    showMessage('请选择一个正在播放视频的源标签页。', 'bad');
    return;
  }
  if (hostId === sourceId) {
    showMessage('房主页和源标签页不能是同一个。', 'bad');
    return;
  }
  if (hostUrl.origin === sourceUrl.origin) {
    showMessage('源标签页不能是 looklook 自己，请选择视频网站的标签页。', 'bad');
    return;
  }

  busy = true;
  els.pair.disabled = true;
  try {
    // 只在用户点按钮的这次手势里申请这两个站点的访问权；
    // 不声明全站 host_permissions，也不会常驻注入任何网页。
    const origins = [...new Set([`${hostUrl.origin}/*`, `${sourceUrl.origin}/*`])];
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins });
    } catch (error) {
      showMessage(`无法申请站点权限：${String((error && error.message) || error)}`, 'bad');
      return;
    }
    if (!granted) {
      showMessage('需要允许访问这两个站点才能配对。', 'bad');
      return;
    }

    const result = await send({
      kind: 'looklook/popup/pair',
      hostTabId: hostId,
      sourceTabId: sourceId,
    });
    if (!result || !result.ok) {
      showMessage(`配对失败：${result?.error || '未知错误'}`, 'bad');
      return;
    }
    showMessage('已配对。回到房主页就能用「暂停源视频」按钮了。', 'ok');
  } finally {
    busy = false;
    await refresh();
  }
}

async function onUnpair() {
  if (busy) return;
  busy = true;
  els.unpair.disabled = true;
  try {
    const result = await send({ kind: 'looklook/popup/unpair' });
    if (!result?.ok) showMessage(`解除失败：${result?.error || '未知错误'}`, 'bad');
    else showMessage('已解除配对。', 'ok');
  } finally {
    busy = false;
    await refresh();
  }
}

els.pair.addEventListener('click', () => void onPair());
els.unpair.addEventListener('click', () => void onUnpair());
els.refresh.addEventListener('click', () => {
  hideMessage();
  void refresh();
});
els.hostSelect.addEventListener('change', () => renderSelects());

void refresh();