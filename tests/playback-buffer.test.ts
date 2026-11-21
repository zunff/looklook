import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setReceiverBuffer } from '../src/client/playback-buffer.ts';

test('modern buffer API uses milliseconds and can switch to live', () => {
  const receiver = { jitterBufferTarget: null as number | null, playoutDelayHint: null as number | null };
  assert.equal(setReceiverBuffer(receiver, 1500), true);
  assert.equal(receiver.jitterBufferTarget, 1500);
  assert.equal(receiver.playoutDelayHint, null);
  assert.equal(setReceiverBuffer(receiver, 0), true);
  assert.equal(receiver.jitterBufferTarget, 0);
});

test('legacy buffer API uses seconds', () => {
  const receiver = { playoutDelayHint: null as number | null };
  assert.equal(setReceiverBuffer(receiver, 1500), true);
  assert.equal(receiver.playoutDelayHint, 1.5);
});

test('unsupported browsers stay on automatic buffering', () => {
  const receiver = {};
  assert.equal(setReceiverBuffer(receiver, 1500), false);
  assert.deepEqual(receiver, {});
});

test('rejected modern setter falls back to legacy API', () => {
  const receiver = {
    get jitterBufferTarget(): number | null { return null; },
    set jitterBufferTarget(_value: number | null) { throw new Error('unsupported'); },
    playoutDelayHint: null as number | null,
  };
  assert.equal(setReceiverBuffer(receiver, 1500), true);
  assert.equal(receiver.playoutDelayHint, 1.5);
});

test('rejected setters and invalid targets do not break playback', () => {
  const receiver = Object.freeze({ jitterBufferTarget: null, playoutDelayHint: null });
  assert.equal(setReceiverBuffer(receiver, 1500), false);
  for (const target of [-1, 4001, NaN, Infinity]) {
    assert.equal(setReceiverBuffer({ jitterBufferTarget: null }, target), false);
  }
});
