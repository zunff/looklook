import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createCommandLimiter,
  isAuthorizedBridgeSender,
  isValidPairing,
  normalizePlaybackState,
  parseBridgeMessage,
  parseHostUrl,
  parseHttpUrl,
} from '../extensions/source-control/lib/protocol.js';

const hostOrigin = 'http://localhost:8080';
const sourceOrigin = 'https://v.qq.com';

const pairing = {
  hostTabId: 11,
  hostOrigin,
  sourceTabId: 22,
  sourceOrigin,
  pairedAt: 1,
};

test('房主页只认精确 origin + /host，观众页和别的站点都不行', () => {
  assert.equal(parseHostUrl(`${hostOrigin}/host`).ok, true);
  assert.equal(parseHostUrl(`${hostOrigin}/host?capture=any`).ok, true);
  assert.equal(parseHostUrl(`${hostOrigin}/w/room-1`).ok, false);
  assert.equal(parseHostUrl(`${hostOrigin}/`).ok, false);
  assert.equal(parseHostUrl(`https://evil.example/host`).ok, true);
  assert.equal(parseHostUrl('chrome://extensions').ok, false);
  assert.equal(parseHostUrl('file:///tmp/host').ok, false);
  assert.equal(parseHostUrl('not a url').ok, false);
});

test('源站只接受 http(s)，URL 里不能带账号密码', () => {
  assert.equal(parseHttpUrl('https://v.qq.com/x/cover').ok, true);
  assert.equal(parseHttpUrl('http://127.0.0.1:3000/watch').ok, true);
  assert.equal(parseHttpUrl('javascript:alert(1)').ok, false);
  assert.equal(parseHttpUrl('data:text/html,hi').ok, false);
  assert.equal(parseHttpUrl('https://user:pass@example.com/').ok, false);
});

test('配对记录必须是「一个房主页 + 可选的一个源标签页」', () => {
  assert.equal(isValidPairing(pairing), true);
  assert.equal(isValidPairing({ ...pairing, sourceTabId: null, sourceOrigin: null }), true);
  assert.equal(isValidPairing({ ...pairing, sourceTabId: null }), false);
  assert.equal(isValidPairing({ ...pairing, sourceTabId: 11 }), false);
  assert.equal(isValidPairing({ ...pairing, hostOrigin: 'http://localhost:8080/w/room' }), false);
  assert.equal(isValidPairing({ ...pairing, sourceOrigin: 'javascript:alert(1)' }), false);
  assert.equal(isValidPairing(null), false);
  assert.equal(isValidPairing({}), false);
});

test('桥接消息必须来自配对的那个房主页标签页的顶层 frame', () => {
  const good = { id: 'ext', tab: { id: 11 }, frameId: 0, url: `${hostOrigin}/host` };
  assert.equal(isAuthorizedBridgeSender(good, pairing), true);

  assert.equal(isAuthorizedBridgeSender({ ...good, tab: { id: 99 } }, pairing), false);
  assert.equal(isAuthorizedBridgeSender({ ...good, frameId: 3 }, pairing), false);
  assert.equal(isAuthorizedBridgeSender({ ...good, url: `${hostOrigin}/w/room-1` }, pairing), false);
  assert.equal(isAuthorizedBridgeSender({ ...good, url: `https://evil.example/host` }, pairing), false);
  assert.equal(isAuthorizedBridgeSender({ ...good, url: undefined }, pairing), false);
  assert.equal(isAuthorizedBridgeSender({ id: 'ext', frameId: 0, url: `${hostOrigin}/host` }, pairing), false);
  assert.equal(isAuthorizedBridgeSender(good, null), false);
});

test('桥接消息只解析 hello / poll / 白名单指令', () => {
  assert.deepEqual(parseBridgeMessage({ type: 'hello' }), { type: 'hello' });
  assert.deepEqual(parseBridgeMessage({ type: 'poll' }), { type: 'poll' });
  assert.deepEqual(
    parseBridgeMessage({ type: 'command', action: 'pause', requestId: 'abc' }),
    { type: 'command', action: 'pause', requestId: 'abc' },
  );
  assert.equal(parseBridgeMessage({ type: 'command', action: 'eval' }), null);
  assert.equal(parseBridgeMessage({ type: 'command', action: 'pause', requestId: 'x'.repeat(65) }).requestId, '');
  assert.equal(parseBridgeMessage({ type: 'nope' }), null);
  assert.equal(parseBridgeMessage(null), null);
});

test('状态清洗：不可用时 paused 必须是 null，说明有长度上限', () => {
  const cleaned = normalizePlaybackState({
    available: false,
    paused: true,
    reason: 'unavailable',
    message: 'x'.repeat(500),
    at: 123,
  });
  assert.equal(cleaned.available, false);
  assert.equal(cleaned.paused, null);
  assert.equal(cleaned.message.length, 200);
  assert.equal(cleaned.at, 123);

  assert.notEqual(normalizePlaybackState({ available: true, paused: true, reason: 'ok', at: 1 }), null);
  assert.equal(normalizePlaybackState({ available: true, paused: true, reason: 'weird', at: 1 }), null);
  assert.equal(normalizePlaybackState({ available: true, paused: true, reason: 'ok', at: Number.NaN }), null);
  assert.equal(normalizePlaybackState(null), null);
});

test('指令限流有最小间隔和窗口上限', () => {
  const limiter = createCommandLimiter({ minIntervalMs: 500, windowMs: 2000, maxInWindow: 3 });
  assert.equal(limiter.take(0), true);
  assert.equal(limiter.take(100), false);
  assert.equal(limiter.take(500), true);
  assert.equal(limiter.take(1000), true);
  assert.equal(limiter.take(1500), false); // 窗口内第 4 次
  assert.equal(limiter.take(2100), true); // 新窗口
  limiter.reset();
  assert.equal(limiter.take(2101), true);
});