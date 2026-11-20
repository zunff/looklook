/* 房主端：采集浏览器标签页 → WebRTC 推给观众 */

const $ = (sel) => document.querySelector(sel);

const els = {
  createRoom: $('#create-room'),
  roomCode: $('#room-code'),
  shareBox: $('#share-box'),
  shareUrl: $('#share-url'),
  copyLink: $('#copy-link'),
  startCapture: $('#start-capture'),
  stopCapture: $('#stop-capture'),
  preview: $('#preview'),
  previewPlaceholder: $('#preview-placeholder'),
  localVideo: $('#local-video'),
  wsPill: $('#ws-pill'),
  peerPill: $('#peer-pill'),
  statState: $('#stat-state'),
  statBitrate: $('#stat-bitrate'),
  statRes: $('#stat-res'),
  statFps: $('#stat-fps'),
  statRtt: $('#stat-rtt'),
  statLoss: $('#stat-loss'),
  viewerPreview: $('#viewer-preview'),
  toast: $('#toast'),
};

const STORAGE_KEY = 'looklook.host';

const state = {
  roomId: null,
  hostKey: null,
  ws: null,
  wsRetry: 0,
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  stream: null,
  pc: null,
  pendingIce: [],
  statsTimer: null,
  lastBytes: null,
  lastStatsAt: 0,
  reconnectTimer: null,
  intentionalClose: false,
};

// ---------------------------------------------------------------- UI 工具

function setPill(el, text, kind = '') {
  el.textContent = text;
  el.className = 'pill' + (kind ? ' ' + kind : '');
}

let toastTimer = null;
function toast(text, ms = 3200) {
  els.toast.textContent = text;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), ms);
}

// ---------------------------------------------------------------- 房间

async function createRoom() {
  els.createRoom.disabled = true;
  try {
    const res = await fetch('/api/room', { method: 'POST' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const { roomId, hostKey } = await res.json();
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ roomId, hostKey }));
    applyRoom({ roomId, hostKey });
    connectSignaling();
    toast('房间已创建，把链接发给对方');
  } catch (err) {
    toast('创建房间失败：' + err.message);
  } finally {
    els.createRoom.disabled = false;
  }
}

function applyRoom({ roomId, hostKey }) {
  state.roomId = roomId;
  state.hostKey = hostKey;

  const watchUrl = new URL('/w/' + roomId, location.origin).toString();

  els.roomCode.textContent = '房间码 ' + roomId;
  els.shareBox.classList.remove('hidden');
  els.shareUrl.textContent = watchUrl;
  els.shareUrl.href = watchUrl;
  els.viewerPreview.textContent = watchUrl;
  els.startCapture.disabled = false;
}

async function copyLink() {
  const text = els.shareUrl.textContent;
  try {
    await navigator.clipboard.writeText(text);
    toast('链接已复制');
  } catch {
    // 非 https 环境下 clipboard 不可用，退回手动选中
    const range = document.createRange();
    range.selectNodeContents(els.shareUrl);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    toast('请按 ⌘C 复制已选中的链接');
  }
}

// ---------------------------------------------------------------- 采集

const AUDIO_CONSTRAINTS = {
  // 这三个必须显式关掉，否则音乐和人声会被浏览器当成会议通话处理
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  sampleRate: 48000,
  channelCount: 2,
};

const VIDEO_CONSTRAINTS = {
  frameRate: { ideal: 30, max: 30 },
  width: { ideal: 1920 },
  height: { ideal: 1080 },
};

// 默认引导用户选标签页，并禁止共享整块屏幕 —— 避免误把桌面、通知、密码管理器露出去。
// 加 ?capture=any 可以放开这个限制（调试或确实需要共享窗口时用）。
const allowAnySurface = new URLSearchParams(location.search).get('capture') === 'any';

const DISPLAY_CONSTRAINTS = {
  video: VIDEO_CONSTRAINTS,
  audio: AUDIO_CONSTRAINTS,
  ...(allowAnySurface
    ? {}
    : {
        preferCurrentTab: true,
        selfBrowserSurface: 'include',
        surfaceSwitching: 'exclude',
        systemAudio: 'exclude',
        monitorTypeSurfaces: 'exclude',
      }),
};

async function startCapture() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    toast('当前浏览器不支持 getDisplayMedia，或页面不是 https / localhost');
    return;
  }

  els.startCapture.disabled = true;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia(DISPLAY_CONSTRAINTS);
  } catch (err) {
    els.startCapture.disabled = false;
    if (err.name === 'NotAllowedError') toast('已取消选择，或浏览器拒绝了共享权限');
    else toast('采集失败：' + err.message);
    return;
  }

  state.stream = stream;
  els.localVideo.srcObject = stream;
  els.previewPlaceholder.classList.add('hidden');
  els.stopCapture.disabled = false;
  els.startCapture.textContent = '重新选择标签页';

  const [videoTrack] = stream.getVideoTracks();
  if (videoTrack) {
    // 影视内容优先流畅度，掉帧比掉清晰度更难受
    videoTrack.contentHint = 'motion';
    videoTrack.addEventListener('ended', () => stopCapture('你停止了共享'));
  } else {
    toast('没有拿到视频轨道');
  }

  if (stream.getAudioTracks().length === 0) {
    toast('注意：没有采集到音频。重新选择时请勾选「同时分享标签页音频」', 6000);
  }

  startStats();
  // 对方可能已经在线等着了
  if (state.ws?.readyState === WebSocket.OPEN) {
    if (els.peerPill.dataset.online === '1') startOffer();
  }
  // 若信令还没连上，等 hello 消息里的 peerOnline 触发
}

function stopCapture(reason = '已停止共享') {
  // 主动告诉对方一声，别让他对着冻结的画面发愣
  sendSignaling({ type: 'bye' });

  if (state.stream) {
    state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
  }
  els.localVideo.srcObject = null;
  els.previewPlaceholder.classList.remove('hidden');
  els.stopCapture.disabled = true;
  els.startCapture.disabled = false;
  els.startCapture.textContent = '选择标签页并开始';

  closePeer();
  stopStats();
  if (reason) toast(reason);
}

// ---------------------------------------------------------------- WebRTC

function createPeer() {
  const pc = new RTCPeerConnection({
    iceServers: state.iceServers,
    bundlePolicy: 'max-bundle',
  });

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      sendSignaling({ type: 'ice', candidate: event.candidate.toJSON() });
    }
  };

  pc.onconnectionstatechange = () => {
    els.statState.textContent = pc.connectionState;
    if (pc.connectionState === 'connected') {
      setPill(els.peerPill, '对方已连接', 'ok');
    } else if (pc.connectionState === 'failed') {
      setPill(els.peerPill, '连接失败', 'bad');
      // 多半是 ICE 打洞失败，重建一次有可能走 TURN
      scheduleReoffer(1500);
    } else if (pc.connectionState === 'disconnected') {
      setPill(els.peerPill, '连接不稳定', 'warn');
    }
  };

  return pc;
}

function closePeer() {
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  if (state.pc) {
    // 只断开连接，绝对不要停采集轨道 —— 那是共享源本身，停了画面就没了
    const pc = state.pc;
    state.pc = null;
    pc.onconnectionstatechange = null;
    pc.onicecandidate = null;
    try {
      pc.close();
    } catch {}
  }
  state.pendingIce = [];
  els.statState.textContent = '—';
}

function scheduleReoffer(delay) {
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = setTimeout(() => {
    if (state.stream && els.peerPill.dataset.online === '1') startOffer();
  }, delay);
}

async function tuneSender(sender, track) {
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = 8_000_000;
    params.encodings[0].maxFramerate = 30;
    params.degradationPreference = 'maintain-resolution';
    await sender.setParameters(params);
  } catch (err) {
    console.warn('设置码率上限失败（不影响使用）', err);
  }
}

async function startOffer() {
  if (!state.stream) return;

  closePeer();

  const pc = createPeer();
  state.pc = pc;

  for (const track of state.stream.getTracks()) {
    const sender = pc.addTrack(track, state.stream);
    if (track.kind === 'video') await tuneSender(sender, track);
  }

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    // 等 ICE 收集到第一批再发，能显著减少协商时间
    await waitForIceGathering(pc, 800);
    sendSignaling({ type: 'offer', sdp: pc.localDescription.toJSON() });
    els.statState.textContent = '协商中';
  } catch (err) {
    console.error(err);
    toast('协商失败：' + err.message);
  }
}

function waitForIceGathering(pc, timeoutMs) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      pc.removeEventListener('icegatheringstatechange', onChange);
      clearTimeout(timer);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    pc.addEventListener('icegatheringstatechange', onChange);
    const timer = setTimeout(finish, timeoutMs);
  });
}

async function handleSignal(msg) {
  const pc = state.pc;

  switch (msg.type) {
    case 'answer': {
      if (!pc || pc.signalingState === 'stable') return;
      try {
        await pc.setRemoteDescription(msg.sdp);
        await flushPendingIce(pc);
      } catch (err) {
        console.warn('setRemoteDescription(answer) 失败', err);
      }
      break;
    }
    case 'ice': {
      if (!msg.candidate) return;
      if (pc && pc.remoteDescription) {
        try {
          await pc.addIceCandidate(msg.candidate);
        } catch (err) {
          console.warn('addIceCandidate 失败', err);
        }
      } else {
        state.pendingIce.push(msg.candidate);
      }
      break;
    }
    case 'renegotiate':
      startOffer();
      break;
    case 'bye':
      closePeer();
      setPill(els.peerPill, '对方离线', '');
      break;
  }
}

async function flushPendingIce(pc) {
  const queued = state.pendingIce;
  state.pendingIce = [];
  for (const candidate of queued) {
    try {
      await pc.addIceCandidate(candidate);
    } catch (err) {
      console.warn('补投 ICE 失败', err);
    }
  }
}

// ---------------------------------------------------------------- 信令

function connectSignaling() {
  if (!state.roomId) return;
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const url = `${proto}://${location.host}/signal?room=${encodeURIComponent(state.roomId)}&role=host&key=${encodeURIComponent(state.hostKey)}`;

  setPill(els.wsPill, '信令连接中', 'warn');

  const ws = new WebSocket(url);
  state.ws = ws;

  ws.onopen = () => {
    state.wsRetry = 0;
    setPill(els.wsPill, '信令已连接', 'ok');
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'hello':
        setPeerOnline(msg.peerOnline);
        break;

      case 'viewer-online':
        setPeerOnline(true);
        if (state.stream) startOffer();
        else toast('对方已进入房间，点「选择标签页并开始」');
        break;

      case 'viewer-offline':
        setPeerOnline(false);
        closePeer();
        break;

      case 'pong':
        break;

      case 'answer':
      case 'ice':
      case 'renegotiate':
      case 'bye':
        handleSignal(msg);
        break;
    }
  };

  ws.onclose = (event) => {
    setPill(els.wsPill, '信令已断开', 'bad');
    setPeerOnline(false);
    if (state.intentionalClose) return;
    if (event.code === 4003) {
      toast('房间凭证失效，请重新创建房间', 8000);
      localStorage.removeItem(STORAGE_KEY);
      return;
    }
    if (event.code === 4004) {
      toast('房间已过期，请重新创建', 8000);
      localStorage.removeItem(STORAGE_KEY);
      return;
    }
    state.wsRetry = Math.min(state.wsRetry + 1, 6);
    const delay = Math.min(1000 * 2 ** state.wsRetry, 20000);
    setTimeout(connectSignaling, delay);
  };

  ws.onerror = () => {
    // onclose 会跟着触发，这里不用重复处理
  };
}

function sendSignaling(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function setPeerOnline(online) {
  els.peerPill.dataset.online = online ? '1' : '0';
  if (!online) setPill(els.peerPill, '对方离线', '');
  else if (state.pc?.connectionState === 'connected') setPill(els.peerPill, '对方已连接', 'ok');
  else setPill(els.peerPill, '对方在房间中', 'warn');
}

// ---------------------------------------------------------------- 统计

function startStats() {
  stopStats();
  state.lastBytes = null;
  state.lastStatsAt = 0;
  state.statsTimer = setInterval(pollStats, 1000);
}

function stopStats() {
  clearInterval(state.statsTimer);
  state.statsTimer = null;
}

function formatBitrate(bitsPerSecond) {
  if (!Number.isFinite(bitsPerSecond) || bitsPerSecond <= 0) return '—';
  if (bitsPerSecond >= 1e6) return (bitsPerSecond / 1e6).toFixed(1) + ' Mbps';
  return Math.round(bitsPerSecond / 1000) + ' kbps';
}

async function pollStats() {
  const pc = state.pc;
  if (!pc || pc.connectionState !== 'connected') return;

  let report;
  try {
    report = await pc.getStats();
  } catch {
    return;
  }

  let outbound = null;
  let remoteInbound = null;

  report.forEach((s) => {
    if (s.type === 'outbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) outbound = s;
    if (s.type === 'remote-inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) remoteInbound = s;
  });

  if (outbound) {
    if (outbound.frameWidth && outbound.frameHeight) {
      els.statRes.textContent = `${outbound.frameWidth}×${outbound.frameHeight}`;
    }
    if (outbound.framesPerSecond != null) {
      els.statFps.textContent = Math.round(outbound.framesPerSecond) + ' fps';
    }

    const now = outbound.timestamp;
    if (state.lastBytes != null && state.lastStatsAt && now > state.lastStatsAt) {
      const deltaBits = (outbound.bytesSent - state.lastBytes) * 8;
      const deltaMs = now - state.lastStatsAt;
      els.statBitrate.textContent = formatBitrate((deltaBits / deltaMs) * 1000);
    }
    state.lastBytes = outbound.bytesSent;
    state.lastStatsAt = now;
  }

  if (remoteInbound) {
    const rtt = remoteInbound.roundTripTime;
    els.statRtt.textContent = rtt != null ? Math.round(rtt * 1000) + ' ms' : '—';
    const lost = remoteInbound.packetsLost;
    const received = remoteInbound.packetsReceived;
    if (lost != null && received != null && lost + received > 0) {
      const pct = (lost / (lost + received)) * 100;
      els.statLoss.textContent = pct.toFixed(1) + '%';
    }
  }
}

// ---------------------------------------------------------------- 启动

async function loadIceServers() {
  try {
    const res = await fetch('/api/ice');
    const data = await res.json();
    if (Array.isArray(data.iceServers) && data.iceServers.length) {
      state.iceServers = data.iceServers;
    }
  } catch {
    // 用默认 STUN 也能跑
  }
}

async function init() {
  await loadIceServers();

  els.createRoom.addEventListener('click', createRoom);
  els.copyLink.addEventListener('click', copyLink);
  els.startCapture.addEventListener('click', startCapture);
  els.stopCapture.addEventListener('click', () => stopCapture());

  // 页面刷新后自动回到原房间
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved) {
    try {
      const parsed = JSON.parse(saved);
      if (parsed?.roomId && parsed?.hostKey) {
        applyRoom(parsed);
        connectSignaling();
      }
    } catch {}
  }

  window.addEventListener('beforeunload', () => {
    state.intentionalClose = true;
    if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
  });
}

init();
