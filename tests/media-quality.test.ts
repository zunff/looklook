import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PeerLink, mediaBitrateForViewers } from '../dist/public/client/rtc.js';

test('media bitrate caps follow viewer count', () => {
  assert.equal(mediaBitrateForViewers(0), 8_000_000);
  assert.equal(mediaBitrateForViewers(1), 8_000_000);
  assert.equal(mediaBitrateForViewers(2), 6_000_000);
  assert.equal(mediaBitrateForViewers(3), 4_500_000);
  assert.equal(mediaBitrateForViewers(4), 4_500_000);
});

test('sender bitrate updates serialize without renegotiation and preserve resolution', async () => {
  let parameters = { encodings: [{ maxBitrate: 8_000_000 }], degradationPreference: 'balanced' };
  const changes: number[] = [];
  const sender = { track: { kind: 'video' }, getParameters: () => structuredClone(parameters), async setParameters(next: typeof parameters) { changes.push(next.encodings[0].maxBitrate); parameters = next; } };
  const previous = globalThis.RTCPeerConnection;
  class FakePC {
    connectionState = 'connected';
    getSenders() { return [sender]; }
  }
  globalThis.RTCPeerConnection = FakePC as unknown as typeof RTCPeerConnection;
  try {
    const link = new PeerLink({ channel: 'media', polite: false, iceServers: [], send: () => assert.fail('bitrate change must not send signaling') });
    link.setVideoBitrate(6_000_000);
    link.setVideoBitrate(4_500_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(parameters.encodings[0].maxBitrate, 4_500_000);
    assert.equal(parameters.degradationPreference, 'maintain-resolution');
    assert(changes.length >= 1);
    link.setVideoQuality('720p', 1080);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(parameters.encodings[0].scaleResolutionDownBy, 1.5);
    link.setVideoQuality('1080p', 270);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(parameters.encodings[0].scaleResolutionDownBy, 1);
    link.setVideoQuality('auto', 1080);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(parameters.encodings[0].scaleResolutionDownBy, 1);
  } finally { globalThis.RTCPeerConnection = previous; }
});
