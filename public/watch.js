/* 观众端：接 WebRTC 流并播放 */

const $ = (sel) => document.querySelector(sel);

const els = {
  video: $('#remote-video'),
  overlay: $('#overlay'),
  overlayTitle: $('#overlay-title'),
  overlayText: $('#overlay-text'),
  overlayHint: $('#overlay-hint'),
  enter: $('#enter'),
  roomCode: $('#room-code'),
  floatBar: $('#float-bar'),
  statPill: $('#stat-pill'),
  fullscreen: $('#fullscreen'),
};

const roomId = (() => {
  const fromPath = location.pathname.match(/^\/w\/([a-z0-9]+)/i);
  if (fromPath) return fromPath[1].toLowerCase();
  return (new URLSearchParams(location.search).get('r') || '').toLowerCase();
})();

const state = {
  ws: null,
  wsRetry: 0,
  pc: null,
  pendingIce: [],
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  statsTimer: null,
  lastBytes: null,
  lastStatsAt: 0,
  started: false,
  hostOnline: false,
};

// ---------------------------------------------------------------- UI

function showOverlay(title, text, { hint = '', button = null, showCode = true } = {}) {
  els.overlayTitle.textContent = title;
  els.overlayText.innerHTML = showCode
    ? `${text} <span class="mono">${roomId || '—'}</span>`
    : text;
  els.overlayHint.textContent = hint;
  els.overlayHint.style.display = hint ? '' : 'none';

  if (button) {
    els.enter.textContent = button.label;
    els.enter.dataset.action = button.action;
    els.enter.disabled = false;
    els.enter.classList.remove('hidden');
  } else {
    els.enter.classList.add('hidden');
  }

  els.overlay.classList.remove('hidden');
}

function hideOverlay() {
  els.overlay.classList.add('hidden');
}

function setStat(text, kind = '') {
  els.statPill.textContent = text;
  els.statPill.className = 'pill' + (kind ? ' ' + kind : '');
}

// ---------------------------------------------------------------- 播放

async function attachStream(stream) {
  els.video.srcObject = stream;
  els.floatBar.style.display = '';
  try {
    await els.video.play();
    hideOverlay();
  } catch (err) {
    // 极少见：没有用户手势授权。用一次点击接管
    showOverlay('点击开始播放', '浏览器阻止了自动播放', {
      showCode: false,
      button: { label: '播放', action: 'play' },
    });
  }
}

// ---------------------------------------------------------------- WebRTC

function createPeer() {
  const pc = new RTCPeerConnection({
    iceServers: state.iceServers,
    bundlePolicy: 'max-bundle',
  });

  pc.ontrack = (event) => {
    const [stream] = event.streams;
    if (stream) attachStream(stream);
    else {
      // 理论上不会发生（房主 addTrack 时带了 stream）
      const fallback = new MediaStream();
      pc.getReceivers().forEach((r) => r.track && fallback.addTrack(r.track));
      attachStream(fallback);
    }
  };

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      send({ type: 'ice', candidate: event.candidate.toJSON() });
    }
  };

  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (s === 'connected') {
      setStat('已连接', 'ok');
      startStats();
    } else if (s === 'connecting') {
      setStat('连接中', 'warn');
    } else if (s === 'disconnected') {
      setStat('连接不稳定', 'warn');
    } else if (s === 'failed') {
      setStat('连接失败', 'bad');
      // 请房主重建一次，换条路有可能打通
      send({ type: 'renegotiate' });
    }
  };

  return pc;
}

function closePeer() {
  stopStats();
  if (!state.pc) return;
  const pc = state.pc;
  state.pc = null;
  pc.onconnectionstatechange = null;
  pc.onicecandidate = null;
  pc.ontrack = null;
  try {
    pc.close();
  } catch {}
  els.video.srcObject = null;
  state.pendingIce = [];
}

async function handleSignal(msg) {
  switch (msg.type) {
    case 'offer': {
      closePeer();
      const pc = createPeer();
      state.pc = pc;
      setStat('协商中', 'warn');
      try {
        await pc.setRemoteDescription(msg.sdp);
        await flushPendingIce(pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        send({ type: 'answer', sdp: pc.localDescription.toJSON() });
      } catch (err) {
        console.error(err);
        setStat('协商失败', 'bad');
      }
      break;
    }
    case 'ice': {
      if (!msg.candidate) return;
      if (state.pc?.remoteDescription) {
        try {
          await state.pc.addIceCandidate(msg.candidate);
        } catch (err) {
          console.warn('addIceCandidate 失败', err);
        }
      } else {
        state.pendingIce.push(msg.candidate);
      }
      break;
    }
    case 'bye':
      closePeer();
      setStat('房主已停止共享', '');
      showOverlay('房主已停止共享', '房间还在，等房主重新开始共享，画面会自动恢复', {
        showCode: false,
        hint: '页面会保持连接，不需要刷新。',
      });
      break;

    case 'host-offline':
      state.hostOnline = false;
      closePeer();
      setStat('房主离线', 'bad');
      showOverlay('房主已离开', '房间还在，等房主重新开播就会自动恢复', {
        showCode: false,
        hint: '页面会保持连接，不需要手动刷新。',
      });
      break;
    case 'host-online':
      state.hostOnline = true;
      setStat('房主在线', 'warn');
      hideOverlay();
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

function connect() {
  if (!roomId) {
    showOverlay('房间码无效', '链接看起来不完整，请向房主要完整链接', {
      showCode: false,
      hint: '链接格式应该是 https://你的域名/w/房间码',
    });
    return;
  }

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const url = `${proto}://${location.host}/signal?room=${encodeURIComponent(roomId)}&role=viewer`;

  setStat('连接信令中', 'warn');
  const ws = new WebSocket(url);
  state.ws = ws;

  ws.onopen = () => {
    state.wsRetry = 0;
    setStat(state.hostOnline ? '等待画面' : '房主离线', state.hostOnline ? 'warn' : '');
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === 'hello') {
      state.hostOnline = !!msg.peerOnline;
      if (state.hostOnline) {
        setStat('等待画面', 'warn');
        hideOverlay();
      } else {
        showOverlay('房主还没开播', '房间存在，等房主开始共享后画面会自动出现', {
          showCode: false,
          hint: '这个页面会保持连接，不用刷新。',
        });
      }
      return;
    }

    if (msg.type === 'host-online') state.hostOnline = true;

    if (['offer', 'ice', 'bye', 'host-offline', 'host-online'].includes(msg.type)) {
      handleSignal(msg);
    }
  };

  ws.onclose = (event) => {
    if (event.code === 4004) {
      showOverlay('房间不存在或已过期', '请向房主要一个新链接', { showCode: false });
      return;
    }
    setStat('信令断开', 'bad');
    state.wsRetry = Math.min(state.wsRetry + 1, 6);
    const delay = Math.min(1000 * 2 ** state.wsRetry, 20000);
    setTimeout(connect, delay);
  };

  ws.onerror = () => {};
}

function send(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

// ---------------------------------------------------------------- 统计

function formatBitrate(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '—';
  if (bps >= 1e6) return (bps / 1e6).toFixed(1) + 'M';
  return Math.round(bps / 1000) + 'k';
}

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

async function pollStats() {
  const pc = state.pc;
  if (!pc || pc.connectionState !== 'connected') return;

  let report;
  try {
    report = await pc.getStats();
  } catch {
    return;
  }

  let inbound = null;
  report.forEach((s) => {
    if (s.type === 'inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) inbound = s;
  });
  if (!inbound) return;

  const now = inbound.timestamp;
  const parts = ['已连接'];
  let quality = 'ok';

  if (state.lastBytes != null && state.lastStatsAt && now > state.lastStatsAt) {
    const deltaBits = (inbound.bytesReceived - state.lastBytes) * 8;
    const deltaMs = now - state.lastStatsAt;
    parts.push(formatBitrate((deltaBits / deltaMs) * 1000) + 'bps');
  }
  state.lastBytes = inbound.bytesReceived;
  state.lastStatsAt = now;

  const lost = inbound.packetsLost;
  const received = inbound.packetsReceived;
  if (lost != null && received != null && lost + received > 0) {
    const pct = (lost / (lost + received)) * 100;
    if (pct > 1) {
      parts.push(`丢包 ${pct.toFixed(1)}%`);
      quality = 'warn';
    }
  }

  setStat(parts.join(' · '), quality);

  // 把实际分辨率显示在标题栏，方便排查画质问题
  if (inbound.frameWidth && inbound.frameHeight) {
    document.title = `${inbound.frameWidth}×${inbound.frameHeight} · looklook`;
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
  } catch {}
}

async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch (err) {
    console.warn(err);
  }
}

async function init() {
  els.roomCode.textContent = roomId || '—';
  await loadIceServers();

  if (!roomId) {
    showOverlay('房间码无效', '链接看起来不完整，请向房主要完整链接', { showCode: false });
    return;
  }

  els.enter.addEventListener('click', async () => {
    if (els.enter.dataset.action === 'play') {
      try {
        await els.video.play();
        hideOverlay();
      } catch {}
      return;
    }
    if (state.started) return;
    state.started = true;
    els.enter.disabled = true;
    showOverlay('正在连接', '等待房主的画面');
    await loadIceServers();
    connect();
  });

  els.fullscreen.addEventListener('click', toggleFullscreen);

  els.video.addEventListener('dblclick', toggleFullscreen);

  els.video.addEventListener('playing', hideOverlay);

  window.addEventListener('beforeunload', () => {
    send({ type: 'bye' });
    state.ws?.close();
    closePeer();
  });
}

init();
